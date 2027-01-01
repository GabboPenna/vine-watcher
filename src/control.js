"use strict";

const { parseTimeWindow } = require("./time-window");
const { controlCommands, helpMessage, panel, productLabels, route } = require("./control-menu");
const { button, compact: compactText, ui, view } = require("./control-ui");
const {
  formatEuro,
  isNotifyAllProductsActive: notifyAllActive,
  notificationBlockers,
  notificationTriggers
} = require("./notification-rules");
const {
  CONTROL_OFFSET_KEY,
  MIN_ACTIVE_SCAN_INTERVAL_SECONDS,
  MIN_REGULAR_SCAN_INTERVAL_SECONDS,
  normalizeLanguage,
  USER_SETTING_KEYS
} = require("./runtime-config");
const { scoreProduct } = require("./scorer");
const { sleep } = require("./utils");
const {
  CONTROL_PROFILES,
  FAST_PROFILE_OFF,
  FAST_PROFILE_ON,
  PRODUCT_LIST_MODES,
  RESET_ALIASES
} = require("./control-profiles");

function normalizeCommandName(value) {
  return String(value || "").split("@")[0].trim().toLowerCase();
}

function parseCommand(text) {
  const trimmed = String(text || "").trim();
  if (!trimmed.startsWith("/")) {
    return null;
  }

  const parts = trimmed.split(/\s+/);
  return {
    command: normalizeCommandName(parts[0]),
    args: parts.slice(1)
  };
}

function parseOnOff(value) {
  const normalized = String(value || "").trim().toLowerCase();
  if (["on", "true", "1", "yes", "y"].includes(normalized)) {
    return true;
  }
  if (["off", "false", "0", "no", "n"].includes(normalized)) {
    return false;
  }
  return null;
}

function parseNumberArg(value, { min = undefined, max = undefined, integer = false } = {}) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) {
    return null;
  }
  if (integer && !Number.isInteger(parsed)) {
    return null;
  }
  if (min !== undefined && parsed < min) {
    return null;
  }
  if (max !== undefined && parsed > max) {
    return null;
  }
  return parsed;
}

function setMany(storage, values) {
  for (const [key, value] of Object.entries(values)) {
    storage.setSetting(key, value);
  }
}

function boolText(value, language) {
  if (language === "it") {
    return value ? "✅ attivo" : "⏸️ spento";
  }
  return value ? "✅ on" : "⏸️ off";
}

function seconds(valueMs) {
  return `${Math.round(Number(valueMs || 0) / 1000)}s`;
}

function parseLimit(value, fallback = 10, max = 20) {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1) {
    return fallback;
  }
  return Math.min(max, parsed);
}

function parseJsonArray(value) {
  try {
    const parsed = JSON.parse(value || "[]");
    return Array.isArray(parsed) ? parsed : [];
  } catch (_error) {
    return [];
  }
}

function shortDate(value) {
  if (!value) {
    return "n/a";
  }
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    return String(value);
  }
  return date.toISOString().replace("T", " ").slice(0, 16);
}

function scoreBadge(score) {
  const value = Number(score);
  if (!Number.isFinite(value)) {
    return "🎯";
  }
  if (value >= 25) {
    return "🏆";
  }
  if (value >= 10) {
    return "✅";
  }
  if (value >= 0) {
    return "🎯";
  }
  return "🧊";
}

function notifiedBadge(value, language) {
  const yes = Number(value) === 1;
  if (language === "it") {
    return yes ? "🔔 notificato" : "🔕 non notificato";
  }
  return yes ? "🔔 notified" : "🔕 not notified";
}

function modeLabel(mode, language) {
  return productLabels(language)[mode] || mode;
}

function isTelegramMessageNotModified(error) {
  const message = String(error && error.message ? error.message : error).toLowerCase();
  return message.includes("message is not modified") || message.includes("message not modified");
}

function formatWindow(value, language) {
  return value || (language === "it" ? "nessuna" : "none");
}

class TelegramControl {
  constructor({ telegram, storage, getConfig, getStatus, logger }) {
    this.telegram = telegram;
    this.storage = storage;
    this.getConfig = getConfig;
    this.getStatus = getStatus || (() => ({}));
    this.logger = logger;
    this.running = false;
    this.offset = null;
    this.loopPromise = null;
  }

  language() {
    const config = this.getConfig();
    const settings = this.storage.getSettings();
    return normalizeLanguage(settings.control_language, config.telegramControlLanguage || "en");
  }

  async start() {
    const config = this.getConfig();
    if (!config.telegramControlEnabled) {
      return;
    }
    if (!this.telegram.enabled) {
      this.logger.warn("Telegram control is enabled but Telegram is not configured");
      return;
    }

    this.running = true;
    await this.registerCommands().catch((error) => {
      this.logger.warn(`Telegram command menu registration failed: ${error.message}`);
    });
    await this.initializeOffset();
    this.loopPromise = this.pollLoop().catch((error) => {
      this.logger.error(`Telegram control loop stopped: ${error.message}`);
    });
    this.logger.info("Telegram control enabled");
  }

