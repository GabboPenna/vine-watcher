"use strict";

const { randomUUID } = require("node:crypto");
const { formatEuro, isNotifyAllProductsActive } = require("./notification-rules");
const { isPanicActive } = require("./scheduler");
const { CALLBACK_COMMANDS, CONTROL_PROFILES, FAST_PROFILE_ON, FAST_PROFILE_OFF, PRODUCT_LIST_MODES } = require("./control-profiles");
const { button, compact, ui, view } = require("./control-ui");

function controlCommands(language) {
  const { t } = ui(language);
  return [
    ["menu", "Vine Watcher · riepilogo", "Vine Watcher · overview"],
    ["latest", "Prodotti e motivi delle notifiche", "Products and notification reasons"],
    ["status", "Ultimo ciclo e coda Telegram", "Latest scan and Telegram queue"],
    ["notifications", "Avvisi, filtri e soglie", "Alerts, filters and thresholds"],
    ["scan", "Frequenza e modalità di scansione", "Scan intervals and modes"],
    ["settings", "Profili, lingua e configurazione", "Profiles, language and configuration"],
    ["help", "Guida ai comandi", "Command guide"]
  ].map(([command, it, en]) => ({ command, description: t(it, en) }));
}

function helpMessage(language, topic = "main") {
  const { t } = ui(language);
  const topics = {
    main: [
      t("Guida · Comandi principali", "Help · Main commands"),
      "",
      t("/menu  Riepilogo", "/menu  Overview"),
      t("/status  Ultima scansione e coda", "/status  Last scan and queue"),
      t("/dashboard  Archivio e ultimi cicli", "/dashboard  Archive and recent scans"),
      t("/latest  Prodotti e dettagli", "/latest  Products and details"),
      t("/notifications  Notifiche e filtri", "/notifications  Alerts and filters"),
      t("/scan  Frequenza di scansione", "/scan  Scan intervals"),
      t("/settings  Profili e lingua", "/settings  Profiles and language"),
      t("/config  Tutti i valori attuali", "/config  All current values")
    ],
    products: [
      t("Prodotti · Ricerca e reinvio", "Products · Search and replay"), "",
      "/latest present 10",
      t("Viste", "Views") + ": all, present, gone, reappeared, notified, unnotified, ignored, top", "",
      t("/why trapano  Cerca per nome o ASIN", "/why drill  Find by name or ASIN"),
      t("/replay trapano 3", "/replay drill 3"),
      "/replay present 20",
      t("Il reinvio segna i prodotti come notificati.", "Replay marks products as notified.")
    ],
    alerts: [
      t("Notifiche · Comandi", "Alerts · Commands"), "",
      t("/notify_all filtered  Solo filtri, senza fascia", "/notify_all filtered  Filters only, no window"),
      t("/notify_all always  Tutti 24/7, senza fascia", "/notify_all always  All day, clear window"),
      t("/notify_all on|off  Mantieni la fascia", "/notify_all on|off  Keep saved window"),
      "/notify_all_window 09:00-22:30", "/notify_all_window off",
      t("Per usare la fascia, disattiva prima il 24/7 con /notify_all off.", "For timed alerts, disable 24/7 with /notify_all off first."), "",
      "/min_score 5", "/min_value 35", "/strict on|off",
      t("/strict_signals 2 0  Min. positivi e max. negativi", "/strict_signals 2 0  Min positive and max negative"),
      t("/max_notifications 10  Per ciclo", "/max_notifications 10  Per scan")
    ],
    scan: [
      t("Scansione · Comandi", "Scanning · Commands"), "",
      t("Intervallo in secondi e ritardo casuale massimo:", "Interval and maximum random delay in seconds:"),
      "/scan_interval 30 10", "/panic_interval 5 0", "",
      t("/panic 30  Priorità per 30 minuti", "/panic 30  Priority for 30 minutes"),
      "/panic on|off", "/fast on|off", "/adaptive on|off", "/adaptive 4 45 4 12 2",
      t("Cicli prima della pausa, secondi a riposo, cicli veloci, secondi in attività, ritardo casuale.",
        "Cycles before idle, idle seconds, fast cycles, active seconds, random delay.")
    ],
    settings: [
      t("Impostazioni · Comandi", "Settings · Commands"), "",
      "/lang it|en", "/profile balanced|conservative|drop|notify-all", "",
      t("/reset  Elenco delle chiavi", "/reset  List keys"),
      t("/reset score  Ripristina la soglia iniziale", "/reset score  Restore the default threshold"),
      t("/reset all  Rimuove tutte le modifiche, anche la lingua.", "/reset all  Clears all overrides, including language."),
      t("I comandi scritti si applicano subito.", "Typed commands apply immediately.")
    ]
  };
  return topics[topic].join("\n");
}

