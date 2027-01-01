"use strict";

const assert = require("node:assert/strict");
const { CALLBACK_COMMANDS } = require("../src/control-profiles");

module.exports = async function testControlMenu(control, products, settings, sentProducts) {
  const edits = [];
  const answers = [];
  control.telegram.editText = async (chat, id, text, options) => edits.push({ text, options });
  control.telegram.answerCallbackQuery = async id => answers.push(id);
  control.telegram.sendText = async () => assert.fail("Navigation should edit the existing message");
  const keys = r => r.options.reply_markup.inline_keyboard.flat().map(b => b.callback_data);
  async function tap(data, sender = 1, id = 44, chat = 123) {
    const before = answers.length;
    const count = edits.length;
    await control.handleUpdate({ callback_query: {
      id: String(before), data, from: { id: sender }, message: { message_id: id, chat: { id: chat } }
    } });
    assert.equal(answers.length, before + 1);
    assert.equal(edits.length, count + Number(chat === 123));
    return edits.at(-1);
  }

  const original = products[0];
  const sent = sentProducts.length;
  original.last_decision = "notification_limit";
  original.last_triggers_json = '["score 25 >= 20"]';
  for (let i = 1; i < 13; i++) products.push({ ...original, title: "test " + i, id: original.id + i });
  for (const language of ["it", "en"]) {
    await control.executeCommand("/lang " + language);
    const before = { ...settings };
    const seen = new Set();
    const queue = ["vw:menu"];
    while (queue.length) {
      const key = queue.shift();
      if (seen.has(key) || key.startsWith("vw:apply:")) continue;
      seen.add(key);
      const screen = await tap(key);
      assert.ok(screen.text.length && screen.text.length <= 4096);
      assert.doesNotMatch(screen.text, /undefined|NaN|expired|scaduto|Could not open|Impossibile aprire/, key);
      for (const row of screen.options.reply_markup.inline_keyboard) {
        assert.ok(row.length && row.length <= 3);
        for (const b of row) {
          assert.ok(b.text && Buffer.byteLength(b.callback_data) <= 64);
          queue.push(b.callback_data);
        }
      }
    }
    for (const key of Object.keys(CALLBACK_COMMANDS)) {
      const preview = await tap(key);
      assert.ok(preview.text.includes(CALLBACK_COMMANDS[key]));
      assert.ok(keys(preview).some(k => k.startsWith("vw:apply:")));
    }
    for (const key of ["vw:filters", "vw:guide:settings", "vw:dashboard", "vw:adaptive:default",
      "vw:profile:conservative", "vw:list:present:2", "vw:item:all:0:101"]) assert.ok(seen.has(key), key);
    assert.deepEqual(settings, before);
  }
  const itemKey = keys(await tap("vw:latest"))[0];
  products.reverse();
  const item = await tap(itemKey);
  assert.match(item.text, /Bosch trapano/);
  assert.match(item.text, /scan limit/);
  assert.match(item.text, /score 25 >= 20/);
  assert.ok(keys(item).includes("vw:list:all:0"));
  assert.match((await tap("vw:item:all:0:9999")).text, /archive/);
  const old = control.getStatus;
  control.getStatus = () => ({ lastCycle: { success: false, failureKind: "network", elapsedSeconds: 1 } });
  assert.match((await tap("vw:menu")).text, /Scan failed/);
  control.getStatus = () => ({});
  assert.match((await tap("vw:menu")).text, /Waiting/);
  control.getStatus = old;

  const start = async () => keys(await tap("vw:fast:off"))[1];
  const invalid = await start();
  await tap(invalid, 1, 44, 999);
  await tap(invalid, 2);
  await tap(await start(), 1, 45);
  const stale = await start();
  control.pendingEdit.until = 0;
  await tap(stale);
  const cancelled = await start();
  await tap("vw:presets");
  await tap(cancelled);
  for (const key of ["vw:apply:fast:off", "vw:score:-1", "vw:profile:constructor", "toString", "/replay"]) {
    assert.match((await tap(key)).text, /expired/);
  }
  assert.equal(settings.panic_mode, "true");
  const valid = await start();
  assert.match((await tap(valid)).text, /Changes saved/);
  assert.equal(settings.panic_mode, "false");
  assert.match((await tap(valid)).text, /expired/);
  await control.executeCommand("/notify_all_window 09:00-20:00");
  await tap(keys(await tap("vw:notify_all:filtered"))[1]);
  assert.equal(settings.notify_all_products_window, "");
  assert.equal(settings.notify_all_products, "false");
  await tap(keys(await tap("vw:lang:it"))[1]);
  assert.equal(settings.control_language, "it");
  assert.equal(sentProducts.length, sent);
};
