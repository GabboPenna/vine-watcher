"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { loadConfig } = require("../src/config");
const { runCycle } = require("../src/index");
const { ProductStorage } = require("../src/storage");
const { ProductSender } = require("../src/product-sender");
const { serviceMemoryMb, memorySample, recyclePlan } = require("../src/browser-memory");
const { ValueWorker } = require("../src/value-worker");
const { nextScanDelayMs, remainingScanDelayMs, updateAdaptiveState } = require("../src/scheduler");
const { applyRuntimeSettings } = require("../src/runtime-config");
const { FAST_PROFILE_ON, FAST_PROFILE_OFF, CONTROL_PROFILES } = require("../src/control-profiles");

const logger = { info() {}, warn() {}, error() {}, debug() {} };
const section = { name: "Additional items", url: "https://www.amazon.it/vine/vine-items?queue=encore" };
const scoring = { score: 0, reasons: [], notificationTriggers: ["notify all products mode"] };
function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}
function product(n) {
  return { asin: `B0LAT${String(n).padStart(5, "0")}`, title: `Test product ${n}`, section: section.name,
    section_url: section.url, vine_recommendation_id: `test-recommendation-${n}`, estimated_value_eur: null };
}
function fixture(overrides = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "vine-latency-"));
  const database = path.join(directory, "test.sqlite");
  const storage = new ProductStorage(database, logger);
  storage.init();
  const config = loadConfig({ sections: [section], sectionDelayMs: 0, notifyAllProducts: true,
    notifyAllProductsWindow: "", maxNotificationsPerCycle: 10, detailValueLookupMinIntervalMs: 0,
    detailValueLookupMaxPerCycle: 10, detailValueLookupEnabled: true, ...overrides });
  const sent = [], edits = [];
  const telegram = {
    async sendProduct(p) { sent.push(p); return { chatId: 123, messageId: sent.length, kind: "photo" }; },
    async editProductNotification(handle, p) { edits.push({ handle, product: p }); return true; }
  };
  const sender = new ProductSender({ storage, telegram, intervalMs: 0, logger });
  sender.beginCycle(config.maxNotificationsPerCycle);
  const scanner = { async scanSection() { return []; }, async enrichProductValue(p) { return { ...p, estimated_value_eur: 55 }; } };
  const worker = new ValueWorker({ storage, telegram: sender, getConfig: () => config, getScanner: () => scanner, logger });
  return { directory, database, storage, config, telegram, sender, scanner, worker, sent, edits,
    save(n) { return storage.saveProduct(product(n), scoring).product; },
    async close() { worker.paused = true; await sender.close(); await worker.close(); storage.close(); fs.rmSync(directory, { recursive: true, force: true }); }
  };
}

async function testNewProductsDoNotWaitForValues() {
  const f = fixture();
  const gate = deferred(), started = deferred();
  try {
    const old = f.save(1);
    f.storage.markNotified(old.id, { messageId: 99, kind: "photo" });
    f.scanner.enrichProductValue = async (p) => { started.resolve(); await gate.promise; return { ...p, estimated_value_eur: 70 }; };
    const pending = f.worker.kick();
    assert.equal(f.worker.kick(), pending, "Only one value batch may be active");
    await started.promise;
    f.scanner.scanSection = async () => [product(1), product(2), product(3)];
    let timer;
    try {
      await Promise.race([
        runCycle({ ...f, telegram: f.sender, logger }),
        new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("Notification waited for a value lookup")), 2000); })
      ]);
    } finally { clearTimeout(timer); }
    assert.deepEqual(f.sent.map((p) => p.asin), [product(2).asin, product(3).asin]);
    assert.equal(f.edits.length, 0);
    gate.resolve();
    await pending;
    assert.equal(f.edits.length, 1);
    assert.equal(f.storage.productById(old.id).estimated_value_eur, 70);
  } finally { gate.resolve(); await f.close(); }
}

async function testValueOnlyNotificationAndDuplicates() {
  const f = fixture({ notifyAllProducts: false, minScoreToNotify: 999, minValueToNotifyEur: 35 });
  try {
    f.scanner.scanSection = async () => [product(1)];
    const result = await runCycle({ ...f, telegram: f.sender, logger });
    assert.equal(result.notified, 0);
    await f.worker.kick();
    assert.equal(f.sent.length, 1, "Value-only match is delivered without another scan");
    assert.equal(f.sent[0].estimated_value_eur, 55);
    const saved = f.storage.findExisting(product(1));
    assert.equal(saved.notified, 1);
    assert.equal(saved.value_lookup_status, "found");
    assert.equal(saved.value_lookup_attempts, 1);
    await Promise.all([f.sender.sendProduct(saved, scoring), f.sender.sendProduct(saved, scoring)]);
    await runCycle({ ...f, telegram: f.sender, logger });
    assert.equal(f.sent.length, 1);
  } finally { await f.close(); }
}

