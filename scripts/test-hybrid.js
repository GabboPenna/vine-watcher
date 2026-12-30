"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const { loadConfig } = require("../src/config");
const { VerifiedListings } = require("../src/hybrid");
const { inspectListing } = require("../src/listing");

const section = { name: "Test", url: "http://localhost/vine/vine-items" };
const inspect = html => inspectListing(html, section);
const product = { asin: "B000000001", vine_card_asin: "B000000001", vine_recommendation_id: "one",
  title: "Test & Example", raw_text: "Rendered text" };
const card = '<div class="vvp-item-tile"><div class="vvp-item-tile-content">' +
  '<span class="vvp-item-product-title">Test &amp; Example</span><div>25 EUR</div>' +
  '<div class="vvp-details-btn"><input data-asin="B000000001" data-recommendation-id="one"></div></div></div>';
const page = content => '<html><body>Vine<main id="vvp-items-grid">' + content + '</main></body></html>';

test("hybrid is opt-in for existing installations", () => {
  const saved = process.env.SCANNER_MODE;
  try {
    delete process.env.SCANNER_MODE;
    assert.equal(loadConfig().scannerMode, "browser");
    process.env.SCANNER_MODE = "hybrid";
    assert.equal(loadConfig().scannerMode, "hybrid");
    assert.throws(() => loadConfig({ scannerMode: "invalid" }), /SCANNER_MODE/);
  } finally {
    if (saved === undefined) delete process.env.SCANNER_MODE;
    else process.env.SCANNER_MODE = saved;
  }
});

test("reuse is scoped, immutable, bounded and requires agreement with the DOM", () => {
  const cache = new VerifiedListings();
  const listing = inspect(page(card));
  assert.equal(listing.kind, "listing");
  for (const rendered of [[], [product, product], [{ ...product, title: "dynamic" }],
    [{ ...product, vine_recommendation_id: "other" }]]) {
    cache.remember("A", listing, rendered, 0);
    assert.equal(cache.read("A", listing, 10), null);
  }
  cache.remember("A", listing, [product], 0);
  assert.equal(cache.read("B", listing, 1), null);
  cache.read("A", listing, 1)[0].raw_text = "modified";
  assert.deepEqual(cache.read("A", listing, 599999), [product]);
  assert.equal(cache.read("A", listing, 600000), null);
  for (const change of [card.replace("25 EUR", "50 EUR"), card.replace("one", "two"), card.replace("Test", "New")]) {
    cache.remember("A", listing, [product], 0);
    assert.equal(cache.read("A", inspect(page(change)), 1), null);
    assert.equal(cache.read("A", listing, 2), null);
  }
});

test("invalid markup never counts as a verified empty inventory", () => {
  for (const html of [page(""), page(card + card), page(card).slice(0, -7), page(card.replace("data-asin", "bad")),
    page(card.replace("class=", "hidden class=")), page("<div hidden>No products</div>")]) {
    assert.equal(inspect(html).kind, "render");
  }
  assert.equal(inspect(page("Robot Check")).kind, "attention");
  assert.equal(inspect(page('<input type="password">')).kind, "attention");
  assert.equal(inspect(page("Service unavailable")).kind, "error");
  const cache = new VerifiedListings();
  const empty = inspect(page("Nessun prodotto"));
  cache.remember("A", empty, [product], 0);
  assert.equal(cache.read("A", empty, 1), null);
  cache.remember("A", empty, [], 0);
  assert.deepEqual(cache.read("A", empty, 59999), []);
  assert.equal(cache.read("A", empty, 60000), null);
});
