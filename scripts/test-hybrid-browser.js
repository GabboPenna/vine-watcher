"use strict";

const assert = require("node:assert/strict");
const { once } = require("node:events");
const http = require("node:http");
const test = require("node:test");
const { chromium } = require("playwright");
const { VineScanner, SessionNeedsAttentionError, SectionPageInvalidError } = require("../src/scanner");

const logger = { info() {}, warn() {}, error() {}, debug() {} };
const markup = content => '<html><body><h1>Vine</h1><main id="vvp-items-grid">' + content + '</main></body></html>';
const card = '<div class="vvp-item-tile" style="height:100px"><a href="/dp/B000000001">' +
  '<span class="vvp-item-product-title">Notebook and pen</span></a><div>25,00 EUR</div>' +
  '<div class="vvp-details-btn"><input type="hidden" data-asin="B000000001" data-recommendation-id="first"></div></div>';

async function fixture(t, reuseSectionPages) {
  let visits = 0;
  let body = markup(card);
  let status = 200;
  const server = http.createServer((req, res) => {
    if (req.url === "/sw.js") {
      res.writeHead(200, { "content-type": "application/javascript" });
      return res.end(`
        self.addEventListener("install", () => self.skipWaiting());
        self.addEventListener("activate", e => e.waitUntil(clients.claim()));
        self.addEventListener("fetch", e => e.respondWith(fetch(e.request)));
      `);
    }
    if (req.url.startsWith("/vine/")) visits++;
    res.writeHead(status, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
    res.end(body);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.close(); server.closeAllConnections(); });
  const origin = "http://127.0.0.1:" + server.address().port;
  const context = await chromium.launchPersistentContext("", { headless: true });
  t.after(() => context.close());
  await context.route("**/*", route => new URL(route.request().url()).origin === origin
    ? route.continue() : route.abort());
  const scanner = new VineScanner({ context, logger, config: {
    scannerMode: "hybrid", reuseSectionPages, sectionNavigationRetries: 1,
    pageTimeoutMs: 10000, productReadyTimeoutMs: 500
  } });
  const sections = ["A", "B", "C"].map(name => ({ name, url: origin + "/vine/vine-items?queue=" + name }));
  return {
    context, origin, scanner, sections,
    scan: () => scanner.scanSection(sections[0]),
    visits: () => visits,
    serve(html, code = 200) { body = html; status = code; }
  };
}

for (const reuse of [true, false]) {
  test("parallel sections, snapshot reuse, changed prices and reappearance; tab reuse=" + reuse, async t => {
    const f = await fixture(t, reuse);
    const scan = () => Promise.all(f.sections.map(section => f.scanner.scanSection(section)));
    const first = await scan();
    assert.deepEqual(first.map(products => products[0].section), ["A", "B", "C"]);
    assert.deepEqual(await scan(), first);
    assert.equal(f.visits(), 6);
    assert.deepEqual(f.scanner.stats, { rendered: 3, reused: 3 });
    f.serve(markup(card.replace("25,00", "35,00")));
    assert.equal((await f.scan())[0].estimated_value_eur, 35);
    f.serve(markup("No items"));
    assert.deepEqual(await f.scan(), []);
    assert.deepEqual(await f.scan(), []);
    f.serve(markup(card.replace("first", "second")));
    assert.equal((await f.scan())[0].vine_recommendation_id, "second");
    assert.deepEqual(f.scanner.stats, { rendered: 6, reused: 4 });
    assert.equal(f.visits(), 10);
  });
}

test("no replay of blocked responses or cached products on errors", async t => {
  const f = await fixture(t, true);
  await f.scan();
  for (const code of [302, 401, 403, 429, 503]) {
    f.serve(markup(card), code);
    await assert.rejects(f.scan(), code === 503 ? SectionPageInvalidError : SessionNeedsAttentionError);
  }
  f.serve(markup("Robot Check"));
  await assert.rejects(f.scan(), SessionNeedsAttentionError);
  f.serve(markup(card));
  await f.scan();
  f.scanner.hybrid.parser.read = async () => { throw new Error("test"); };
  assert.equal((await f.scan()).length, 1);
  assert.equal(f.visits(), 9);
  assert.deepEqual(f.scanner.stats, { rendered: 3, reused: 0 });
});

test("persistent profile with a service worker: restore normal navigation after a scan", async t => {
  const f = await fixture(t, true);
  const warm = await f.context.newPage();
  await warm.goto(f.origin);
  await warm.evaluate(async () => {
    await navigator.serviceWorker.register("/sw.js");
    await navigator.serviceWorker.ready;
  });
  assert.ok((await warm.goto(f.origin)).fromServiceWorker());
  assert.deepEqual(await f.scan(), await f.scan());
  assert.equal(f.scanner.stats.reused, 1);
  const page = await f.scanner.pageForSection(f.sections[0], true);
  assert.ok((await page.goto(f.origin)).fromServiceWorker());
});

test("reused browser data is rescored, stored and notified only once", async t => {
  const { loadConfig } = require("../src/config");
  const { ProductStorage } = require("../src/storage");
  const { runCycle } = require("../src/index");
  const { scanner, sections, visits } = await fixture(t, true);
  const storage = new ProductStorage(":memory:", logger);
  storage.init();
  t.after(() => storage.close());
  const sent = [];
  const telegram = { async sendProduct(p) { sent.push(p.asin); return { chatId: 1, messageId: 1, kind: "text" }; } };
  const config = loadConfig({
    scannerMode: "hybrid", sections: sections.slice(0, 1), reuseSectionPages: true,
    notifyAllProducts: false, notifyAllProductsWindow: "", sectionDelayMs: 0, pageSettleMs: 0,
    minScoreToNotify: 999, minValueToNotifyEur: 999, detailValueLookupEnabled: false
  });
  const cycle = () => runCycle({ scanner, telegram, config, storage, logger });
  assert.equal((await cycle()).notified, 0);
  config.notifyAllProducts = true;
  assert.equal((await cycle()).notified, 1);
  assert.equal((await cycle()).notified, 0);
  assert.deepEqual(sent, ["B000000001"]);
  assert.equal(storage.getStats().totals.present, 1);
  assert.equal(visits(), 3);
  assert.deepEqual(scanner.stats, { rendered: 1, reused: 2 });
});