function home(control, language) {
  const { t, refresh } = ui(language);
  const config = control.getConfig();
  const { lastCycle: cycle, outbox } = control.getStatus();
  const clock = cycle?.completedAt && new Date(cycle.completedAt).toLocaleTimeString(
    "en-GB", { timeZone: config.timezoneId });
  const title = t("Ultimo ciclo", "Last scan");
  const priority = isPanicActive(config);
  const cadence = priority ? t("Priorità", "Priority") + " · " + config.panicScanIntervalSeconds + " s"
    : config.adaptiveScanEnabled ? t("Adattiva", "Adaptive") + " · " + config.adaptiveActiveIntervalSeconds +
      " / " + config.adaptiveIdleIntervalSeconds + " s"
    : t("Normale", "Normal") + " · " + config.scanIntervalSeconds + " s";
  return view([
    "Vine Watcher" + (cycle?.dryRun ? t(" · Simulazione", " · Preview") : ""),
    "",
    cycle ? title + (clock ? " · " + clock : "") + " · " + cycle.elapsedSeconds + " s"
      : t("In attesa del primo ciclo", "Waiting for first scan"),
    cycle?.success === false ? t("⚠ Scansione fallita", "⚠ Scan failed") + " · " + cycle.failureKind
      : cycle ? t(`${cycle.scanned} visti · ${cycle.newProducts} nuovi · ${cycle.notified} avvisi`,
        `${cycle.scanned} seen · ${cycle.newProducts} new · ${cycle.notified} alerts`) : null,
    cycle?.sectionFailures?.length ? t("⚠ Scansione parziale", "⚠ Partial scan") : null,
    cycle?.telegramFailures ? t("⚠ Invii falliti: ", "⚠ Failed deliveries: ") + cycle.telegramFailures : null,
    outbox?.pending ? t("In coda: ", "Queued: ") + outbox.pending + " · " + outbox.oldestSeconds + " s" : null,
    "",
    t("Scansione: ", "Scans: ") + cadence,
    t("Notifiche: ", "Alerts: ") + (isNotifyAllProductsActive(config) ?
      t("tutti i prodotti", "all products") : t("con filtri", "filtered"))
  ], [
    [button(t("📊 Stato", "📊 Status"), "vw:status"), button(t("📦 Prodotti", "📦 Products"), "vw:latest")],
    [button(t("🔔 Notifiche", "🔔 Alerts"), "vw:notifications"), button(t("⏱ Scansione", "⏱ Scanning"), "vw:scan")],
    [button(t("⚙ Impostazioni", "⚙ Settings"), "vw:settings"), button(t("Guida", "Help"), "vw:help")],
    [...(control.extension?.homeButtons?.(language) || []), refresh("vw:menu")]
  ]);
}

