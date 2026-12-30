"use strict";

const { Worker } = require("node:worker_threads");
const { SessionNeedsAttentionError, SectionPageInvalidError } = require("./scanner");

const maxBytes = 5 * 1024 * 1024;
const fallback = { kind: "render" };

// Parsing should not block other sections, Telegram delivery or the watchdog.
class ListingParser {
  constructor() {
    this.pending = new Map();
    this.nextId = 0;
  }

  close() {
    const worker = this.worker;
    this.worker = null;
    for (const complete of this.pending.values()) complete(fallback);
    worker?.terminate().catch(() => {});
  }

  read(message) {
    if (!this.worker) {
      const worker = new Worker(require.resolve("./listing-worker"), {
        execArgv: [], env: {}, resourceLimits: { maxOldGenerationSizeMb: 96 }
      });
      this.worker = worker;
      worker.on("message", ({ id, result }) => this.pending.get(id)?.(result));
      const failed = () => { if (this.worker === worker) this.close(); };
      worker.once("error", failed);
      worker.once("exit", failed);
      worker.unref();
    }
    return new Promise(resolve => {
      const id = ++this.nextId;
      const timer = setTimeout(() => this.close(), 2500);
      this.pending.set(id, result => {
        clearTimeout(timer);
        this.pending.delete(id);
        resolve(result);
      });
      try { this.worker.postMessage({ id, ...message }); }
      catch { this.close(); }
    });
  }
}

class VerifiedListings {
  constructor() {
    this.entries = new Map();
  }

  remember(key, listing, products, now = performance.now()) {
    this.entries.delete(key);
    if (listing.kind !== "listing" || listing.cards.length !== products.length) return;
    const same = listing.cards.every(({ asin, id, label }, index) => {
      const product = products[index];
      return product.asin === asin && product.vine_card_asin === asin &&
        product.vine_recommendation_id === id && product.title === label;
    });
    if (same) {
      const ttl = products.length ? 600000 : 60000;
      this.entries.set(key, { signature: listing.signature, expires: now + ttl, products: products.map(p => ({ ...p })) });
    }
  }

  read(key, listing, now = performance.now()) {
    const entry = this.entries.get(key);
    if (listing.kind !== "listing" || !entry || now >= entry.expires || entry.signature !== listing.signature) {
      this.entries.delete(key);
      return null;
    }
    return entry.products.map(p => ({ ...p }));
  }
}

// One main-document request. Let Chromium finish that same navigation when
// the response changed, cannot be inspected, or needs another DOM check.
class HybridScanner {
  constructor(context, stats) {
    this.stats = stats;
    this.parser = new ListingParser();
    this.cache = new VerifiedListings();
    context.once("close", () => {
      this.parser.close();
      this.cache.entries.clear();
    });
  }

  async inspect(session, event, section) {
    const headers = event.responseHeaders || [];
    const header = name => headers.find(h => h.name.toLowerCase() === name)?.value || "";
    const type = header("content-type");
    if (!/^text\/html(?:;|$)/i.test(type) || /charset\s*=\s*(?!["']?utf-8)/i.test(type) ||
        Number(header("content-length")) > maxBytes) return fallback;
    const data = await session.send("Fetch.getResponseBody", { requestId: event.requestId });
    if (Buffer.byteLength(data.body, data.base64Encoded ? "base64" : "utf8") > maxBytes) return fallback;
    return this.parser.read({ section: { name: section.name, url: section.url }, ...data });
  }

  async scan(section, page, render) {
    const key = section.name + "\n" + section.url;
    let session, frameId, pending, stop, reused, finished = false;
    let listing = fallback;
    const resume = requestId => session.send("Fetch.continueRequest", { requestId });
    const handle = async event => {
      const { requestId, responseStatusCode: status } = event;
      if (!status) return resume(requestId);
      if (status === 200) {
        try { listing = await this.inspect(session, event, section); }
        catch { listing = fallback; }
        if (finished || page.isClosed()) return;
        if (listing.kind === "attention") {
          stop = new SessionNeedsAttentionError(listing.session.message, { kind: listing.session.kind, confirmable: false });
        } else if (listing.kind === "error") {
          stop = new SectionPageInvalidError("Amazon returned an error page", { retryable: false });
        } else {
          reused = this.cache.read(key, listing);
        }
      } else if ([401, 403, 429].includes(status) || (status >= 300 && status < 400)) {
        stop = new SessionNeedsAttentionError("Amazon returned HTTP " + status + " for " + section.name,
          { kind: "http-" + status, confirmable: false });
      } else {
        stop = new SectionPageInvalidError("Amazon returned HTTP " + status, { httpStatus: status, retryable: false });
      }
      if (stop || reused) return session.send("Fetch.failRequest", { requestId, errorReason: "Aborted" });
      await resume(requestId);
    };
    const pause = event => {
      if (pending || event.frameId !== frameId || event.request.url !== section.url || event.request.method !== "GET") {
        resume(event.requestId).catch(() => {});
        return;
      }
      pending = handle(event).catch(() => {
        stop ||= new SectionPageInvalidError("Listing navigation interrupted", { retryable: false });
        return page.close().catch(() => {});
      });
    };

    try {
      try {
        session = await page.context().newCDPSession(page);
        frameId = (await session.send("Page.getFrameTree")).frameTree.frame.id;
        // A service worker may serve a document without a page response event.
        await session.send("Network.enable");
        await session.send("Network.setBypassServiceWorker", { bypass: true });
        session.on("Fetch.requestPaused", pause);
        await session.send("Fetch.enable", { patterns: [{ resourceType: "Document", requestStage: "Response" }] });
      } catch {
        await session?.detach().catch(() => {});
        session = null;
      }
      let products;
      try {
        products = await render();
      } catch (error) {
        if (stop) throw stop;
        if (!reused || page.isClosed() || !/net::ERR_ABORTED/.test(error.message)) throw error;
        await pending;
        if (stop || page.isClosed()) throw stop || error;
        this.stats.reused++;
        return reused;
      }
      if (stop) throw stop;
      this.cache.remember(key, listing, products);
      this.stats.rendered++;
      return products;
    } catch (error) {
      this.cache.entries.delete(key);
      throw error;
    } finally {
      finished = true;
      if (session) {
        session.off("Fetch.requestPaused", pause);
        await session.send("Network.setBypassServiceWorker", { bypass: false }).catch(() => {});
        await session.detach().catch(() => {});
      }
    }
  }
}

module.exports = { HybridScanner, VerifiedListings };