  stop() {
    this.running = false;
  }

  async registerCommands(language = this.language()) {
    const commands = controlCommands(language);
    await this.telegram.setCommands(commands);
    const extra = this.extension?.commands?.(language);
    if (extra?.length) {
      await this.telegram.setCommands([...commands, ...extra], {
        scope: { type: "chat", chat_id: this.getConfig().telegramChatId }
      });
    }
    await this.telegram.setChatMenuButton();
    this.logger.info(`Telegram command menu registered in ${language}`);
  }

  async initializeOffset() {
    const stored = Number(this.storage.getSetting(CONTROL_OFFSET_KEY, ""));
    if (Number.isInteger(stored) && stored > 0) {
      this.offset = stored;
      return;
    }

    const updates = await this.telegram.getUpdates({ timeout: 0 });
    if (Array.isArray(updates) && updates.length > 0) {
      const maxUpdateId = Math.max(...updates.map((update) => update.update_id || 0));
      this.offset = maxUpdateId + 1;
      this.storage.setSetting(CONTROL_OFFSET_KEY, String(this.offset));
      this.logger.info(`Telegram control initialized at update offset ${this.offset}`);
    }
  }

  async pollLoop() {
    while (this.running) {
      const config = this.getConfig();
      try {
        const updates = await this.telegram.getUpdates({
          offset: this.offset,
          timeout: Math.max(1, Math.round(config.telegramControlPollSeconds || 3))
        });

        if (!this.running) {
          break;
        }

        if (Array.isArray(updates)) {
          for (const update of updates) {
            if (!this.running) {
              break;
            }
            this.offset = Number(update.update_id || 0) + 1;
            this.storage.setSetting(CONTROL_OFFSET_KEY, String(this.offset));
            await this.handleUpdate(update);
          }
        }
      } catch (error) {
        this.logger.warn(`Telegram control polling failed: ${error.message}`);
        await sleep(Math.max(1000, (config.telegramControlPollSeconds || 3) * 1000));
      }
    }
  }

  async handleUpdate(update) {
    if (update && update.callback_query) {
      await this.handleCallbackQuery(update.callback_query);
      return;
    }

    const message = update && update.message;
    const text = message && message.text;
    if (!message || !text) {
      return;
    }

    const chatId = String(message.chat && message.chat.id ? message.chat.id : "");
    const allowedChatId = String(this.getConfig().telegramChatId || "");
    if (!chatId || chatId !== allowedChatId) {
      this.logger.warn(`Ignoring Telegram control message from unauthorized chat ${chatId || "unknown"}`);
      return;
    }

    if (parseCommand(text)) this.pendingEdit = null;
    const response = await this.executeCommand(text);
    await this.sendResponse(response);
  }

  async handleCallbackQuery(callbackQuery) {
    const message = callbackQuery && callbackQuery.message;
    const chatId = String(message && message.chat && message.chat.id ? message.chat.id : "");
    const messageId = message && message.message_id;
    const allowedChatId = String(this.getConfig().telegramChatId || "");

    if (!chatId || chatId !== allowedChatId) {
      this.logger.warn(`Ignoring Telegram control callback from unauthorized chat ${chatId || "unknown"}`);
      if (callbackQuery.id) {
        await this.telegram.answerCallbackQuery(callbackQuery.id, "Unauthorized").catch(() => {});
      }
      return;
    }

    // Stop the client spinner even when a view needs a database query or a network call.
    if (callbackQuery.id) {
      await this.telegram.answerCallbackQuery(callbackQuery.id).catch((error) => {
        this.logger.warn(`Telegram callback answer failed: ${error.message}`);
      });
    }
    const language = this.language();
    let response;
    try {
      response = await route(this, String(callbackQuery.data || ""), language, messageId, callbackQuery.from?.id);
    } catch (error) {
      this.logger.warn(`Telegram panel failed: ${error.message}`);
      response = view(language === "it" ? "Impossibile aprire questa schermata." : "Could not open this view.",
        [[button("Menu", "vw:menu")]]);
    }
    await this.editOrSend(chatId, messageId, response.text, response.options);
  }

  async sendResponse(response) {
    if (!response) {
      return;
    }
    if (typeof response === "string") {
      await this.telegram.sendText(response);
      return;
    }
    if (Array.isArray(response)) {
      for (const part of response) await this.sendResponse(part);
      return;
    }
    await this.telegram.sendText(response.text, response.options || {});
  }

  async editOrSend(chatId, messageId, text, options = {}) {
    if (chatId && messageId) {
      try {
        await this.telegram.editText(chatId, messageId, text, options);
        return;
      } catch (error) {
        if (isTelegramMessageNotModified(error)) {
          if (this.logger.debug) {
            this.logger.debug("Telegram menu edit skipped because message is unchanged");
          }
          return;
        }
        this.logger.warn(`Telegram menu edit failed, sending a new message: ${error.message}`);
        if (this.pendingEdit?.messageId === messageId) {
          // A confirmation must never move to another message.
          this.pendingEdit = null;
          const home = panel(this, "vw:menu", this.language());
          text = home.text;
          options = home.options;
        }
      }
    }

    await this.telegram.sendText(text, {
      ...options,
      chat_id: chatId || undefined
    });
  }

