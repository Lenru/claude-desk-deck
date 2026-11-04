import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { startHookServer } from "./hookserver.mjs";
import { runWifi } from "./wifi-cli.mjs";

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
  assert.deepEqual(lines, ["could not join: rejected"]); // call() rejects any non-200
  await s.close();
});
