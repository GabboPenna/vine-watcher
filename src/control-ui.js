"use strict";

function button(text, data, selected = false) {
  return { text: (selected ? "✓ " : "") + text, callback_data: data };
}

function compact(value, limit) {
  const clean = String(value ?? "").replace(/\s+/g, " ").trim();
  if (clean.length <= limit) return clean;
  return clean.slice(0, limit - 1).replace(/[\uD800-\uDBFF]$/, "").trimEnd() + "…";
}

function view(lines, rows) {
  const text = Array.isArray(lines) ? lines.filter(line => line != null).join("\n") : lines;
  return {
    text: text.length > 4096 ? text.slice(0, 4095).replace(/[\uD800-\uDBFF]$/, "") + "…" : text,
    options: { reply_markup: { inline_keyboard: rows.filter(row => row?.length) } }
  };
}

function ui(language) {
  const t = (it, en) => language === "it" ? it : en;
  const refresh = data => button(t("↻ Aggiorna", "↻ Refresh"), data);
  const nav = (parent = "vw:menu", current) => {
    const row = [];
    if (parent !== "vw:menu") row.push(button(t("‹ Indietro", "‹ Back"), parent));
    row.push(button("⌂ Menu", "vw:menu"));
    if (current) row.push(refresh(current));
    return row;
  };
  const pager = (page, pages, route) => {
    if (pages <= 1) return [];
    return [
      page > 0 && button(t("‹ Prima", "‹ Prev"), route(page - 1)),
      button(`${page + 1} / ${pages}`, route(page)),
      page < pages - 1 && button(t("Dopo ›", "Next ›"), route(page + 1))
    ].filter(Boolean);
  };
  return { t, nav, refresh, pager };
}

module.exports = { button, compact, view, ui };