  async executeCommand(text, options = {}) {
    const parsed = parseCommand(text);
    const language = this.language();
    if (!parsed) {
      return null;
    }

    const { command, args } = parsed;

    const extra = this.extension?.command?.(this, parsed, text, language);
    if (extra) return extra;
    const pages = {
      "/start": "menu", "/menu": "menu", "/help": "help", "/aiuto": "help",
      "/status": "status", "/stato": "status", "/dashboard": "dashboard", "/config": "config",
      "/latest": "latest", "/notifications": "notifications", "/scan": "scan",
      "/settings": "settings", "/profile": "profiles", "/lang": "language",
      "/language": "language", "/lingua": "language", "/why": "latest"
    };
    if (Object.hasOwn(pages, command) && (!args.length || ["/start", "/menu", "/status", "/stato",
      "/dashboard", "/config", "/help", "/aiuto", "/notifications", "/scan", "/settings"].includes(command))) {
      return panel(this, `vw:${pages[command]}`, language);
    }
    if (command === "/lang" || command === "/language" || command === "/lingua") {
      return this.commandLanguage(args, language, options);
    }
    if (command === "/latest") {
      return this.commandLatest(args, this.language());
    }
    if (command === "/why") {
      return this.commandWhy(args, this.language());
    }
    if (command === "/replay") {
      return this.commandReplay(args, this.language());
    }
    if (command === "/profile") {
      return this.commandProfile(args, this.language());
    }
    if (command === "/notify_all") {
      return this.commandNotifyAll(args, language);
    }
    if (command === "/notify_all_window") {
      return this.commandNotifyAllWindow(args, language);
    }
    if (command === "/min_score") {
      return this.commandNumber("min_score_to_notify", args, language, { min: 0, integer: true });
    }
    if (command === "/min_value") {
      return this.commandNumber("min_value_to_notify_eur", args, language, { min: 0 });
    }
    if (command === "/strict") {
      return this.commandBoolean("strict_notify_mode", args, language);
    }
    if (command === "/strict_signals") {
      return this.commandStrictSignals(args, language);
    }
    if (command === "/max_notifications") {
      return this.commandNumber("max_notifications_per_cycle", args, language, { min: 1, integer: true });
    }
    if (command === "/panic") {
      return this.commandPanic(args, language);
    }
    if (command === "/panic_interval") {
      return this.commandInterval("panic_scan_interval_seconds", "panic_scan_jitter_seconds", args, language, 5);
    }
    if (command === "/scan_interval") {
      return this.commandInterval(
        "scan_interval_seconds", "scan_jitter_seconds", args, language, MIN_REGULAR_SCAN_INTERVAL_SECONDS
      );
    }
    if (command === "/adaptive") {
      return this.commandAdaptive(args, language);
    }
    if (command === "/fast") {
      return this.commandFast(args, language);
    }
    if (command === "/reset") {
      return this.commandReset(args, language);
    }

    return language === "it"
      ? `🤔 Non conosco ancora questo comando: ${command}\nProva /menu oppure /help.`
      : `🤔 I do not know this command yet: ${command}\nTry /menu or /help.`;
  }

  async commandLanguage(args, language) {
    const nextLanguage = normalizeLanguage(args[0], "");
    if (!nextLanguage) {
      return language === "it" ? "🗣️ Dimmi la lingua: /lang it oppure /lang en" : "🗣️ Tell me the language: /lang it or /lang en";
    }
    this.storage.setSetting("control_language", nextLanguage);
    await this.registerCommands(nextLanguage).catch((error) => {
      this.logger.warn(`Telegram command menu update failed: ${error.message}`);
    });
    return nextLanguage === "it" ? "✅ Lingua impostata: italiano." : "✅ Language set: English.";
  }

  commandBoolean(key, args, language) {
    const value = parseOnOff(args[0]);
    if (value === null) {
      return language === "it" ? "🙂 Mi serve on oppure off." : "🙂 I need on or off.";
    }
    this.storage.setSetting(key, value ? "true" : "false");
    return this.ok(language, `${key}=${value ? "true" : "false"}`);
  }

  commandNotifyAll(args, language) {
    const value = String(args[0] || "").trim().toLowerCase();
    if (value === "filtered") {
      this.storage.setSetting("notify_all_products", "false");
      this.storage.setSetting("notify_all_products_window", "");
      return this.ok(language, "notify_all_products=false, notify_all_products_window=off");
    }
    if (["always", "24/7", "247", "allday", "all-day"].includes(value)) {
      this.storage.setSetting("notify_all_products", "true");
      this.storage.setSetting("notify_all_products_window", "");
      return this.ok(language, "notify_all_products=true, notify_all_products_window=off");
    }
    return this.commandBoolean("notify_all_products", args, language);
  }