async function testLookupCannotRestoreMissingInventory() {
  const f = fixture();
  const gate = deferred(), started = deferred();
  try {
    const saved = f.save(1);
    f.scanner.enrichProductValue = async (p) => { started.resolve(); await gate.promise; return { ...p, estimated_value_eur: 60 }; };
    const pending = f.worker.kick();
    await started.promise;
    f.storage.markMissingProducts("later-scan");
    const before = f.storage.productById(saved.id);
    gate.resolve(); await pending;
    const after = f.storage.productById(saved.id);
    assert.equal(after.present_now, 0);
    assert.equal(after.last_inventory_at, before.last_inventory_at);
    assert.equal(after.last_seen_at, before.last_seen_at);
    assert.equal(after.estimated_value_eur, 60);
    assert.equal(f.sent.length, 0);
  } finally { gate.resolve(); await f.close(); }
}

async function testDurableRetryAndSpacing() {
  const f = fixture({ detailValueLookupMinIntervalMs: 30000 });
  try {
    const first = f.save(1);
    f.scanner.enrichProductValue = async () => { throw new Error("HTTP 503"); };
    await f.worker.kick();
    const failed = f.storage.productById(first.id);
    assert.equal(failed.value_lookup_status, "error");
    assert.ok(Date.parse(failed.value_lookup_next_at) > Date.now());
    // A fresh worker (as after restart) still respects the persisted retry.
    const replacement = new ValueWorker({ storage: f.storage, telegram: f.sender, getConfig: () => f.config, getScanner: () => f.scanner, logger });
    await replacement.kick();
    assert.equal(replacement.stats.attempts, 0);
    await replacement.close();
    f.save(2);
    f.scanner.enrichProductValue = async (p) => ({ ...p, estimated_value_eur: 80 });
    await f.worker.kick();
    assert.equal(f.worker.stats.attempts, 1, "Global spacing spans batches");
    f.worker.rateState.lastAttemptAt = Date.now() - 30001;
    await f.worker.kick();
    assert.equal(f.worker.stats.attempts, 2);
    f.storage.db.prepare("UPDATE products SET value_lookup_next_at = NULL WHERE id = ?").run(first.id);
    f.worker.rateState.lastAttemptAt = Date.now() - 30001;
    await f.worker.kick();
    assert.equal(f.storage.productById(first.id).value_lookup_attempts, 2);
    assert.equal(f.storage.productById(first.id).estimated_value_eur, 80);
  } finally { await f.close(); }
}

async function testSharedNotificationBudget() {
  const f = fixture({ maxNotificationsPerCycle: 1, detailValueLookupMaxPerCycle: 1 });
  try {
    const a = f.save(1), b = f.save(2);
    await f.sender.sendProduct(a, scoring);
    await f.worker.kick();
    assert.equal(f.sent.length, 1);
    assert.equal(f.storage.productById(b.id).estimated_value_eur, 55);
    assert.equal(f.storage.productById(b.id).notified, 0);
    f.sender.beginCycle(1);
    await f.sender.sendProduct(f.storage.productById(b.id), scoring);
    assert.equal(f.sent.length, 2);
  } finally { await f.close(); }
}

async function testNewNotificationsAheadOfQueuedEdits() {
  const f = fixture();
  const gate = deferred();
  try {
    const a = f.save(1), b = f.save(2);
    const events = [];
    f.telegram.sendProduct = async (p) => { events.push(`send:${p.id}`); if (p.id === a.id) await gate.promise; return { messageId: p.id }; };
    f.telegram.editProductNotification = async () => { events.push("edit"); return true; };
    const p1 = f.sender.sendProduct(a, scoring);
    const edit = f.sender.editProductNotification({}, a, scoring);
    const p2 = f.sender.sendProduct(b, scoring);
    const duplicate = f.sender.sendProduct(b, scoring);
    gate.resolve();
    await Promise.all([p1, edit, p2, duplicate]);
    assert.deepEqual(events, [`send:${a.id}`, `send:${b.id}`, "edit"]);
  } finally { gate.resolve(); await f.close(); }
}