function statusView(control, language, archive) {
  const { t, nav } = ui(language);
  const { scanner, lastCycle: cycle, outbox, memory } = control.getStatus();
  if (archive) {
    const totals = control.storage.archiveTotals();
    const timeZone = control.getConfig().timezoneId;
    const cycles = control.storage.recentScanCycles(5);
    return view([
      t("Archivio · Prodotti salvati: ", "Archive · Saved products: ") + totals.total,
      t("Presenti", "Present") + ": " + (totals.present ?? "—") + " · " + t("Notificati", "Notified") + ": " + totals.notified,
      t("Punteggio massimo", "Best score") + ": " + (totals.max_score ?? "—"), "",
      t("Ultimi cicli · visti / nuovi / avvisi", "Recent scans · seen / new / alerts"),
      ...cycles.map(c => new Date(c.completed_at).toLocaleTimeString("en-GB", { timeZone }) +
        `   ${c.scanned} / ${c.new_products} / ${c.notified}` + (c.success === 0 ? " ⚠" : "")),
      !cycles.length ? t("Nessun ciclo salvato", "No saved scans") : null
    ], [nav("vw:status", "vw:dashboard")]);
  }
  return view([
    t("Stato · Ultimo ciclo", "Status · Last scan"),
    !cycle ? t("In attesa di dati", "Waiting for data") :
      cycle.success === false ? t("⚠ Errore: ", "⚠ Error: ") + cycle.failureKind : null,
    cycle?.completedAt ? new Date(cycle.completedAt).toLocaleString(language === "it" ? "it-IT" : "en-GB",
      { timeZone: control.getConfig().timezoneId }) : null,
    cycle ? t("Durata: ", "Duration: ") + cycle.elapsedSeconds + " s · " + t("Visti: ", "Seen: ") + cycle.scanned : null,
    cycle ? t("Nuovi: ", "New: ") + cycle.newProducts + t(" · Avvisi: ", " · Alerts: ") + cycle.notified : null,
    ...(cycle?.sections || []).map(s => `  ${s.name}: ${s.scanned}`),
    ...(cycle?.sectionFailures || []).map(s => "⚠ " + (s.name || s.section || t("Sezione", "Section"))),
    "", t("Coda Telegram: ", "Telegram queue: ") + (outbox?.pending ?? "—") +
      (outbox?.pending ? " · " + outbox.oldestSeconds + " s" : ""),
    t("Invii falliti nel ciclo: ", "Failed this scan: ") + (cycle?.telegramFailures ?? "—"),
    scanner?.mode ? "Scanner: " + scanner.mode : null,
    memory ? t("Memoria: ", "Memory: ") + (memory.usedMb ?? memory.processTreeRssMb) + " MiB" : null
  ], [[button(t("Archivio e cicli", "Archive and scans"), "vw:dashboard")], nav("vw:menu", "vw:status")]);
}

function productLabels(language) {
  const { t } = ui(language);
  return {
    all: t("Tutti", "All"), present: t("Presenti", "Present"), reappeared: t("Ricomparsi", "Returned"),
    notified: t("Notificati", "Notified"), unnotified: t("Non notificati", "Not notified"),
    top: t("Punteggio", "Top score"), gone: t("Scomparsi", "Gone"), ignored: t("Ignorati", "Ignored")
  };
}

function productList(control, language, mode, page, action = "list") {
  const { t, pager, nav } = ui(language);
  const labels = productLabels(language);
  if (!PRODUCT_LIST_MODES.has(mode) || page > 9) return null;
  const back = nav(`vw:list:${mode}:${page}`);
  if (action === "views") {
    const buttons = Object.entries(labels).map(([key, label]) => button(label, "vw:list:" + key + ":0", mode === key));
    return view(t("Prodotti · Scegli una vista", "Products · Choose a view"), [
      buttons.slice(0, 2), buttons.slice(2, 4), buttons.slice(4, 6), buttons.slice(6), back
    ]);
  }
  if (action === "replay") return view(helpMessage(language, "products"), [back]);
  const products = control.storage.recentProducts({ mode, limit: 50, summary: true });
  const pages = Math.ceil(products.length / 5);
  page = Math.min(page, Math.max(0, pages - 1));
  const path = p => `vw:list:${mode}:${p}`;
  return view([
    t("Prodotti · ", "Products · ") + labels[mode],
    products.length ? t("Apri un prodotto per vedere i motivi.", "Open a product to see why.")
      : t("Nessun prodotto in questa vista.", "No products in this view."),
    t("Ricerca: /why nome o ASIN", "Search: /why name or ASIN")
  ], [
    ...products.slice(page * 5, page * 5 + 5).map(p => [
      button((p.notified ? "🔔 " : "") + compact(p.title || p.asin, 32), `vw:item:${mode}:${page}:${p.id}`)
    ]),
    pager(page, pages, path),
    [button(t("Cambia vista", "Change view"), `vw:views:${mode}:${page}`), button(t("Reinvio", "Replay"), `vw:replay:${mode}:${page}`)],
    nav("vw:menu", path(page))
  ]);
}

function productDetails(control, language, mode, page, id) {
  if (!PRODUCT_LIST_MODES.has(mode) || !Number.isSafeInteger(id)) return null;
  const { t, nav } = ui(language);
  const product = control.storage.productById(id);
  const back = nav(`vw:list:${mode}:${page}`);
  if (!product) return view(t("Articolo non più in archivio.", "No longer in the archive."), [back]);
  const rows = control.extension?.productButtons?.(language, mode, page, id) || [];
  return view(control.formatWhyProduct(product, language), [...rows, back]);
}