  commandNotifyAllWindow(args, language) {
    const value = String(args[0] || "").trim();
    if (!value) {
      return language === "it"
        ? "🕘 Scrivimi una fascia tipo /notify_all_window 09:00-22:30, oppure off."
        : "🕘 Send a window like /notify_all_window 09:00-22:30, or off.";
    }
    if (value.toLowerCase() === "off") {
      this.storage.setSetting("notify_all_products_window", "");
      return this.ok(language, "notify_all_products_window=off");
    }
    const window = parseTimeWindow(value);
    if (!window) {
      return language === "it"
        ? "🕘 Formato non valido. Usa HH:MM-HH:MM, per esempio 09:00-22:30."
        : "🕘 Invalid format. Use HH:MM-HH:MM, for example 09:00-22:30.";
    }
    this.storage.setSetting("notify_all_products_window", window.label);
    return this.ok(language, `notify_all_products_window=${window.label}`);
  }

  commandNumber(key, args, language, options = {}) {
    const value = parseNumberArg(args[0], options);
    if (value === null) {
      return language === "it" ? "🔢 Questo numero non mi torna. Riprova con un valore valido." : "🔢 That number does not look right. Try a valid value.";
    }
    this.storage.setSetting(key, String(value));
    return this.ok(language, `${key}=${value}`);
  }

  commandStrictSignals(args, language) {
    const positive = parseNumberArg(args[0], { min: 0, integer: true });
    const negative = parseNumberArg(args[1] === undefined ? "0" : args[1], { min: 0, integer: true });
    if (positive === null || negative === null) {
      return language === "it"
        ? "🧪 Uso: /strict_signals 2 0"
        : "🧪 Usage: /strict_signals 2 0";
    }
    this.storage.setSetting("strict_min_positive_signals", String(positive));
    this.storage.setSetting("strict_max_negative_signals", String(negative));
    return this.ok(language, `strict_min_positive_signals=${positive}, strict_max_negative_signals=${negative}`);
  }

  commandPanic(args, language) {
    const value = String(args[0] || "").trim().toLowerCase();
    if (!value) {
      return language === "it" ? "🚀 Uso: /panic on, /panic off oppure /panic 30" : "🚀 Usage: /panic on, /panic off, or /panic 30";
    }

    const enabled = parseOnOff(value);
    if (enabled !== null) {
      this.storage.setSetting("panic_mode", enabled ? "true" : "false");
      this.storage.setSetting("panic_until_ms", "0");
      return this.ok(language, `panic_mode=${enabled ? "true" : "false"}`);
    }

    const minutes = parseNumberArg(value, { min: 1, max: 1440, integer: true });
    if (minutes === null) {
      return language === "it" ? "🚀 Uso: /panic on, /panic off oppure /panic 30" : "🚀 Usage: /panic on, /panic off, or /panic 30";
    }

    const until = Date.now() + minutes * 60 * 1000;
    this.storage.setSetting("panic_mode", "false");
    this.storage.setSetting("panic_until_ms", String(until));
    return this.ok(language, `panic_until=${new Date(until).toISOString()}`);
  }

  commandInterval(baseKey, jitterKey, args, language, minBase) {
    const base = parseNumberArg(args[0], { min: minBase, integer: true });
    const jitter = parseNumberArg(args[1] === undefined ? "0" : args[1], { min: 0, integer: true });
    if (base === null || jitter === null) {
      return language === "it"
        ? `⏱️ Uso: /${baseKey.startsWith("panic") ? "panic_interval" : "scan_interval"} ${minBase} 0`
        : `⏱️ Usage: /${baseKey.startsWith("panic") ? "panic_interval" : "scan_interval"} ${minBase} 0`;
    }
    this.storage.setSetting(baseKey, String(base));
    this.storage.setSetting(jitterKey, String(jitter));
    return this.ok(language, `${baseKey}=${base}, ${jitterKey}=${jitter}`);
  }