async function testPauseAndDurableEdits() {
  const f = fixture();
  const gate = deferred(), started = deferred();
  try {
    const p = f.save(1);
    f.storage.markNotified(p.id, { messageId: 22, kind: "photo" });
    f.scanner.enrichProductValue = async (value) => { started.resolve(); await gate.promise; return { ...value, estimated_value_eur: 90 }; };
    const pending = f.worker.kick();
    await started.promise;
    const paused = f.worker.pause();
    gate.resolve(); await pending; await paused;
    assert.equal(f.edits.length, 0);
    assert.equal(f.storage.productById(p.id).value_edit_pending, 1);
    f.worker.resume();
    f.telegram.editProductNotification = async () => { throw new Error("temporary failure"); };
    await f.worker.kick();
    assert.equal(f.storage.productById(p.id).value_edit_pending, 1);
    f.storage.db.prepare("UPDATE products SET value_edit_next_at = NULL WHERE id = ?").run(p.id);
    f.telegram.editProductNotification = async () => true;
    await f.worker.kick();
    assert.equal(f.storage.productById(p.id).value_edit_pending, 0);
    assert.equal(f.worker.stats.attempts, 1, "Editing must not repeat the value request");
  } finally { gate.resolve(); await f.close(); }
}

function testCadenceAndFastProfiles() {
  assert.equal(remainingScanDelayMs(20000, 4200), 15800);
  assert.equal(remainingScanDelayMs(8000, 4200), 3800);
  assert.equal(remainingScanDelayMs(8000, 12000), 0);
  assert.equal(remainingScanDelayMs(8000, 90000, 60000), 60000);
  assert.equal(remainingScanDelayMs(8000, -100), 8000);
  const config = applyRuntimeSettings(loadConfig(), {
    panic_mode: "false", panic_until_ms: "0", adaptive_scan_enabled: "true",
    scan_interval_seconds: "8", scan_jitter_seconds: "0",
    adaptive_idle_after_cycles: "2", adaptive_idle_interval_seconds: "8",
    adaptive_active_cycles: "12", adaptive_active_interval_seconds: "6", adaptive_active_jitter_seconds: "0"
  });
  const state = { idleCycles: 0, activeCyclesRemaining: 0 };
  assert.equal(nextScanDelayMs(config, state), 8000);
  for (let cycle = 0; cycle < 2; cycle++) updateAdaptiveState(state, {}, config);
  assert.equal(nextScanDelayMs(config, state), 8000);
  updateAdaptiveState(state, { newProducts: 1 }, config);
  assert.equal(nextScanDelayMs(config, state), 6000);
  for (let cycle = 0; cycle < 12; cycle++) updateAdaptiveState(state, {}, config);
  assert.equal(nextScanDelayMs(config, state), 8000);
  const fast = applyRuntimeSettings(config, {
    scan_interval_seconds: "5", adaptive_idle_interval_seconds: "5",
    adaptive_active_cycles: "64", adaptive_active_interval_seconds: "3"
  });
  assert.equal(nextScanDelayMs(fast, state), 5000);
  updateAdaptiveState(state, { newProducts: 1 }, fast);
  assert.equal(nextScanDelayMs(fast, state), 3000);
  updateAdaptiveState(state, {}, fast);
  updateAdaptiveState(state, { disappearedProducts: 1 }, fast);
  for (let cycle = 0; cycle < 64; cycle++) {
    assert.equal(nextScanDelayMs(fast, state), 3000);
    updateAdaptiveState(state, {}, fast);
  }
  assert.equal(nextScanDelayMs(fast, state), 5000);
  assert.equal(remainingScanDelayMs(3000, 3400), 0);
  assert.equal(remainingScanDelayMs(3000, 3400, 60000), 60000);
  for (const profile of [FAST_PROFILE_ON, CONTROL_PROFILES.drop]) {
    assert.equal(profile.section_scan_concurrency, "2");
    assert.equal(profile.reuse_section_pages, "true");
  }
  assert.equal(FAST_PROFILE_OFF.section_scan_concurrency, "1");
  assert.equal(FAST_PROFILE_OFF.reuse_section_pages, "false");
}

