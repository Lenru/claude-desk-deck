import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import crypto from "node:crypto";
import { startHookServer } from "./hookserver.mjs";
import { runHook, installHook, uninstallHook } from "./deck-hook.mjs";

const tmp = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), "deckhook-")), "sub", "hook.json");
const stdin = JSON.stringify({ tool_name: "Bash", tool_input: { command: "ls" } });
const allow = { hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "allow" } } };
const VS = { CLAUDE_CODE_ENTRYPOINT: "claude-vscode" };
const sleep = ms => new Promise(r => setTimeout(r, ms));

test("sdk entrypoint prints nothing and never calls the bridge", async () => {
  const file = tmp(); let calls = 0;
  const s = await startHookServer({ isReady: () => true, onPrompt: async () => (calls++, allow), file });
  assert.equal(await runHook({ stdin, env: { CLAUDE_CODE_ENTRYPOINT: "sdk-cli" }, file }), "");
  assert.equal(calls, 0);
  await s.close();
});

test("cli entrypoint prints nothing and never calls the bridge", async () => {
  const file = tmp(); let calls = 0;
  const s = await startHookServer({ isReady: () => true, onPrompt: async () => (calls++, allow), file });
  assert.equal(await runHook({ stdin, env: { CLAUDE_CODE_ENTRYPOINT: "cli" }, file }), "");
  assert.equal(await runHook({ stdin, env: {}, file }), "");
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
  assert.equal(await runHook({ stdin, env: VS, file }), "");
  assert.ok(Date.now() - t < 500);
  assert.equal(calls, 0);
  await s.close();
});

test("board answers: hook prints the decision", async () => {
  const file = tmp(); let got;
  const s = await startHookServer({ isReady: () => true, onPrompt: async b => (got = b, allow), file });
  assert.equal(await runHook({ stdin, env: VS, file }), JSON.stringify(allow));
  assert.equal(got.tool_name, "Bash");
  await s.close();
  assert.equal(fs.existsSync(file), false);
});

test("a slow tap still lands: no idle socket timeout on /prompt", async () => {
  const file = tmp();
  const s = await startHookServer({ isReady: () => true, onPrompt: () => new Promise(r => setTimeout(() => r(allow), 6500)), file });
  try { assert.equal(await runHook({ stdin, env: VS, file }), JSON.stringify(allow)); } // Node's default agent cut it at 5 s, live
  finally { await s.close(); }
});

test("null decision prints nothing", async () => {
  const file = tmp();
  const s = await startHookServer({ isReady: () => true, onPrompt: async () => null, file });
  assert.equal(await runHook({ stdin, env: VS, file }), "");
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
  const p = runHook({ stdin, env: VS, file });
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
  assert.equal(await runHook({ stdin, env: VS, file: f.file }), "");
  f.close();
});

test("impostor server without a valid proof prints nothing", async () => {
  const seen = [];
  const f = await fake((req, res) => { seen.push(JSON.stringify(req.headers)); res.end(JSON.stringify(req.url === "/ready" ? { ready: true } : { output: allow })); });
  assert.equal(await runHook({ stdin, env: VS, file: f.file }), "");
  assert.ok(seen.length > 0);
  assert.ok(seen.every(h => !h.includes('"s"') && !/:"s"/.test(h)), "secret leaked");
  f.close();
});

// install / uninstall
const other = { matcher: "Bash", hooks: [{ type: "command", command: "echo hi" }] };
const mkSettings = obj => { const p = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "deckset-")), "settings.json"); fs.writeFileSync(p, obj === undefined ? "" : typeof obj === "string" ? obj : JSON.stringify(obj, null, 2)); return p; };
const baks = p => fs.readdirSync(path.dirname(p)).filter(f => f.startsWith("settings.json.bak-"));
const read = p => JSON.parse(fs.readFileSync(p, "utf8"));
const base = () => ({ model: "x", unknownField: { a: 1 }, hooks: { Stop: [{ hooks: [{ type: "command", command: "stop.sh" }] }], PermissionRequest: [other] } });