  commandAdaptive(args, language) {
    const value = String(args[0] || "").trim().toLowerCase();
    const usage =
      language === "it"
        ? "🧠 Uso: /adaptive on, /adaptive off oppure /adaptive 4 45 4 12 2"
        : "🧠 Usage: /adaptive on, /adaptive off, or /adaptive 4 45 4 12 2";

    if (!value || value === "status") {
      const config = this.getConfig();
      return language === "it"
        ? [
            "🧠 Scheduler adattivo",
            "",
            `• Stato: ${boolText(config.adaptiveScanEnabled, language)}`,
            `• Idle dopo: ${config.adaptiveIdleAfterCycles} cicli`,
            `• Intervallo idle: ${config.adaptiveIdleIntervalSeconds}s`,
            `• Active per: ${config.adaptiveActiveCycles} cicli`,
            `• Intervallo active: ${config.adaptiveActiveIntervalSeconds}s + ${config.adaptiveActiveJitterSeconds}s jitter`,
            "",
            "Panic mode, se attivo, ha sempre la priorità."
          ].join("\n")
        : [
            "🧠 Adaptive scheduler",
            "",
            `• State: ${boolText(config.adaptiveScanEnabled, language)}`,
            `• Idle after: ${config.adaptiveIdleAfterCycles} cycles`,
            `• Idle interval: ${config.adaptiveIdleIntervalSeconds}s`,
            `• Active for: ${config.adaptiveActiveCycles} cycles`,
            `• Active interval: ${config.adaptiveActiveIntervalSeconds}s + ${config.adaptiveActiveJitterSeconds}s jitter`,
            "",
            "Panic mode always has priority when enabled."
          ].join("\n");
    }

    const enabled = parseOnOff(value);
    if (enabled !== null) {
      this.storage.setSetting("adaptive_scan_enabled", enabled ? "true" : "false");
      return this.ok(language, `adaptive_scan_enabled=${enabled ? "true" : "false"}`);
    }

    const idleAfter = parseNumberArg(args[0], { min: 1, integer: true });
    const idleInterval = parseNumberArg(args[1], { min: MIN_REGULAR_SCAN_INTERVAL_SECONDS, integer: true });
    const activeCycles = parseNumberArg(args[2], { min: 1, integer: true });
    const activeInterval = parseNumberArg(args[3], { min: MIN_ACTIVE_SCAN_INTERVAL_SECONDS, integer: true });
    const activeJitter = parseNumberArg(args[4] === undefined ? "0" : args[4], { min: 0, integer: true });
    if (
      idleAfter === null ||
      idleInterval === null ||
      activeCycles === null ||
      activeInterval === null ||
      activeJitter === null
    ) {
      return usage;
    }

    this.storage.setSetting("adaptive_scan_enabled", "true");
    this.storage.setSetting("adaptive_idle_after_cycles", String(idleAfter));
    this.storage.setSetting("adaptive_idle_interval_seconds", String(idleInterval));
    this.storage.setSetting("adaptive_active_cycles", String(activeCycles));
    this.storage.setSetting("adaptive_active_interval_seconds", String(activeInterval));
    this.storage.setSetting("adaptive_active_jitter_seconds", String(activeJitter));
    return this.ok(
      language,
      `adaptive_scan_enabled=true, idle_after=${idleAfter}, idle=${idleInterval}s, active_cycles=${activeCycles}, active=${activeInterval}s, jitter=${activeJitter}s`
    );
  }

  commandFast(args, language) {
    const enabled = parseOnOff(args[0]);
    if (enabled === null) {
      return language === "it" ? "⚡ Uso: /fast on oppure /fast off" : "⚡ Usage: /fast on or /fast off";
    }
    setMany(this.storage, enabled ? FAST_PROFILE_ON : FAST_PROFILE_OFF);
    return this.ok(language, enabled ? "fast profile on" : "fast profile off");
  }

  commandProfile(args, language) {
    const requested = String(args[0] || "").trim().toLowerCase();
    const profileName = requested === "notifyall" || requested === "all" ? "notify-all" : requested;
    const profile = Object.hasOwn(CONTROL_PROFILES, profileName) && CONTROL_PROFILES[profileName];
    if (!profile) {
      const names = Object.keys(CONTROL_PROFILES).join(", ");
      return language === "it"
        ? `🎛️ Scegli un profilo: ${names}`
        : `🎛️ Choose a profile: ${names}`;
    }
    setMany(this.storage, profile);
    return this.ok(language, `profile=${profileName}`);
  }

  commandLatest(args, language) {
    const first = String(args[0] || "").trim().toLowerCase();
    const mode = PRODUCT_LIST_MODES.has(first) ? first : "all";
    const limitArg = PRODUCT_LIST_MODES.has(first) ? args[1] : args[0];
    return this.formatLatest(language, mode, parseLimit(limitArg, 10, 20));
  }

  commandWhy(args, language) {
    const query = args.join(" ").trim();
    if (!query) {
      return language === "it"
        ? "🔎 Scrivimi cosa cercare, per esempio: /why maschera"
        : "🔎 Tell me what to search, for example: /why mask";
    }

    const matches = this.storage.searchProducts ? this.storage.searchProducts(query, 5) : [];
    if (matches.length === 0) {
      return language === "it"
        ? `🔎 Non trovo prodotti salvati per: ${query}`
        : `🔎 I cannot find saved products for: ${query}`;
    }

    const item = matches[0];
    return view(this.formatWhyProduct(item, language, {
      extraMatches: Math.max(0, matches.length - 1)
    }), [
      ...(this.extension?.productButtons?.(language, "all", 0, item.id) || []),
      ui(language).nav("vw:latest")
    ]);
  }