async function testValueArrivesDuringTelegramSend() {
  const f = fixture();
  const gate = deferred();
  try {
    const p = f.save(1);
    f.telegram.sendProduct = async () => { await gate.promise; return { messageId: 42, kind: "photo" }; };
    const sending = f.sender.sendProduct(p, scoring);
    f.storage.updateProductValue(p.id, 75);
    gate.resolve(); await sending;
    assert.equal(f.storage.productById(p.id).value_edit_pending, 1);
    // Completing an existing edit does not require another Amazon detail request.
    f.config.detailValueLookupEnabled = false;
    await f.worker.kick();
    assert.equal(f.edits[0].product.estimated_value_eur, 75);
    assert.equal(f.edits[0].handle.messageId, 42);
    assert.equal(f.worker.stats.attempts, 0);
  } finally { gate.resolve(); await f.close(); }
}

async function testShutdownPreservesQueuedEditAcrossDatabaseReopen() {
  const f = fixture();
  const gate = deferred();
  let reopened;
  try {
    const old = f.save(1), latest = f.save(2);
    f.storage.markNotified(old.id, { chatId: 123, messageId: 88, kind: "photo" });
    f.storage.updateProductValue(old.id, 90);
    f.telegram.sendProduct = async () => { await gate.promise; return { messageId: 89 }; };
    const sending = f.sender.sendProduct(latest, scoring);
    const batch = f.worker.kick([]);
    const paused = f.worker.pause();
    const closing = f.sender.close();
    gate.resolve();
    await Promise.all([sending, batch, paused, closing]);
    await f.worker.close();
    f.storage.close();
    reopened = new ProductStorage(f.database, logger);
    reopened.init();
    const pending = reopened.pendingValueEdits();
    assert.equal(pending.length, 1, "Cancelling an edit must preserve it across restart");
    assert.equal(pending[0].telegram_message_id, 88);
    assert.equal(reopened.productById(latest.id).notified, 1);
    const worker = new ValueWorker({ storage: reopened, telegram: f.telegram,
      getConfig: () => f.config, getScanner: () => f.scanner, logger });
    await worker.kick([]);
    await worker.close();
    assert.equal(reopened.pendingValueEdits().length, 0);
    assert.equal(f.edits.length, 1);
  } finally {
    gate.resolve();
    if (reopened) reopened.close();
    await f.close();
  }
}

async function testFailedSectionsDoNotStartValueLookups() {
  const f = fixture();
  try {
    f.save(1);
    await f.worker.kick(["another successful section"]);
    assert.equal(f.worker.stats.attempts, 0);
    await f.worker.kick([section.name]);
    assert.equal(f.worker.stats.attempts, 1);
  } finally { await f.close(); }
}

async function queueScan(f, products) {
  const notifications = [];
  f.scanner.scanSection = async () => products;
  f.sender.beginCycle(f.config.maxNotificationsPerCycle);
  const summary = await runCycle({ ...f, telegram: f.sender, notifications, logger });
  f.storage.recordScanCycle(summary, notifications);
  f.sender.kick();
  return summary;
}

async function testBlockedTelegramDoesNotBlockScans() {
  const f = fixture();
  const gate = deferred();
  const delivered = [];
  try {
    f.telegram.sendProduct = async p => {
      delivered.push(p.id);
      await gate.promise;
      return { messageId: p.id };
    };
    const first = await queueScan(f, [product(1), product(1), product(2)]);
    assert.equal(first.queued, 2);
    assert.equal(first.notified, 0);
    assert.deepEqual(delivered, [1]);
    f.storage.updateProductValue(1, 56);
    const second = await queueScan(f, [product(1), product(3)]);
    assert.equal(second.queued, 1, "Do not duplicate a pending product");
    assert.equal(f.sender.status().pending, 3);
    assert.equal(f.storage.productById(1).notified, 0);
    assert.equal(f.storage.productById(2).present_now, 0);
    gate.resolve();
    await f.sender.pending;
    assert.deepEqual(delivered, [1, 3], "Discard stale inventory before sending");
    assert.equal(f.sender.status().pending, 0);
    assert.equal(f.storage.productById(1).value_edit_pending, 1);
    assert.deepEqual(f.storage.recentScanCycles(2).map(c => c.notified), [1, 1]);
  } finally { gate.resolve(); await f.close(); }
}