test("install merges, is idempotent, backs up once", () => {
  const p = mkSettings(base());
  assert.equal(installHook(p, "C:/x/deck-hook.mjs", 600), "added");
  const got = read(p), want = base();
  assert.deepEqual(got.hooks.Stop, want.hooks.Stop);
  assert.deepEqual(got.hooks.PermissionRequest[0], other);
  assert.deepEqual(got.hooks.PermissionRequest[1], { matcher: "*", hooks: [{ type: "command", command: 'node "C:/x/deck-hook.mjs"', timeout: 600 }] });
  assert.equal(got.model, "x"); assert.deepEqual(got.unknownField, { a: 1 });
  assert.equal(baks(p).length, 1);
  assert.match(baks(p)[0], /\.bak-\d{8}-\d{6}/);
  const before = fs.readFileSync(p, "utf8");
  assert.equal(installHook(p, "C:/x/deck-hook.mjs", 600), "already");
  assert.equal(fs.readFileSync(p, "utf8"), before);
  assert.equal(baks(p).length, 1);
  assert.ok(before.endsWith("}\n"));
  fs.rmSync(path.dirname(p), { recursive: true, force: true });
});

test("install creates hooks / PermissionRequest when absent", () => {
  const p = mkSettings({ model: "x" });
  assert.equal(installHook(p, "C:/x/deck-hook.mjs", 5), "added");
  assert.equal(read(p).hooks.PermissionRequest.length, 1);
  fs.rmSync(path.dirname(p), { recursive: true, force: true });
});

test("uninstall removes only ours, restores original, backs up; absent is a no-op", () => {
  const p = mkSettings(base());
  installHook(p, "C:/x/deck-hook.mjs", 600);
  assert.equal(uninstallHook(p), "removed");
  assert.deepEqual(read(p), base());
  assert.ok(baks(p).length >= 1);
  const before = fs.readFileSync(p, "utf8"), n = baks(p).length;
  assert.equal(uninstallHook(p), "absent");
  assert.equal(fs.readFileSync(p, "utf8"), before);
  assert.equal(baks(p).length, n);
  fs.rmSync(path.dirname(p), { recursive: true, force: true });
});

test("uninstall drops empty group and empty PermissionRequest key; keeps sibling hook in a shared group", () => {
  const p = mkSettings({ hooks: {} });
  installHook(p, "C:/x/deck-hook.mjs", 1);
  uninstallHook(p);
  assert.equal("PermissionRequest" in read(p).hooks, false);
  const shared = { matcher: "*", hooks: [{ type: "command", command: "mine.sh" }, { type: "command", command: 'node "C:/x/deck-hook.mjs"' }] };
  const q = mkSettings({ hooks: { PermissionRequest: [shared] } });
  assert.equal(uninstallHook(q), "removed");
  assert.deepEqual(read(q).hooks.PermissionRequest, [{ matcher: "*", hooks: [{ type: "command", command: "mine.sh" }] }]);
  for (const f of [p, q]) fs.rmSync(path.dirname(f), { recursive: true, force: true });
});

test("missing or invalid settings throw and are never overwritten; same-second backups do not collide", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "deckset-"));
  assert.throws(() => installHook(path.join(dir, "nope.json"), "C:/x/deck-hook.mjs", 1), /settings/i);
  assert.equal(fs.existsSync(path.join(dir, "nope.json")), false);
  const bad = mkSettings("{not json");
  assert.throws(() => installHook(bad, "C:/x/deck-hook.mjs", 1), /valid JSON/i);
  assert.equal(fs.readFileSync(bad, "utf8"), "{not json");
  const p = mkSettings({});
  installHook(p, "C:/x/deck-hook.mjs", 1); uninstallHook(p); installHook(p, "C:/x/deck-hook.mjs", 1); uninstallHook(p);
  assert.equal(new Set(baks(p)).size, 4);
  for (const f of [bad, p]) fs.rmSync(path.dirname(f), { recursive: true, force: true });
  fs.rmSync(dir, { recursive: true, force: true });
});