  async commandReplay(args, language) {
    const lastArg = args[args.length - 1];
    const hasLimit = Number.isInteger(Number(lastArg)) && Number(lastArg) > 0;
    const limit = parseLimit(hasLimit ? lastArg : "3", 3, 20);
    const words = hasLimit ? args.slice(0, -1) : args;
    const first = String(words[0] || "").trim().toLowerCase();
    let products = [];
    let label = "";

    if (PRODUCT_LIST_MODES.has(first)) {
      products = this.storage.recentProducts ? this.storage.recentProducts({ mode: first, limit }) : [];
      label = first;
    } else {
      const query = words.join(" ").trim();
      if (!query) {
        return language === "it"
          ? "📣 Uso: /replay testo 3, /replay unnotified 5 oppure /replay present 20"
          : "📣 Usage: /replay text 3, /replay unnotified 5, or /replay present 20";
      }
      products = this.storage.searchProducts ? this.storage.searchProducts(query, limit) : [];
      label = query;
    }

    if (products.length === 0) {
      return language === "it" ? `📣 Nulla da reinviare per: ${label}` : `📣 Nothing to replay for: ${label}`;
    }

    let sent = 0;
    const config = this.getConfig();
    for (const product of products.slice(0, limit)) {
      const scoring = this.scoreStoredProduct(product, config);
      const triggers = notificationTriggers(product, scoring, config);
      const ok = await this.telegram.sendProduct(product, {
        ...scoring,
        notificationTriggers: triggers.length > 0 ? [...triggers, "manual replay"] : ["manual replay"]
      });
      if (ok) {
        sent += 1;
        if (this.storage.markNotified) {
          this.storage.markNotified(product.id);
        }
      }
    }

    return language === "it"
      ? [
          "📣 Replay completato",
          "",
          `✅ Reinviati: ${sent}/${products.length}`,
          `🔎 Selezione: ${label}`,
          "📝 Li ho marcati come notificati nel database locale."
        ].join("\n")
      : [
          "📣 Replay complete",
          "",
          `✅ Resent: ${sent}/${products.length}`,
          `🔎 Selection: ${label}`,
          "📝 I marked them as notified in the local database."
        ].join("\n");
  }

  commandReset(args, language) {
    const key = String(args[0] || "").trim().toLowerCase();
    const keys = Object.hasOwn(RESET_ALIASES, key) ? RESET_ALIASES[key] : (USER_SETTING_KEYS.includes(key) ? [key] : null);
    if (!keys) {
      const allowed = [...new Set([...Object.keys(RESET_ALIASES), ...USER_SETTING_KEYS])].sort().join(", ");
      return language === "it" ? `🧹 Dimmi cosa ripulire: /reset key oppure /reset all\nKey: ${allowed}` : `🧹 Tell me what to clean up: /reset key or /reset all\nKeys: ${allowed}`;
    }
    for (const settingKey of keys) {
      this.storage.deleteSetting(settingKey);
    }
    return this.ok(language, key === "all" ? "all runtime overrides reset" : `${key} reset`);
  }

  ok(language, detail) {
    return language === "it"
      ? ["✅ Fatto!", "", `🔧 Aggiornato: ${detail}`, "🔄 Lo userò dal prossimo ciclo utile."].join("\n")
      : ["✅ Done!", "", `🔧 Updated: ${detail}`, "🔄 I will use it from the next useful cycle."].join("\n");
  }

  scoreStoredProduct(product, config = this.getConfig()) {
    const scoring = scoreProduct(product, config.keywords);
    if (scoring.reasons.length === 0) {
      const storedReasons = parseJsonArray(product.reasons_json);
      return {
        ...scoring,
        reasons: storedReasons
      };
    }
    return scoring;
  }

  formatProductLine(product, index = 1, language = "en") {
    const notified = notifiedBadge(product.notified, language);
    const value = formatEuro(product.estimated_value_eur);
    const title = compactText(product.title || "Untitled product", 92);
    const section = product.section || "n/a";
    return [
      `${index}. ${scoreBadge(product.score)} ${title}`,
      `   🎯 Score ${product.score} · ${notified} · 💶 ${value}`,
      `   📍 ${section} · 🕒 ${shortDate(product.last_seen_at)}`
    ].join("\n");
  }

  formatLatest(language, mode = "all", limit = 10) {
    const products = this.storage.recentProducts ? this.storage.recentProducts({ mode, limit }) : [];
    if (products.length === 0) {
      return language === "it"
        ? [
            "🧾 Ultimi prodotti",
            "",
            `Non ho ancora prodotti salvati per la vista “${modeLabel(mode, language)}”.`
          ].join("\n")
        : [
            "🧾 Latest products",
            "",
            `I do not have saved products for the “${modeLabel(mode, language)}” view yet.`
          ].join("\n");
    }

    const header =
      language === "it"
        ? "🧾 Ultimi prodotti"
        : "🧾 Latest products";
    return [
      header,
      `📚 ${language === "it" ? "Vista" : "View"}: ${modeLabel(mode, language)}`,
      `🔢 ${language === "it" ? "Mostrati" : "Shown"}: ${products.length}`,
      "",
      ...products.map((product, index) => this.formatProductLine(product, index + 1, language)),
      "",
      language === "it" ? "💡 Usa /why testo per capire un prodotto." : "💡 Use /why text to explain a product."
    ].join("\n");
  }