async function testOutboxRetryAfterRestart() {
  const f = fixture({ maxNotificationsPerCycle: 1 });
  let reopened, replacement;
  try {
    f.telegram.sendProduct = async () => { throw Object.assign(new Error("timeout"), { retryAfterMs: 30000 }); };
    const before = Date.now();
    const first = await queueScan(f, [product(1), product(2)]);
    await f.sender.pending;
    assert.equal(first.queued, 1);
    assert.equal(f.sender.stats.failed, 1);
    assert.equal(f.storage.productById(1).notified, 0);
    assert.equal(f.storage.readyNotification.get(before + 29000), undefined);
    await f.sender.close();
    f.storage.close();
    reopened = new ProductStorage(f.database, logger);
    reopened.init();
    f.telegram.sendProduct = async p => { f.sent.push(p.id); return { messageId: 100 }; };
    replacement = new ProductSender({ storage: reopened, telegram: f.telegram, intervalMs: 0, logger });
    replacement.beginCycle(1);
    await replacement.kick();
    assert.deepEqual(f.sent, []);
    assert.equal(replacement.status().pending, 1);
    reopened.db.prepare("UPDATE telegram_outbox SET next_at=0").run();
    await replacement.kick();
    await replacement.kick();
    assert.deepEqual(f.sent, [1]);
    assert.equal(reopened.productById(1).telegram_message_id, 100);
    assert.equal(reopened.productById(2).notified, 0);
    const cycle = reopened.recentScanCycles(1)[0];
    assert.equal(cycle.notified, 1);
    assert.equal(cycle.telegram_failures, 1);
    assert.equal(cycle.outcome, "sent_notifications");
  } finally {
    if (replacement) await replacement.close();
    if (reopened) reopened.close();
    await f.close();
  }
}

async function testOutboxRateLimitAndBudget() {
  const f = fixture({ maxNotificationsPerCycle: 2 });
  try {
    let attempts = 0;
    f.telegram.sendProduct = async p => {
      if (++attempts === 1) throw Object.assign(new Error("limited"), { status: 429, retryAfterMs: 30000 });
      f.sent.push(p.id);
      return { messageId: p.id };
    };
    await queueScan(f, [product(1), product(2), product(3)]);
    await f.sender.pending;
    assert.equal(attempts, 1, "The cooldown applies to the whole product queue");
    assert.equal(f.sender.status().pending, 2);
    await f.sender.close();
    const restarted = new ProductSender({ storage: f.storage, telegram: f.telegram, intervalMs: 0, logger });
    restarted.beginCycle(1);
    await restarted.kick();
    assert.equal(attempts, 1, "Respect the server deadline even on restart");
    restarted.blockedUntil = 0;
    f.storage.db.prepare("UPDATE telegram_outbox SET next_at=0").run();
    await restarted.kick();
    assert.equal(f.sent.length, 1);
    assert.equal(restarted.status().pending, 1);
    restarted.beginCycle(1);
    await restarted.kick();
    assert.deepEqual(f.sent, [1, 2]);
    await restarted.close();
  } finally { await f.close(); }
}

async function testBackgroundValuesAndRecycle() {
  const f = fixture({ notifyAllProducts: false, minScoreToNotify: 999, minValueToNotifyEur: 30 });
  const gate = deferred(), started = deferred();
  try {
    f.worker.background = true;
    await queueScan(f, [product(1)]);
    await f.worker.kick();
    await f.sender.pending;
    assert.equal(f.sent.length, 1);
    assert.equal(f.sent[0].estimated_value_eur, 55);
    f.storage.updateProductValue(1, 70);
    f.telegram.editProductNotification = async () => { started.resolve(); await gate.promise; return true; };
    const pending = f.worker.kick();
    await started.promise;
    await f.worker.pause({ browserOnly: true });
    assert.equal(f.worker.editing, true);
    gate.resolve();
    await pending;
  } finally { gate.resolve(); await f.close(); }
}

function testBrowserMemoryGuard() {
  const config = { browserMemoryRecycleMb: 1200, browserMemoryRecycleMinGrowthMb: 256,
    browserMemoryRecycleCooldownMs: 600000 };
  const read = file => file === "/proc/self/cgroup" ? "0::/system.slice/vine-watcher.service\n"
    : "anon 838860800\nfile 1207959552\nshmem 83886080\n";
  assert.equal(serviceMemoryMb(read), 880);
  assert.equal(serviceMemoryMb(() => "0::/user.slice/session.scope\n"), null);
  assert.equal(serviceMemoryMb(() => { throw new Error("no /proc"); }), null);
  let sample = memorySample(config, null, 2450, serviceMemoryMb(read));
  assert.equal(sample.highSamples, 0);
  assert.equal(sample.effectiveThresholdMb, 1200);
  for (const [mb, expected] of [[1210, 1], [940, 0], [1250, 1], [1280, 2], [1300, 3]]) {
    sample = memorySample(config, sample, 2450, mb);
    assert.equal(sample.highSamples, expected);
  }
  const fallback = memorySample(config, sample, 2450, null);
  assert.equal(fallback.source, "rss");
  assert.equal(fallback.baselineMb, 2450);
  assert.ok(fallback.emergencyMb > fallback.baselineMb);
  assert.equal(fallback.highSamples, 0);
}

