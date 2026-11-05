import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { startHookServer } from "./hookserver.mjs";
import { PassThrough } from "node:stream";
import { runWifi, runTailscale, ttyAsk } from "./wifi-cli.mjs";

const tmp = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), "deckwifi-")), "sub", "hook.json");
const PW = "hunter2-secret";
const answers = { "Wi-Fi network name:": "Home", "Password (not shown):": PW };
const ask = async q => answers[q];

const run = async (result, file = tmp()) => {
  const seen = [];
  const s = await startHookServer({ isReady: () => true, onPrompt: async () => null, onWifi: async b => (seen.push(b), result), file });
  const lines = [];
  const code = await runWifi({ ask, file, out: l => lines.push(l) });
  await s.close();
  return { code, lines, seen };
};

test("each state prints its line; exit 0 only when joined", async () => {
  const cases = [
    [{ ok: true, state: "CONNECTED", ip: "10.0.0.7" }, "joined Home (10.0.0.7)", 0],
    [{ ok: false, state: "WRONG_PASSWORD" }, "wrong password", 1],
    [{ ok: false, state: "NO_NETWORK" }, "network not found", 1],
    [{ ok: false, state: "NO_USB" }, "the deck is not on USB: plug it into this PC and try again", 1],
    [{ ok: false, state: "TIMEOUT" }, "could not join: TIMEOUT", 1],
  ];
  for (const [result, line, exit] of cases) {
    const { code, lines, seen } = await run(result);
    assert.deepEqual(lines, [line]);
    assert.equal(code, exit);
    assert.deepEqual(seen, [{ ssid: "Home", password: PW }]);
    assert.ok(!lines.join().includes(PW));
  }
});

test("no hook.json: bridge not running", async () => {
  const lines = [];
  assert.equal(await runWifi({ ask, file: tmp(), out: l => lines.push(l) }), 1);
  assert.deepEqual(lines, ["bridge not running"]);
});

test("stale hook.json, connection refused: bridge not running", async () => {
  const file = tmp();
  const s = await startHookServer({ isReady: () => true, onPrompt: async () => null, file });
  const stale = fs.readFileSync(file, "utf8");
  await s.close();
  fs.writeFileSync(file, stale);
  const lines = [];
  assert.equal(await runWifi({ ask, file, out: l => lines.push(l) }), 1);
  assert.deepEqual(lines, ["bridge not running"]);
});

const rawPost = (port, headers) => new Promise(ok => {
  const req = http.request({ host: "127.0.0.1", port, path: "/wifi", method: "POST", headers }, res => { res.resume(); ok(res.statusCode); });
  req.end("{}");
});

test("/wifi bad auth is 403", async () => {
  const s = await startHookServer({ isReady: () => true, onPrompt: async () => null, onWifi: async () => ({}), file: tmp() });
  assert.equal(await rawPost(s.port, { "x-deck-nonce": "n", "x-deck-auth": "bad" }), 403);
  await s.close();
});

test("no onWifi: 501", async () => {
  const file = tmp();
  const s = await startHookServer({ isReady: () => true, onPrompt: async () => null, file });
  const lines = [];
  await runWifi({ ask, file, out: l => lines.push(l) });
  assert.deepEqual(lines, ["bridge rejected the request (restart the bridge: node deck.mjs)"]); // call() rejects any non-200
  await s.close();
});

const KEY = "tskey-auth-kXYZ123-secretpart";
const runTs = async ({ key = KEY, result = { ok: true, code: 204 }, server = true } = {}) => {
  const file = tmp(), seen = [], lines = [];
  const s = server && await startHookServer({ isReady: () => true, onPrompt: async () => null, onTailscale: async b => (seen.push(b), result), file });
  const code = await runTailscale({ readKey: async () => key, file, out: l => lines.push(l) });
  if (s) await s.close();
  return { code, lines, seen };
};