  formatWhyProduct(product, language, details = {}) {
    const { t } = ui(language);
    const config = this.getConfig();
    const scoring = this.scoreStoredProduct(product, config);
    const triggers = notificationTriggers(product, scoring, config);
    const blockers = notificationBlockers(product, scoring, config);
    const labels = {
      already_notified: t("già notificato", "already notified"),
      notified: t("notificato", "notified"),
      no_trigger: t("nessuna soglia raggiunta", "no trigger"),
      candidate: t("candidato", "candidate"),
      notification_limit: t("limite per ciclo", "scan limit"),
      telegram_failed: t("invio fallito", "delivery failed"),
      dry_run_would_notify: t("simulazione", "preview")
    };
    const previous = product.last_decision;
    const saved = parseJsonArray(product.last_triggers_json);
    const notes = saved.length ? saved : parseJsonArray(product.last_blockers_json).filter(s => s !== "no blockers");
    return [
      compactText(product.title, 160),
      [product.asin, product.section, formatEuro(product.estimated_value_eur)].filter(Boolean).join(" · "),
      details.extraMatches ? t("Altri risultati: ", "More matches: ") + details.extraMatches : null,
      "",
      t("Ultima valutazione salvata", "Last stored assessment") + " · " + shortDate(product.last_seen_at) + " UTC",
      previous ? labels[previous] || previous : t("Esito non registrato", "No recorded result"),
      ...notes.slice(0, 3).map(note => compactText(note, 128)),
      notifiedBadge(product.notified, language),
      "",
      t("Con le regole attuali", "Under current rules"),
      t("Punteggio: ", "Score: ") + scoring.score + " · " + (scoring.positiveSignals || 0) +
        " + / " + (scoring.negativeSignals || 0) + " −",
      ...(triggers.length ? triggers : blockers).map(note => compactText(note, 128)),
      ...(scoring.reasons || []).slice(0, 6).map(reason => "• " + compactText(reason, 120)),
      product.value_lookup_status ? t("Ricerca valore: ", "Value lookup: ") + product.value_lookup_status +
        " (" + (product.value_lookup_attempts || 0) + ")" : null
    ].filter(line => line != null).join("\n");
  }