function testBrowserRecycleDeferral() {
  const config = {
    browserMemoryRecycleMb: 1200, browserMemoryRecycleMinGrowthMb: 256,
    browserMemoryRecycleCooldownMs: 600000, browserRestartIntervalMs: 3600000, adaptiveScanEnabled: true
  };
  const low = memorySample(config, null, 2200, 750);
  let high = low;
  for (const mb of [1250, 1350, 1417]) high = memorySample(config, high, 2400, mb);
  const busy = { activeCyclesRemaining: 64 };
  const idle = { activeCyclesRemaining: 0 };
  const state = {
    browserStartedAt: 1000, now: 901000, monotonicMs: 0, lastMemoryRecycleAt: 0,
    deferredSince: null, adaptiveState: busy, sample: high
  };
  const plan = overrides => recyclePlan(config, { ...state, ...overrides });
  const first = plan({});
  assert.equal(first.reason, undefined);
  assert.equal(first.deferredSince, 0);
  assert.match(first.deferredReason, /^memory recycle/);
  const waiting = { deferredSince: first.deferredSince, monotonicMs: 274000 };
  assert.equal(plan(waiting).deferredSince, 0, "New movement must not reset the deadline");
  assert.deepEqual(plan({ ...waiting, sample: low }), { deferredSince: null });
  assert.match(plan({ ...waiting, adaptiveState: idle }).reason, /^memory recycle/);
  assert.match(plan({ ...waiting, monotonicMs: 300000 }).reason, /^memory recycle/);
  assert.equal(plan({ adaptiveState: idle, lastMemoryRecycleAt: state.now - 100 }).reason, undefined);

  const due = { now: 3601000, sample: null };
  assert.match(plan(due).deferredReason, /^scheduled recycle/);
  assert.match(plan({ ...due, ...waiting, adaptiveState: idle }).reason, /^scheduled recycle/);
  assert.match(plan({ ...due, ...waiting, monotonicMs: 300000 }).reason, /^scheduled recycle/);
  assert.equal(recyclePlan({ ...config, panicMode: true }, { ...state, adaptiveState: idle }).deferredSince, 0);
  assert.equal(plan({ sample: null }).reason, undefined);

  const emergency = memorySample(config, null, 3000, 1800);
  assert.equal(emergency.emergencyMb, 1800);
  assert.equal(emergency.highSamples, 0, "An already high baseline must not suppress the emergency");
  const urgent = plan({ ...due, ...waiting, sample: emergency, lastMemoryRecycleAt: due.now - 100 });
  assert.equal(urgent.emergency, true);
  assert.equal(urgent.deferredSince, null);
  assert.match(urgent.reason, /^memory recycle emergency/);
  assert.equal(plan({ sample: memorySample(config, low, 3000, 1799) }).reason, undefined);
  assert.equal(plan({ sample: memorySample(config, low, 2450, null) }).reason, undefined);
}

async function main() {
  for (const test of [testNewProductsDoNotWaitForValues, testValueOnlyNotificationAndDuplicates,
    testLookupCannotRestoreMissingInventory, testDurableRetryAndSpacing, testSharedNotificationBudget,
    testNewNotificationsAheadOfQueuedEdits, testPauseAndDurableEdits, testCadenceAndFastProfiles,
    testValueArrivesDuringTelegramSend, testShutdownPreservesQueuedEditAcrossDatabaseReopen,
    testFailedSectionsDoNotStartValueLookups, testBlockedTelegramDoesNotBlockScans,
    testOutboxRetryAfterRestart, testOutboxRateLimitAndBudget, testBackgroundValuesAndRecycle, testBrowserMemoryGuard,
    testBrowserRecycleDeferral]) {
    let timer;
    try {
      await Promise.race([test(), new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Timeout in ${test.name}`)), 5000);
      })]);
    } finally { clearTimeout(timer); }
    console.log(`OK ${test.name}`);
  }
}
main().catch((error) => { console.error(error); process.exitCode = 1; });
