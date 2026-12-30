"use strict";

const { parentPort } = require("node:worker_threads");
const { inspectListing } = require("./listing");

parentPort.on("message", ({ id, section, body, base64Encoded }) => {
  try {
    const html = base64Encoded ? new TextDecoder("utf-8", { fatal: true }).decode(Buffer.from(body, "base64")) : body;
    parentPort.postMessage({ id, result: inspectListing(html, section) });
  } catch {
    parentPort.postMessage({ id, result: { kind: "render" } });
  }
});