function filters(c, language) {
  const { t, nav } = ui(language);
  const off = t("spento", "off");
  const score = c.minScoreToNotify;
  const value = c.minValueToNotifyEur;
  const limit = c.maxNotificationsPerCycle;
  const choices = (key, values, active, label) =>
    values.map(n => button(label(n), `vw:${key}:${n}`, n === active));
  return view([
    t("Notifiche · Soglie", "Alerts · Thresholds"), "",
    t("Punteggio minimo: ", "Min score: ") + score,
    t("Oppure valore: ", "Or value: ") + (value ? formatEuro(value) : off),
    t("Limite per ciclo: ", "Limit per scan: ") + limit,
    t("Filtro rigoroso: ", "Strict mode: ") + (c.strictNotifyMode ?
      t(`min. ${c.strictMinPositiveSignals} positivi, max. ${c.strictMaxNegativeSignals} negativi`,
        `min. ${c.strictMinPositiveSignals} positive, max. ${c.strictMaxNegativeSignals} negative`) : off),
    "", t("Il filtro rigoroso vale solo per il punteggio.", "Strict mode only affects the score."),
    isNotifyAllProductsActive(c) ? t("Ora ricevi tutto: le soglie non si applicano.", "All alerts are active: thresholds are bypassed.") : null
  ], [
    choices("score", [5, 10, 20], score, n => t("Punti ", "Score ") + n),
    choices("value", [0, 35, 50], value, n => n ? "€" + n : t("€ spento", "€ off")),
    choices("limit", [5, 10, 20], limit, n => "Max " + n),
    [button(t("Rigoroso", "Strict"), "vw:strict:on", c.strictNotifyMode),
      button(t("Standard", "Standard"), "vw:strict:off", !c.strictNotifyMode)],
    [button(t("Altri valori", "Custom values"), "vw:guide:alerts:filters")], nav("vw:notifications")
  ]);
}

