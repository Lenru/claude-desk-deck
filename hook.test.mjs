import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import crypto from "node:crypto";
import { startHookServer } from "./hookserver.mjs";
import { runHook } from "./deck-hook.mjs";

const tmp = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), "deckhook-")), "sub", "hook.json");
const stdin = JSON.stringify({ tool_name: "Bash", tool_input: { command: "ls" } });
const allow = { hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "allow" } } };
const sleep = ms => new Promise(r => setTimeout(r, ms));

test("sdk entrypoint prints nothing and never calls the bridge", async () => {
  const file = tmp(); let calls = 0;
  const s = await startHookServer({ isReady: () => true, onPrompt: async () => (calls++, allow), file });
  assert.equal(await runHook({ stdin, env: { CLAUDE_CODE_ENTRYPOINT: "sdk-cli" }, file }), "");
  assert.equal(calls, 0);
  await s.close();
});

test("no hook.json prints nothing", async () => {
  assert.equal(await runHook({ stdin, env: {}, file: tmp() }), "");
});

test("bridge up but no board: prints nothing fast", async () => {
  const file = tmp(); let calls = 0;
  const s = await startHookServer({ isReady: () => false, onPrompt: async () => (calls++, allow), file });
  const t = Date.now();
  assert.equal(await runHook({ stdin, env: {}, file }), "");
  assert.ok(Date.now() - t < 500);
  assert.equal(calls, 0);
  await s.close();
});

test("board answers: hook prints the decision", async () => {
  const file = tmp(); let got;
  const s = await startHookServer({ isReady: () => true, onPrompt: async b => (got = b, allow), file });
  assert.equal(await runHook({ stdin, env: {}, file }), JSON.stringify(allow));
  assert.equal(got.tool_name, "Bash");
  await s.close();
  assert.equal(fs.existsSync(file), false);
});

test("null decision prints nothing", async () => {
  const file = tmp();
  const s = await startHookServer({ isReady: () => true, onPrompt: async () => null, file });
  assert.equal(await runHook({ stdin, env: {}, file }), "");
  await s.close();
});

test("wrong or missing auth is 403", async () => {
  const file = tmp();
  const s = await startHookServer({ isReady: () => true, onPrompt: async () => allow, file });
  const url = `http://127.0.0.1:${s.port}`;
  assert.equal((await fetch(url + "/ready")).status, 403);
  assert.equal((await fetch(url + "/ready", { headers: { "x-deck-nonce": "ab", "x-deck-auth": "nope" } })).status, 403);
  assert.equal((await fetch(url + "/prompt", { method: "POST", body: "{}", headers: { "x-deck-nonce": "ab", "x-deck-auth": "nope" } })).status, 403);
  await s.close();
});

test("bridge closes mid-wait: hook prints nothing", async () => {
  const file = tmp();
  const s = await startHookServer({ isReady: () => true, onPrompt: () => new Promise(() => {}), file });
  const p = runHook({ stdin, env: {}, file });
  await sleep(100);
  await s.close();
  assert.equal(await p, "");
});

test("hook gives up: onPrompt sees the abort", async () => {
  const file = tmp(); let signal;
  const s = await startHookServer({ isReady: () => true, onPrompt: (b, sig) => (signal = sig, new Promise(() => {})), file });
  const { secret } = JSON.parse(fs.readFileSync(file, "utf8"));
  const ac = new AbortController();
  const req = fetch(`http://127.0.0.1:${s.port}/prompt`, { method: "POST", body: "{}", headers: { "x-deck-nonce": "ab", "x-deck-auth": crypto.createHmac("sha256", secret).update("client:ab").digest("hex") }, signal: ac.signal }).catch(() => {});
  await sleep(100);
  assert.equal(signal.aborted, false);
  ac.abort(); await req; await sleep(100);
  assert.equal(signal.aborted, true);
  await s.close();
});

async function fake(handler) {
  const file = tmp();
  const srv = http.createServer(handler);
  await new Promise(ok => srv.listen(0, "127.0.0.1", ok));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ port: srv.address().port, secret: "s" }));
  return { file, close: () => { srv.close(); srv.closeAllConnections(); } };
}

test("200 with a malformed body prints nothing", async () => {
  const f = await fake((req, res) => { res.setHeader("x-deck-proof", crypto.createHmac("sha256", "s").update("server:" + req.headers["x-deck-nonce"]).digest("hex")); res.end("not json"); });
  assert.equal(await runHook({ stdin, env: {}, file: f.file }), "");
  f.close();
});

test("impostor server without a valid proof prints nothing", async () => {
  const seen = [];
  const f = await fake((req, res) => { seen.push(JSON.stringify(req.headers)); res.end(JSON.stringify(req.url === "/ready" ? { ready: true } : { output: allow })); });
  assert.equal(await runHook({ stdin, env: {}, file: f.file }), "");
  assert.ok(seen.length > 0);
  assert.ok(seen.every(h => !h.includes('"s"') && !/:"s"/.test(h)), "secret leaked");
  f.close();
});
