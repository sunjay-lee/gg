import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { runInNewContext } from "node:vm";

const html = readFileSync(new URL("../verification/first-message-context/app.html", import.meta.url), "utf8");
const script = html.match(/<script>([\s\S]*?)<\/script>/)[1];
function view() {
  const outbound = [], elements = new Map();
  let receive;
  const parent = { postMessage(message) { outbound.push(JSON.parse(JSON.stringify(message))); } };
  const document = { getElementById(id) {
    if (!elements.has(id)) elements.set(id, {
      disabled: true, textContent: "", addEventListener(_, fn) { this.click = fn; }
    });
    return elements.get(id);
  } };
  runInNewContext(script, {
    document, crypto: { randomUUID },
    window: { parent, addEventListener(_, fn) { receive = fn; } }
  });
  const reply = (data, source = parent) => receive({ source, data });
  const respond = (id, extra) => reply({ jsonrpc: "2.0", id, ...extra });
  const initialize = (hostCapabilities = { updateModelContext: {} }) => respond(1, { result: {
    protocolVersion: "2026-01-26", hostCapabilities,
    hostInfo: { name: "offline-fixture", version: "1" }
  } });
  return { outbound, elements, reply, respond, initialize,
    click: id => elements.get(id).click(),
    status: () => elements.get("status").textContent };
}

test("independent A/B views, reverse simulated turns, acknowledgements and stale replies", () => {
  const a = view(), b = view();
  for (const v of [a, b]) {
    assert.deepEqual(v.outbound, [{ jsonrpc: "2.0", id: 1, method: "ui/initialize", params: {
      protocolVersion: "2026-01-26", appInfo: { name: "offline-public-marker", version: "1.0.0" }, appCapabilities: {}
    } }]);
    v.click("a");
    assert.equal(v.outbound.length, 1);
    v.initialize();
    assert.equal(v.outbound[1].method, "ui/notifications/initialized");
    assert.equal(v.elements.get("a").disabled, false);
  }
  a.click("a"); b.click("b");
  const updates = [a, b].map(v => v.outbound[2]);
  updates.forEach((request, i) => {
    assert.equal(request.method, "ui/update-model-context");
    assert.deepEqual(Object.keys(request.params), ["content"]);
    assert.equal(request.params.content[0].type, "text");
    assert.match(request.params.content[0].text, new RegExp(`choice: ${i ? "B" : "A"}`));
    assert.ok(request.params.content[0].text.includes([a, b][i].elements.get("marker").textContent));
  });
  assert.notEqual(a.elements.get("marker").textContent, b.elements.get("marker").textContent);
  const turns = [];
  // Fixture-only host turns, deliberately reversed; no real chat/model calls.
  for (const [name, v] of [["B", b], ["A", a]]) {
    turns.push({ view: name, submitted: v.outbound[2].params });
    v.respond(2, { result: {} });
    assert.match(v.status(), /acknowledged.*not proof/);
  }
  assert.deepEqual(turns.map(t => t.view), ["B", "A"]);
  a.click("b"); a.click("a");
  a.respond(4, { error: { code: -32000, message: "denied" } });
  assert.match(a.status(), /rejected/);
  a.respond(3, { result: {} }); // older outstanding request
  a.respond(4, { result: {} }); // duplicate
  a.respond(999, { result: {} }); // unknown
  assert.match(a.status(), /rejected/);
  b.click("a");
  b.reply({ jsonrpc: "2.0", id: 3, result: {} }, {});
  assert.match(b.status(), /pending/);
  b.respond(3, { result: {}, error: { code: -1 } });
  assert.match(b.status(), /pending/);
  b.respond(3, { result: {} });
  assert.match(b.status(), /acknowledged/);
  for (const v of [a, b]) assert.ok(v.outbound.every(m =>
    ["ui/initialize", "ui/notifications/initialized", "ui/update-model-context"].includes(m.method)));
});

test("failed or incompatible handshake never enables context updates", () => {
  for (const response of [
    { error: { code: -32601, message: "unsupported" } },
    { result: { protocolVersion: "wrong", hostCapabilities: {}, hostInfo: {} } },
    { result: { protocolVersion: "2026-01-26" } }
  ]) {
    const v = view();
    v.respond(1, response);
    v.click("a");
    assert.equal(v.outbound.length, 1);
    assert.equal(v.elements.get("a").disabled, true);
    assert.match(v.status(), /failed/);
  }
});

test("global surface without advertised update capability never submits", () => {
  const v = view();
  v.initialize({});
  v.click("a"); v.click("b");
  assert.equal(v.elements.get("a").disabled, true);
  assert.deepEqual(v.outbound.map(m => m.method), ["ui/initialize", "ui/notifications/initialized"]);
  assert.match(v.status(), /does not advertise/);
});
