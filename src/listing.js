"use strict";

const { createHash } = require("node:crypto");
const { parseDocument, DomUtils } = require("htmlparser2");
const { selectAll, selectOne } = require("css-select");
const { normalizeWhitespace } = require("./utils");
const { classifySessionStatus } = require("./scanner");

const tile = '[id^="vvp-item-tile"], .vvp-item-tile, .vvp-item-tile-content';
const detail = ".vvp-details-btn input[data-asin]";
const grid = "#vvp-items-grid, .vvp-items-grid";
const blocked = /service unavailable|sorry, something went wrong|si [e\u00e8] verificato un problema/i;
const hidden = node => node.attribs.hidden !== undefined || node.attribs["aria-hidden"] === "true" ||
  /(?:^|\s)(?:aok-hidden|a-hidden|a-offscreen|a-truncate-full)(?:\s|$)/.test(node.attribs.class || "") ||
  /display\s*:\s*none|visibility\s*:\s*hidden/i.test(node.attribs.style || "");

function visibleText(node) {
  if (node.nodeType === 3) return node.data;
  if (node.nodeType !== 1 || hidden(node)) return "";
  const content = node.children.map(visibleText).join("");
  return /^(div|p|br|li|main|section|h[1-6])$/.test(node.name) ? " " + content + " " : content;
}

// Only build a change detector. Prices, labels and scoring text used by the
// watcher always come from a verified browser render, never the static parser.
function inspectListing(html, section) {
  const document = parseDocument(html);
  for (const node of selectAll("script,style,noscript,template", document)) DomUtils.removeElement(node);
  const body = selectOne("body", document);
  if (!body) return { kind: "render" };
  const has = css => Boolean(selectOne(css, body));
  const text = normalizeWhitespace(visibleText(body)).toLowerCase();
  const title = DomUtils.textContent(selectAll("title", document));
  const session = classifySessionStatus({
    url: section.url, title,
    passwordInput: has('input[type=password],#ap_password'),
    emailInput: has('input[type=email],#ap_email,input[name=email]'),
    signInForm: has('form[name=signIn],form[action*="/ap/" i]'),
    captchaInput: has('input[name*="captcha" i],#captchacharacters,form[action*="validateCaptcha" i],img[src*="captcha" i]'),
    captchaText: /captcha|robot check|inserisci i caratteri|verifica che non sei un robot/i.test(title + " " + text),
    signInText: /accedi al tuo account|identificati|sign in to your account/.test(text),
    hasVineText: text.includes("vine"), hasVineCard: has(tile)
  }, section.name);
  if (session.needsAttention) return { kind: "attention", session };
  if (blocked.test(text)) return { kind: "error" };
  if (!/<\/html\s*>\s*$/i.test(html.replace(/<!--[\s\S]*?-->/g, ""))) return { kind: "render" };

  const tiles = new Set(selectAll(tile, body));
  const inputs = selectAll(detail, body);
  if (!tiles.size && !inputs.length && text.includes("vine") &&
      !has(".vvp-item-product-title,.vvp-item-product-image,[data-recommendation-id]")) {
    const empty = text.match(/\b(?:nessun prodotto|nessun articolo|non ci sono (?:prodotti|articoli)|non abbiamo offerte|no products|no items|there are no (?:items|products)|we do not have any offers)\b/);
    if (empty) return { kind: "listing", cards: [], signature: empty[0] };
  }
  let grids = selectAll(grid, body);
  if (!grids.length) grids = selectAll("#vvp-items-grid-container, .vvp-items-grid-container", body);
  if (grids.length !== 1 || !tiles.size || !inputs.length) return { kind: "render" };

  const cards = [];
  const seen = new Set();
  for (const node of tiles) {
    const parents = [];
    for (let parent = node.parent; parent; parent = parent.parent) parents.push(parent);
    if (parents.some(parent => tiles.has(parent))) continue;
    if (!parents.includes(grids[0]) || hidden(node) || parents.some(parent => parent.nodeType === 1 && hidden(parent))) {
      return { kind: "render" };
    }
    const controls = selectAll(detail, node);
    const titles = selectAll(".vvp-item-product-title", node);
    if (controls.length !== 1 || titles.length !== 1) return { kind: "render" };
    const attrs = controls[0].attribs;
    const asin = attrs["data-asin"];
    const id = attrs["data-recommendation-id"]?.trim();
    const label = normalizeWhitespace(visibleText(titles[0]));
    if (!/^B[A-Z0-9]{9}$/.test(asin) || !id || !label || seen.has(asin)) return { kind: "render" };
    seen.add(asin);
    cards.push({ asin, id, label });
  }
  if (cards.length !== inputs.length) return { kind: "render" };
  // Include order, text, prices, links, images and recommendation attributes.
  const signature = createHash("sha256").update(DomUtils.getOuterHTML(grids[0])).digest("hex");
  return { kind: "listing", cards, signature };
}

module.exports = { inspectListing };