function panel(control, data, language) {
  const { t, nav } = ui(language);
  const c = control.getConfig();
  const window = c.notifyAllProductsWindow;
  const priority = isPanicActive(c);
  switch (data) {
    case "vw:menu": return home(control, language);
    case "vw:status":
    case "vw:dashboard": return statusView(control, language, data === "vw:dashboard");
    case "vw:latest": return productList(control, language, "all", 0);
    case "vw:notifications":
      return view([
        t("Notifiche · Telegram", "Alerts · Telegram"), "",
        t("Adesso: ", "Now: ") + (isNotifyAllProductsActive(c) ? t("tutti i prodotti", "all products") : t("solo con filtri", "filtered only")),
        t("Fascia per ricevere tutto: ", "All alerts window: ") + (window || t("nessuna", "none")),
        window && c.notifyAllProducts ? t("Il 24/7 ha la precedenza sulla fascia.", "24/7 overrides the window.") : null,
        t("Limite per ciclo: ", "Limit per scan: ") + c.maxNotificationsPerCycle,
        "", t("Fuori fascia valgono le soglie. I prodotti già notificati non vengono reinviati.",
          "Outside the window, thresholds apply. Already notified items are not resent.")
      ], [
        [button(t("Solo filtri", "Filters only"), "vw:notify_all:filtered", !c.notifyAllProducts && !window),
          button(t("Tutto 24/7", "All 24/7"), "vw:notify_all:always", c.notifyAllProducts)],
        ...(window ? [[button(t("Usa fascia", "Use window"), "vw:notify_all:off", !c.notifyAllProducts),
          button(t("Elimina fascia", "Clear window"), "vw:notify_all_window:off")]] : []),
        [button(t("Soglie e limiti", "Thresholds"), "vw:filters"), button(t("Orari e comandi", "Hours and help"), "vw:guide:alerts:notifications")],
        nav()
      ]);
    case "vw:filters": return filters(c, language);
    case "vw:scan":
      return view([
        t("Scansione · Frequenza", "Scanning · Frequency"), "",
        t("Normale: ", "Normal: ") + c.scanIntervalSeconds + " s (+" + c.scanJitterSeconds + " s)",
        t("Adattiva: ", "Adaptive: ") + (c.adaptiveScanEnabled ? "ON" : "OFF"),
        t(`Riposo: ${c.adaptiveIdleIntervalSeconds} s dopo ${c.adaptiveIdleAfterCycles} cicli`,
          `Idle: ${c.adaptiveIdleIntervalSeconds} s after ${c.adaptiveIdleAfterCycles} scans`),
        t(`Attività: ${c.adaptiveActiveIntervalSeconds} s per ${c.adaptiveActiveCycles} cicli`,
          `Active: ${c.adaptiveActiveIntervalSeconds} s for ${c.adaptiveActiveCycles} scans`),
        "", t("Priorità: ", "Priority: ") + (priority ? c.panicScanIntervalSeconds + " s" : "OFF") +
          (!c.panicMode && priority ? " · " + Math.ceil((c.panicUntilMs - Date.now()) / 60000) + " min" : ""),
        t("La priorità prevale sugli altri intervalli.", "Priority overrides other intervals.")
      ], [
        [button(t("Adattiva ON", "Adaptive ON"), "vw:adaptive:on", c.adaptiveScanEnabled),
          button(t("Adattiva OFF", "Adaptive OFF"), "vw:adaptive:off", !c.adaptiveScanEnabled)],
        [button(t("Priorità 30 min", "Priority 30 min"), "vw:panic:30"), button(t("Priorità OFF", "Priority OFF"), "vw:panic:off", !priority)],
        [button(t("Preimpostazioni", "Presets"), "vw:presets"), button(t("Altri intervalli", "Set intervals"), "vw:guide:scan:scan")], nav()
      ]);
    case "vw:presets":
      return view(t("Scansione · Preimpostazioni", "Scanning · Presets"), [
        [button(t("Adattiva · 12 / 45 s", "Adaptive · 12 / 45 s"), "vw:adaptive:default")],
        [button(t("Veloce", "Fast"), "vw:fast:on"), button(t("Conservativa", "Conservative"), "vw:fast:off")], nav("vw:scan")
      ]);
    case "vw:settings":
      return view(t("Impostazioni · Vine Watcher", "Settings · Vine Watcher"), [
        [button(t("Profili", "Profiles"), "vw:profiles"), button(t("Lingua", "Language"), "vw:language")],
        [button(t("Configurazione completa", "Full configuration"), "vw:config")],
        [button(t("Ripristino e comandi", "Reset and commands"), "vw:guide:settings:settings")], nav()
      ]);
    case "vw:language":
      return view(t("Impostazioni · Lingua", "Settings · Language"), [
        [button("Italiano", "vw:lang:it", language === "it"), button("English", "vw:lang:en", language === "en")],
        nav("vw:settings")
      ]);
    case "vw:profiles":
      return view(t("Profili · Scegli per vedere le modifiche", "Profiles · Select to preview changes"), [
        [button(t("Bilanciato", "Balanced"), "vw:profile:balanced"), button(t("Selettivo", "Conservative"), "vw:profile:conservative")],
        [button("Drop", "vw:profile:drop"), button(t("Tutti 24/7", "All 24/7"), "vw:profile:notify-all")], nav("vw:settings")
      ]);
    case "vw:config": return view(control.formatConfig(language), [nav("vw:settings", data)]);
    case "vw:help":
      return view(helpMessage(language), [
        [button(t("Prodotti", "Products"), "vw:guide:products"), button(t("Notifiche", "Alerts"), "vw:guide:alerts")],
        [button(t("Scansione", "Scanning"), "vw:guide:scan"), button(t("Impostazioni", "Settings"), "vw:guide:settings")],
        nav()
      ]);
  }
  const guide = /^vw:guide:(products|alerts|settings|scan)(?::(filters|notifications|scan|settings))?$/.exec(data);
  if (guide) return view(helpMessage(language, guide[1]), [nav("vw:" + (guide[2] || "help"))]);
  const list = /^vw:(list|views|replay):([a-z]+):(\d)$/.exec(data);
  if (list) return productList(control, language, list[2], Number(list[3]), list[1]);
  const item = /^vw:item:([a-z]+):(\d):(\d{1,16})$/.exec(data);
  if (item) return productDetails(control, language, item[1], Number(item[2]), Number(item[3]));
  return control.extension?.panel?.(control, data, language);
}