  formatConfig(language) {
    const config = this.getConfig();
    const settings = this.storage.getSettings();
    const runtimeKeys = USER_SETTING_KEYS.filter((key) => settings[key] !== undefined);
    const lines =
      language === "it"
        ? [
            "⚙️ Configurazione efficace",
            "Questi sono i valori che sto usando adesso, inclusi eventuali override runtime.",
            "",
            `🗣️ Lingua: ${config.telegramControlLanguage}`,
            `🔔 Notify all ora: ${boolText(notifyAllActive(config), language)}`,
            `🌍 Notify all 24/7: ${boolText(config.notifyAllProducts, language)}`,
            `🕘 Finestra notify-all: ${formatWindow(config.notifyAllProductsWindow, language)}`,
            `🎯 Min score: ${config.minScoreToNotify}`,
            `💶 Min value: ${formatEuro(config.minValueToNotifyEur)}`,
            `💶 Lookup valore Vine: ${boolText(config.detailValueLookupEnabled, language)} ` +
              `(${config.detailValueLookupMaxPerCycle}/giro, minimo ${seconds(config.detailValueLookupMinIntervalMs)}, timeout ${seconds(config.detailValueLookupTimeoutMs)})`,
            `🔁 Retry valore: ${seconds(config.detailValueLookupRetryBaseMs)} → ${seconds(config.detailValueLookupRetryMaxMs)}`,
            `🧪 Strict: ${boolText(config.strictNotifyMode, language)}`,
            `🧪 Strict signals: ${config.strictMinPositiveSignals}+ / ${config.strictMaxNegativeSignals}-`,
            `📣 Max notifiche: ${config.maxNotificationsPerCycle}`,
            `⚡ Panic mode 24/7: ${boolText(config.panicMode, language)}`,
            `🚀 Panic fino a: ${config.panicUntilMs ? new Date(config.panicUntilMs).toISOString() : "nessuno"}`,
            `⏱️ Panic interval: ${config.panicScanIntervalSeconds}s jitter=${config.panicScanJitterSeconds}s`,
            `🔁 Scan interval: ${config.scanIntervalSeconds}s jitter=${config.scanJitterSeconds}s`,
            `🧠 Adaptive: ${boolText(config.adaptiveScanEnabled, language)}`,
            `🧠 Adaptive idle: dopo ${config.adaptiveIdleAfterCycles} cicli, ${config.adaptiveIdleIntervalSeconds}s`,
            `🧠 Adaptive active: ${config.adaptiveActiveCycles} cicli, ${config.adaptiveActiveIntervalSeconds}s jitter=${config.adaptiveActiveJitterSeconds}s`,
            `🌐 Page timeout: ${seconds(config.pageTimeoutMs)}`,
            `🔁 Navigation retry: ${config.sectionNavigationRetries} ` +
              `(attesa ${seconds(config.sectionNavigationRetryDelayMs)})`,
            `📦 Product ready timeout: ${seconds(config.productReadyTimeoutMs)}`,
            `🧘 Page settle: ${seconds(config.pageSettleMs)}`,
            `🧭 Section delay: ${seconds(config.sectionDelayMs)}`,
            `⚙️ Section concurrency: ${config.sectionScanConcurrency}`,
            `🧷 Reuse section pages: ${boolText(config.reuseSectionPages, language)}`,
            `🧠 Scanner turbo solo adaptive active: ${boolText(config.scannerTurboOnlyDuringAdaptiveActive, language)}`,
            `🔁 Browser recycle: ${Math.round(config.browserRestartIntervalMs / 60000)}m`,
            `🧠 Memory recycle: ${config.browserMemoryRecycleMb > 0 ? `${config.browserMemoryRecycleMb}MB` : "spento"}`,
            `📈 Crescita minima memory recycle: ${config.browserMemoryRecycleMinGrowthMb}MB`,
            "",
            `📝 Override runtime: ${runtimeKeys.length > 0 ? runtimeKeys.join(", ") : "nessuno"}`
          ]
        : [
            "⚙️ Effective configuration",
            "These are the values I am using right now, including runtime overrides.",
            "",
            `🗣️ Language: ${config.telegramControlLanguage}`,
            `🔔 Notify all now: ${boolText(notifyAllActive(config), language)}`,
            `🌍 Notify all 24/7: ${boolText(config.notifyAllProducts, language)}`,
            `🕘 Notify-all window: ${formatWindow(config.notifyAllProductsWindow, language)}`,
            `🎯 Min score: ${config.minScoreToNotify}`,
            `💶 Min value: ${formatEuro(config.minValueToNotifyEur)}`,
            `💶 Vine value lookup: ${boolText(config.detailValueLookupEnabled, language)} ` +
              `(${config.detailValueLookupMaxPerCycle}/cycle, minimum ${seconds(config.detailValueLookupMinIntervalMs)}, timeout ${seconds(config.detailValueLookupTimeoutMs)})`,
            `🔁 Value retry: ${seconds(config.detailValueLookupRetryBaseMs)} → ${seconds(config.detailValueLookupRetryMaxMs)}`,
            `🧪 Strict: ${boolText(config.strictNotifyMode, language)}`,
            `🧪 Strict signals: ${config.strictMinPositiveSignals}+ / ${config.strictMaxNegativeSignals}-`,
            `📣 Max notifications: ${config.maxNotificationsPerCycle}`,
            `⚡ Panic mode 24/7: ${boolText(config.panicMode, language)}`,
            `🚀 Panic until: ${config.panicUntilMs ? new Date(config.panicUntilMs).toISOString() : "none"}`,
            `⏱️ Panic interval: ${config.panicScanIntervalSeconds}s jitter=${config.panicScanJitterSeconds}s`,
            `🔁 Scan interval: ${config.scanIntervalSeconds}s jitter=${config.scanJitterSeconds}s`,
            `🧠 Adaptive: ${boolText(config.adaptiveScanEnabled, language)}`,
            `🧠 Adaptive idle: after ${config.adaptiveIdleAfterCycles} cycles, ${config.adaptiveIdleIntervalSeconds}s`,
            `🧠 Adaptive active: ${config.adaptiveActiveCycles} cycles, ${config.adaptiveActiveIntervalSeconds}s jitter=${config.adaptiveActiveJitterSeconds}s`,
            `🌐 Page timeout: ${seconds(config.pageTimeoutMs)}`,
            `🔁 Navigation retry: ${config.sectionNavigationRetries} ` +
              `(delay ${seconds(config.sectionNavigationRetryDelayMs)})`,
            `📦 Product ready timeout: ${seconds(config.productReadyTimeoutMs)}`,
            `🧘 Page settle: ${seconds(config.pageSettleMs)}`,
            `🧭 Section delay: ${seconds(config.sectionDelayMs)}`,
            `⚙️ Section concurrency: ${config.sectionScanConcurrency}`,
            `🧷 Reuse section pages: ${boolText(config.reuseSectionPages, language)}`,
            `🧠 Scanner turbo only during adaptive active: ${boolText(config.scannerTurboOnlyDuringAdaptiveActive, language)}`,
            `🔁 Browser recycle: ${Math.round(config.browserRestartIntervalMs / 60000)}m`,
            `🧠 Memory recycle: ${config.browserMemoryRecycleMb > 0 ? `${config.browserMemoryRecycleMb}MB` : "off"}`,
            `📈 Minimum recycle memory growth: ${config.browserMemoryRecycleMinGrowthMb}MB`,
            "",
            `📝 Runtime overrides: ${runtimeKeys.length > 0 ? runtimeKeys.join(", ") : "none"}`
          ];
    return lines.join("\n");
  }
}

module.exports = {
  helpMessage,
  parseCommand,
  TelegramControl
};