test("--tailscale: the key goes to the bridge once, is never printed, and each answer has its line", async () => {
  const ok = await runTs();
  assert.equal(ok.code, 0);
  assert.deepEqual(ok.seen, [{ authKey: KEY }]);
  assert.deepEqual(ok.lines, ["saved: the deck joins Tailscale the next time it is away from home"]);
  assert.ok(!ok.lines.join().includes("secretpart"));
  assert.deepEqual((await runTs({ result: { ok: false, code: 400 } })).lines, ["the deck refused the key (it must start with tskey-)"]);
  assert.deepEqual((await runTs({ result: { ok: false, code: 501 } })).lines, ["this deck's firmware has no Tailscale: flash it first"]);
  assert.deepEqual((await runTs({ result: { ok: false, state: "NO_USB" } })).lines, ["the deck is not on USB: plug it into this PC and try again"]);
  assert.deepEqual((await runTs({ result: { ok: false, code: 0 } })).lines, ["the deck did not answer: try again"]);
});

test("--tailscale: no key on the clipboard, or one that isn't a Tailscale key, never reaches the bridge", async () => {
  for (const key of ["", "hello", " tskey"]) {
    const r = await runTs({ key });
    assert.equal(r.code, 1);
    assert.deepEqual(r.seen, []);
    assert.deepEqual(r.lines, ["copy the key first (it starts with tskey-auth-), then run this again"]);
  }
  assert.deepEqual((await runTs({ server: false })).lines, ["bridge not running"]);
});

const pipe = () => { const i = new PassThrough(); i.isTTY = false; return { i, o: new PassThrough() }; };

test("piped: both lines in one chunk", async () => {
  const { i, o } = pipe(); const a = ttyAsk(i, o);
  i.write("Home\r\nsecret\n");
  assert.equal(await a("q1", {}), "Home");
  assert.equal(await a("q2", { hidden: true }), "secret");
});

test("piped: last line without newline", async () => {
  const { i, o } = pipe(); const a = ttyAsk(i, o);
  i.end("Home\nsecret");
  assert.equal(await a("q1", {}), "Home");
  assert.equal(await a("q2", {}), "secret");
});

test("piped: early end rejects", async () => {
  const { i, o } = pipe(); const a = ttyAsk(i, o);
  i.end("Home\n");
  assert.equal(await a("q1", {}), "Home");
  await assert.rejects(a("q2", {}), /input ended/);
});

const fakeTty = () => { const i = new PassThrough(); i.isTTY = true; i.raw = null; i.setRawMode = v => { i.raw = v; }; return i; };

test("tty: typed chars, backspace, Enter; hidden never echoes", async () => {
  const i = fakeTty(), o = new PassThrough(); let echoed = "";
  o.on("data", d => (echoed += d));
  const p = ttyAsk(i, o)("pw", { hidden: true });
  i.write("abx\x7fc\r");
  assert.equal(await p, "abc");
  assert.equal(i.raw, false);
  assert.ok(!/[abc]/.test(echoed.replace("pw", "")));
});

test("tty: Ctrl+C rejects and restores raw mode", async () => {
  const i = fakeTty(), o = new PassThrough();
  const p = ttyAsk(i, o)("pw", { hidden: true });
  i.write("a\x03");
  await assert.rejects(p, /aborted/);
  assert.equal(i.raw, false);
});

test("an SSID over 32 bytes or a password over 64 bytes never reaches the bridge", async () => {
  for (const [q, v, line] of [["Wi-Fi network name:", "é".repeat(17), "network name too long (max 32 bytes)"], ["Password (not shown):", "p".repeat(65), "password too long (max 64 bytes)"]]) {
    const lines = [];
    const code = await runWifi({ ask: async x => (x === q ? v : "ok"), file: tmp(), out: l => lines.push(l) });
    assert.equal(code, 1);
    assert.deepEqual(lines, [line]);
  }
});
