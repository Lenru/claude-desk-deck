import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import { spawn } from "node:child_process";
import { sayTarget, cleanText, relayPrompt, relay, makeSay } from "./say.mjs";

const PIPE = "\\\\.\\pipe\\LOCAL\\cc-msg-abc";
function sessionsDir(files) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "say-"));
  for (const [n, j] of Object.entries(files)) fs.writeFileSync(path.join(d, n), typeof j === "string" ? j : JSON.stringify(j));
  return d;
}
const chats = [{ id: "61c55a93", sessionId: "61c55a93-7e57" }, { id: "u1", title: "usage tile" }];

test("sayTarget: the open chat's pipe, newest window wins; 404 unknown, 410 not open", () => {
  const dir = sessionsDir({
    "1.json": { sessionId: "61c55a93-7e57", messagingSocketPath: "\\\\.\\pipe\\LOCAL\\cc-msg-old", updatedAt: 1 },
    "2.json": { sessionId: "61c55a93-7e57", messagingSocketPath: PIPE, updatedAt: 2 },
    "3.json": "not json",
  });
  assert.equal(sayTarget("61c55a93", { chats, dir }), "uds:" + PIPE);
  assert.equal(sayTarget("nope", { chats, dir }), 404);
  assert.equal(sayTarget("u1", { chats, dir }), 404);   // a usage tile is not a chat
  assert.equal(sayTarget("61c55a93", { chats, dir: sessionsDir({}) }), 410);
});

test("cleanText: one printable line, at most 255", () => {
  assert.equal(cleanText("  hi\nthere\x07 "), "hi there");
  assert.equal(cleanText("a".repeat(400)).length, 255);
  assert.equal(cleanText("a".repeat(3000), 2000).length, 2000);   // a voice note's limit
  assert.equal(cleanText(undefined), "");
});

test("makeSay: max lets a long voice note through whole; typed Say stays at 255", () => {
  const dir = sessionsDir({ "1.json": { sessionId: "61c55a93-7e57", messagingSocketPath: PIPE } });
  const sent = [];
  const send = async (addr, text) => { sent.push(text); return true; };
  makeSay({ readChats: () => chats, dir, send })("61c55a93", "a".repeat(500));
  makeSay({ readChats: () => chats, dir, send, max: 2000 })("61c55a93", "a".repeat(500));
  assert.deepEqual(sent.map(t => t.length), [255, 500]);
});

test("relayPrompt: the address and the [deck] text, as JSON so quotes survive", () => {
  const p = relayPrompt("uds:" + PIPE, 'say "yes"');
  assert.ok(p.includes(JSON.stringify("uds:" + PIPE)));
  assert.ok(p.includes(JSON.stringify('[deck] say "yes"')));
});

function fakeRun(stdout, code = 0) {
  const calls = [];
  const run = (cmd, args) => {
    const p = new EventEmitter();
    p.stdout = new EventEmitter();
    p.stdin = { end: input => { calls.push({ cmd, args, input }); setImmediate(() => { p.stdout.emit("data", stdout); p.emit("close", code); }); } };
    p.kill = () => {};
    return p;
  };
  return { run, calls };
}

test("relay: a bypass-mode Opus run limited to messaging tools, no MCP servers, no hooks; true only on SENT", async () => {
  const ok = fakeRun("SENT");
  assert.equal(await relay("uds:x", "hi", { run: ok.run }), true);
  const a = ok.calls[0].args;
  assert.deepEqual(a.slice(0, 6), ["-p", "--no-session-persistence", "--model", "opus", "--permission-mode", "bypassPermissions"]);
  assert.ok(a.includes("--strict-mcp-config"));
  // shell: true reads the quoted value back as the JSON inside it
  assert.deepEqual(JSON.parse(JSON.parse(a[a.indexOf("--settings") + 1])), { disableAllHooks: true });
  assert.deepEqual(a.slice(a.indexOf("--tools") + 1), ["SendMessage", "ListAgents", "ToolSearch"]);
  assert.equal(await relay("uds:x", "hi", { run: fakeRun("error: no such peer").run }), false);
});

test("relay: the --settings JSON comes through shell: true intact", async () => {
  // a stand-in for claude, run the way relay runs it: SENT only if --settings arrived as that JSON
  const echo = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "say-")), "echo.cjs");
  fs.writeFileSync(echo, `let input = "";
process.stdin.on("data", d => { input += d; });
process.stdin.on("end", () => {
  const a = process.argv;
  let ok = false;
  try { ok = JSON.parse(a[a.indexOf("--settings") + 1]).disableAllHooks === true; } catch {}
  process.stdout.write(ok && input.includes("SendMessage") ? "SENT" : "BAD");
});
`);
  const run = (cmd, args, opts) => spawn("node", [`"${echo}"`, ...args], opts);
  assert.equal(await relay("uds:x", "hi", { run }), true);
});

test("makeSay: 202 at once and the relay gets the cleaned text; 400 empty; codes pass through", async () => {
  const dir = sessionsDir({ "1.json": { sessionId: "61c55a93-7e57", messagingSocketPath: PIPE } });
  const sent = [];
  const say = makeSay({ readChats: () => chats, dir, send: async (addr, text) => { sent.push([addr, text]); return true; } });
  let landed;
  assert.equal(say("61c55a93", "keep going\n", ok => { landed = ok; }), 202);
  assert.deepEqual(sent, [["uds:" + PIPE, "keep going"]]);
  await new Promise(r => setImmediate(r));
  assert.equal(landed, true);
  assert.equal(say("61c55a93", "  "), 400);
  assert.equal(say("zzz", "hi"), 404);
});