function preview(key, language) {
  const { t } = ui(language);
  const [, group, value] = key.split(":");
  const preset = group === "profile" ? CONTROL_PROFILES[value] :
    group === "fast" ? (value === "on" ? FAST_PROFILE_ON : FAST_PROFILE_OFF) : null;
  if (preset) {
    const lines = [
      t("Intervallo normale: ", "Normal interval: ") + preset.scan_interval_seconds + " s (+" + preset.scan_jitter_seconds + " s)",
      t("Priorità: ", "Priority: ") + (preset.panic_mode === "true" ? preset.panic_scan_interval_seconds + " s" : "OFF"),
      t("Aggiorna anche i tempi del browser.", "Browser timings will also change.")
    ];
    if (preset.section_scan_concurrency) lines.push(t("Sezioni in parallelo: ", "Parallel sections: ") + preset.section_scan_concurrency);
    if (group === "profile") lines.push(
      t("Adattiva e fascia oraria disattivate.", "Adaptive scans and time window disabled."),
      preset.notify_all_products === "true" ? t("Tutti i prodotti 24/7", "All products 24/7") :
        t("Filtro rigoroso: ", "Strict filters: ") + preset.min_score_to_notify + t(" punti o €", " points or €") + preset.min_value_to_notify_eur,
      t("Limite per ciclo: ", "Limit per scan: ") + preset.max_notifications_per_cycle,
      t("Riciclo per memoria: ", "Memory recycle: ") + (preset.browser_memory_recycle_mb === "0" ? "OFF" : preset.browser_memory_recycle_mb + " MB")
    );
    return [group === "profile" ? "vw:profiles" : "vw:presets", lines.join("\n")];
  }
  switch (group) {
    case "notify_all": return ["vw:notifications", {
      filtered: t("Solo filtri. Elimina la fascia oraria.", "Filters only. Clear the window."),
      always: t("Tutti i prodotti 24/7. Elimina la fascia oraria.", "All products 24/7. Clear the window."),
      on: t("Tutti i prodotti 24/7. Mantieni la fascia salvata.", "All products 24/7. Keep the saved window."),
      off: t("Disattiva il 24/7. Mantieni l’eventuale fascia oraria.", "Disable 24/7. Keep any time window.")
    }[value]];
    case "notify_all_window": return ["vw:notifications", t("Elimina la fascia, senza cambiare il 24/7.", "Clear the window without changing 24/7.")];
    case "score": return ["vw:filters", t("Punteggio minimo: ", "Minimum score: ") + value];
    case "value": return ["vw:filters", value === "0" ? t("Disattiva la soglia in euro.", "Disable the value threshold.") :
      t("Valore minimo: €", "Minimum value: €") + value];
    case "strict": return ["vw:filters", t("Filtro rigoroso: ", "Strict mode: ") + value.toUpperCase()];
    case "limit": return ["vw:filters", t("Limite per ciclo: ", "Limit per scan: ") + value];
    case "adaptive": return value === "default"
      ? ["vw:presets", t("Adattiva ON. Dopo 4 cicli: 45 s. In attività: 12 s (+2 s) per 4 cicli.",
        "Adaptive ON. After 4 scans: 45 s. Active: 12 s (+2 s) for 4 scans.")]
      : ["vw:scan", t("Adattiva: ", "Adaptive: ") + value.toUpperCase()];
    case "panic": return ["vw:scan", value === "off" ? t("Disattiva la priorità.", "Turn priority off.") :
      t("Priorità per 30 minuti. Sostituisce la priorità attuale.", "Priority for 30 minutes. Replaces current priority.")];
    case "lang": return ["vw:language", value === "it" ? "Italiano" : "English"];
  }
}

async function route(control, data, language, messageId, sender) {
  const { t, nav } = ui(language);
  const pending = control.pendingEdit;
  control.pendingEdit = null;
  const expired = () => view(t("Pulsante scaduto. Riapri il menu.", "Button expired. Reopen the menu."), [nav()]);
  if (data.startsWith("vw:apply:")) {
    if (!pending || data !== pending.token || messageId !== pending.messageId ||
        sender !== pending.sender || Date.now() >= pending.until) return expired();
    await control.executeCommand(CALLBACK_COMMANDS[pending.key]);
    const next = control.language();
    const response = panel(control, pending.parent, next);
    response.text = (next === "it" ? "✓ Modifica salvata" : "✓ Changes saved") + "\n\n" + response.text;
    return response;
  }
  // Old keyboards also use these IDs. Never execute a command taken from callback data.
  if (Object.hasOwn(CALLBACK_COMMANDS, data) && messageId) {
    const [parent, description] = preview(data, language);
    const token = "vw:apply:" + randomUUID();
    control.pendingEdit = { token, messageId, sender, parent, key: data, until: Date.now() + 120000 };
    return view([t("Confermi la modifica?", "Apply this change?"), "", description, "", CALLBACK_COMMANDS[data]], [
      [button(t("Annulla", "Cancel"), parent), button(t("Conferma", "Confirm"), token)]
    ]);
  }
  return panel(control, data, language) || expired();
}

module.exports = { controlCommands, helpMessage, panel, productLabels, route };
