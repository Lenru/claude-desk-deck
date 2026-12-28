// A fake T4-S3: it speaks to the deck the way the real panel firmware does
// (firmware/devices/t4s3-panel/src/link.c), so the bridge is proven before
// the board arrives.
import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import protobuf from "protobufjs";
import { crc16, pack, reader, cobsEncode, cobsDecode } from "./frame.mjs";
import { session, clip, withPending, pendingRegistry, answeredElsewhere, makePairing, openInVscode } from "./deck.mjs";
import { boardStore } from "./boards.mjs";
import os from "node:os";
import fs from "node:fs";
import { parse, addLines, newTally, costOf, readChats } from "./chats.mjs";
import { ACCOUNTS } from "./usage.mjs";
import { HAT_SHAPES, HAT_COLORS } from "./looks.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const Frame = protobuf.loadSync(path.join(here, "link.proto")).lookupType("agentsdeck.link.v1.Frame");
const hex = a => [...a].map(b => b.toString(16).padStart(2, "0")).join(" ");

test("framing matches the protocol doc's worked example", () => {
  assert.equal(crc16(Buffer.from("123456789")), 0x29b1);
  const pb = Frame.encode(Frame.fromObject({ seq: 1, ping: { timeMs: 5 } })).finish();
  assert.equal(hex(pb), "08 01 62 02 08 05");
  assert.equal(hex(pack(pb)), "0c de c1 01 08 01 62 02 08 05 88 b6 00");
});

test("COBS round-trips zeros and long runs", () => {
  for (const data of [[0], [0, 0], [1, 0, 2], Array.from({ length: 600 }, (_, i) => i % 7 ? i & 0xff : 0), Array(300).fill(9)]) {
    assert.deepEqual([...cobsDecode(cobsEncode(data))], data);
  }
});

test("reader skips boot-log noise and corrupt frames", () => {
  const got = [];
  const feed = reader(pb => got.push(hex(pb)));
  const good = pack(Uint8Array.from([8, 1]));
  const bad = Uint8Array.from(good); bad[5] ^= 0xff;
  feed(Buffer.from("ESP-ROM:esp32s3-20210327\r\n\0"));
  feed(bad);
  feed(good.subarray(0, 3)); feed(good.subarray(3)); // split across reads
  assert.deepEqual(got, ["08 01"]);
});

const chat = (over = {}) => ({
  id: "abcd1234", title: "Acme · weekly posts", status: "running", statusSinceMs: 1, unseen: false,
  tool: "Edit", cwd: "C:\\x\\acme", folder: "acme", model: "claude-opus-5-5", modelLabel: "opus 5.5",
  context: { used: 84_000, window: 200_000 }, lastPrompt: "draft the week", hat: { shape: "beanie", color: "teal" },
  startedAtMs: 1, updatedAtMs: 2, ...over,
});

function fakeBoard() {
  const frames = [];
  const s = session(bytes => reader(pb => frames.push(Frame.toObject(Frame.decode(pb), { longs: Number })))(bytes), { serverName: "my-pc" });
  const say = obj => s.feed(pack(Frame.encode(Frame.fromObject(obj)).finish()));
  return { s, say, frames, kinds: () => frames.map(f => Object.keys(f).find(k => k !== "seq")) };
}

test("the T4-S3 conversation: hello, welcome, subscribe, snapshot, updates", () => {
  const b = fakeBoard();
  b.s.update([chat(), chat({ id: "ef567890", title: "WM · search", status: "waiting", hat: null })]);

  b.say({ seq: 1, getState: {} });                 // before Hello: ignored
  assert.equal(b.frames.length, 0);

  b.say({ seq: 1, hello: { protocol: 1, boardId: "246f283fa9c1", type: "t4s3-panel", firmware: "1.0.0", display: { width: 450, height: 600, color: true }, inputs: [3] } });
  assert.deepEqual(b.frames[0].welcome, { protocol: 1, serverName: "my-pc", serverVersion: "desk-deck 0.1", deviceName: "t4s3-panel-3fa9c1", scope: 2, approved: true }); // 2 = SCOPE_ACT

  b.say({ seq: 2, subscribe: { slotCount: 0, fields: 1 | 2 | 4 | 8 } });
  assert.deepEqual(b.kinds(), ["welcome", "snapshotBegin", "agentChanged", "agentChanged", "snapshotEnd"]);
  const [a0, a1] = [b.frames[2].agentChanged.agent, b.frames[3].agentChanged.agent];
  assert.equal(a0.title, "Acme · weekly posts");
  assert.equal(a0.status, 2);
  assert.deepEqual(a0.activity, { tool: "Edit" });
  assert.equal(a0.hat.color, "teal");
  assert.equal(a1.slot, 1);
  assert.equal(a1.status, 3);
  assert.equal(a1.waiting.kind, 3);                // no transcript question: plain input prompt

  b.frames.length = 0;
  b.s.update([chat({ status: "idle", tool: "", unseen: true }), chat({ id: "ef567890", title: "WM · search", status: "waiting", hat: null })]);
  assert.deepEqual(b.kinds(), ["agentChanged"]);  // only what changed
  assert.equal(b.frames[0].agentChanged.agent.unseen, true);

  b.frames.length = 0;
  b.s.update([chat()]);                            // a chat left: fresh snapshot
  assert.deepEqual(b.kinds(), ["snapshotBegin", "agentChanged", "snapshotEnd"]);

  b.frames.length = 0;
  b.say({ seq: 7, ping: { timeMs: 42 } });
  b.say({ seq: 8, focus: { agentId: "abcd1234" } });
  assert.deepEqual(b.frames[0], { seq: 7, pong: { timeMs: 42 } });
  assert.equal(b.frames[1].seq, 8);
  assert.equal(b.frames[1].result.code, 501);
});

test("text is clipped to the firmware's buffers, UTF-8 safe", () => {
  assert.equal(clip("short", 12), "short");
  const long = clip("Globex · client posts and onboarding", 12);
  assert.ok(Buffer.byteLength(long) <= 11, long);
  assert.ok(long.endsWith("…"));
  assert.ok(!long.includes("\uFFFD"));
});

const pend = (agentId, since, title = "run this command?") => ({ agentId, sessionId: agentId + "-x", since, prompt: { id: "d" + since, kind: 1, title, detail: "", context: "", options: [{ key: "1", label: "yes" }] } });
const hello = { seq: 1, hello: { protocol: 1, boardId: "246f283fa9c1", type: "t4s3-panel", firmware: "1", display: { width: 450, height: 600, color: true }, inputs: [3] } };

test("a pending prompt goes on its chat and moves it to the top", () => {
  const idle = chat({ id: "aaaa1111", status: "idle" }), busy = chat({ id: "bbbb2222" });
  const out = withPending([idle, busy], [pend("bbbb2222", 50)]);
  assert.deepEqual(out.map(c => c.id), ["bbbb2222", "aaaa1111"]);
  assert.equal(out[0].status, "waiting");
  assert.equal(out[0].statusSinceMs, 50);
  assert.equal(out[0].prompt.title, "run this command?");
  assert.equal(busy.status, "running"); // input untouched
});

test("a pending for an unknown, untitled chat still shows", () => {
  const out = withPending([], [{ ...pend("cccc3333", 5), req: { cwd: "C:\\x\\acme" } }]);
  assert.equal(out.length, 1);
  assert.equal(out[0].id, "cccc3333");
  assert.equal(out[0].title, "acme");
  assert.equal(out[0].status, "waiting");
});

test("one chat asking twice shows the oldest first", () => {
  const older = pend("aaaa1111", 10, "first"), newer = pend("aaaa1111", 20, "second");
  assert.equal(withPending([chat({ id: "aaaa1111" })], [newer, older])[0].prompt.title, "first");
  assert.equal(withPending([chat({ id: "aaaa1111" })], [newer])[0].prompt.title, "second");
});

test("answer frame: 200 resolves, stale id 409, unknown agent 404", () => {
  const codes = { p1: 200, stale: 409, nobody: 404 }, seen = [];
  const frames = [];
  const s = session(bytes => reader(pb => frames.push(Frame.toObject(Frame.decode(pb), { longs: Number })))(bytes), {
    onAnswer: (a, p, k) => { seen.push([a, p, k]); return codes[p]; },
  });
  const say = obj => s.feed(pack(Frame.encode(Frame.fromObject(obj)).finish()));
  say(hello);
  frames.length = 0;
  for (const [seq, p] of [[11, "p1"], [12, "stale"], [13, "nobody"]]) say({ seq, answer: { agentId: "abcd1234", promptId: p, key: "1" } });
  assert.deepEqual(frames.map(f => [f.seq, f.result.code]), [[11, 200], [12, 409], [13, 404]]);
  assert.deepEqual(seen[0], ["abcd1234", "p1", "1"]);
});

test("replugged board gets the waiting prompt in its snapshot", () => {
  const b = fakeBoard();
  b.say(hello);
  b.say({ seq: 2, subscribe: { slotCount: 0, fields: 1 | 4 } });
  b.s.update(withPending([chat({ id: "aaaa1111" })], [pend("aaaa1111", 9)]));
  b.frames.length = 0;
  b.say(hello);
  b.say({ seq: 2, subscribe: { slotCount: 0, fields: 1 | 4 } });
  const agent = b.frames.find(f => f.agentChanged).agentChanged.agent;
  assert.equal(agent.waiting.id, "d9");
  assert.equal(agent.waiting.title, "run this command?");
});

const perm = (sid, tool = "Bash") => ({ session_id: sid + "-rest", tool_name: tool, tool_input: { command: "ls" }, cwd: "C:/x/acme" });
function registry() {
  let n = 0, refreshes = 0;
  const r = pendingRegistry({ nextId: () => "d" + ++n, refresh: () => refreshes++ });
  return { r, refreshes: () => refreshes };
}
const settled = pr => Promise.race([pr.then(v => ({ v })), new Promise(res => setImmediate(() => res("pending")))]);

test("registry: answering the oldest resolves only it; the newer then shows", async () => {
  const { r } = registry(), ac = new AbortController();
  const first = r.add(perm("aaaa1111"), ac.signal);
  await new Promise(x => setTimeout(x, 2));
  const second = r.add(perm("aaaa1111", "Edit"), ac.signal);
  const [p1, p2] = r.list();
  assert.equal(r.answer("aaaa1111", p1.prompt.id, "1"), 200);
  assert.deepEqual((await first).hookSpecificOutput.decision, { behavior: "allow" });
  assert.equal(await settled(second), "pending");
  assert.equal(withPending([], r.list())[0].prompt.id, p2.prompt.id);
});

test("registry: abort resolves null, refreshes, and a late tap gets 409", async () => {
  const { r, refreshes } = registry(), ac = new AbortController();
  const pr = r.add(perm("aaaa1111"), ac.signal);
  const id = r.list()[0].prompt.id, before = refreshes();
  ac.abort();
  assert.equal(await pr, null);
  assert.equal(refreshes(), before + 1);
  assert.equal(r.list().length, 0);
  assert.equal(r.answer("aaaa1111", id, "1"), 409);
});

test("registry: stale id while a newer pending is live gets 409", async () => {
  const { r } = registry(), ac = new AbortController();
  r.add(perm("aaaa1111"), ac.signal);
  const pr2 = r.add(perm("aaaa1111", "Edit"), ac.signal);
  assert.equal(r.answer("aaaa1111", "nope", "1"), 409);
  assert.equal(await settled(pr2), "pending");
  assert.equal(r.list().length, 2);
});

test("registry: a question walk answers 200 unresolved, and the old step id is then 409", async () => {
  const { r, refreshes } = registry(), ac = new AbortController();
  const q = { session_id: "qqqq1111-rest", tool_name: "AskUserQuestion", cwd: "C:/x", tool_input: { questions: [
    { question: "A?", header: "A", options: [{ label: "x" }, { label: "y" }] }, { question: "B?", header: "B", options: [{ label: "p" }, { label: "q" }] }] } };
  const pr = r.add(q, ac.signal);
  const old = r.list()[0].prompt.id, before = refreshes();
  assert.equal(r.answer("qqqq1111", old, "1"), 200);
  assert.equal(refreshes(), before + 1);
  assert.equal(await settled(pr), "pending");
  assert.notEqual(r.list()[0].prompt.id, old);
  assert.equal(r.answer("qqqq1111", old, "1"), 409);
  assert.equal(r.answer("qqqq1111", r.list()[0].prompt.id, "99"), 404); // unknown key
});

test("registry: unknown agent gets 404", () => {
  assert.equal(registry().r.answer("zzzz9999", "d1", "1"), 404);
});

const line = o => JSON.stringify({ sessionId: "11112222-aaaa", cwd: "C:\\Users\\dev\\Desktop\\my-dashboard", timestamp: "2026-10-24T10:00:00Z", entrypoint: "claude-vscode", ...o });
const u = text => line({ type: "user", message: { role: "user", content: text } });
const toolUse = (name, id = "t1") => line({ type: "assistant", message: { model: "claude-opus-5-5", stop_reason: "tool_use", usage: { input_tokens: 10, cache_read_input_tokens: 50_000, cache_creation_input_tokens: 0 }, content: [{ type: "tool_use", id, name, input: {} }] } });
const toolResult = (id = "t1") => line({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: "ok" }] } });
const done = line({ type: "assistant", message: { model: "claude-opus-5-5", stop_reason: "end_turn", content: [{ type: "text", text: "Done, Noah." }] } });
const titled = line({ type: "custom-title", customTitle: "OS · agents deck build" });
const NOW = Date.parse("2026-10-24T10:01:00Z");

test("context runs to Claude Code's compact point (autoCompactWindow) when it is set", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "deckctx-"));
  fs.mkdirSync(path.join(dir, "projects", "p"), { recursive: true });
  fs.writeFileSync(path.join(dir, "projects", "p", "s.jsonl"), [titled, u("go"), toolUse("Read")].join("\n"));
  const at = Date.now();
  const settings = path.join(dir, "settings.json");
  fs.writeFileSync(settings, JSON.stringify({ autoCompactWindow: 700_000 }));
  assert.deepEqual(readChats(at, path.join(dir, "projects"), settings)[0].context, { used: 50_010, window: 700_000 });
  fs.writeFileSync(settings, JSON.stringify({ model: "opus" })); // not set: the model's window, as before
  assert.deepEqual(readChats(at, path.join(dir, "projects"), settings)[0].context, { used: 50_010, window: 200_000 });
  assert.deepEqual(readChats(at, path.join(dir, "projects"), path.join(dir, "missing.json"))[0].context.window, 200_000);
});

test("chat state is read from how the transcript ends", () => {
  const working = parse([titled, u("build the bridge"), toolUse("Read")].join("\n"), NOW, NOW);
  assert.equal(working.status, "running");
  assert.equal(working.tool, "Read");
  assert.equal(working.title, "OS · agents deck build");
  assert.deepEqual(working.hat, { shape: "wizard", color: "purple" });
  assert.equal(working.context.used, 50_010);
  assert.equal(working.modelLabel, "opus 5.5");
  assert.equal(working.lastPrompt, "build the bridge");

  const finished = parse([titled, u("go"), toolUse("Bash"), toolResult(), done].join("\n"), NOW, NOW);
  assert.equal(finished.status, "idle");
  assert.equal(finished.unseen, true);

  const asking = parse([titled, u("go"), toolUse("AskUserQuestion", "q1")].join("\n"), NOW, NOW);
  assert.equal(asking.status, "waiting");

  const answered = parse([titled, u("go"), toolUse("AskUserQuestion", "q1"), toolResult("q1"), toolUse("PowerShell", "t2")].join("\n"), NOW, NOW);
  assert.equal(answered.status, "running");
  assert.equal(answered.tool, "Bash");

  const abandoned = parse([titled, u("go"), toolUse("Read")].join("\n"), NOW - 20 * 60_000, NOW);
  assert.equal(abandoned.status, "idle");

  assert.equal(parse(line({ type: "user", entrypoint: "sdk-cli", message: { content: "x" } }), NOW, NOW), null);
  assert.equal(parse([u("grade this"), toolUse("Read")].join("\n"), NOW, NOW), null); // untitled = a scripted run
});

test("card numbers: each message counted once, real prompts are turns, cost from list prices", () => {
  const msg = (id, extra = {}) => line({ type: "assistant", message: { id, model: "claude-opus-5-5",
    usage: { input_tokens: 100, output_tokens: 1000, cache_read_input_tokens: 10_000, cache_creation_input_tokens: 0 }, content: [], ...extra } });
  const t = addLines(newTally(), [titled, line({ type: "x", gitBranch: "main" }), u("go"), msg("m1"), msg("m1"), toolResult(), msg("m2"), u("<command-name>/clear"), u("again")].join("\n"));
  assert.deepEqual(t.tokens, { input: 200, output: 2000, cacheRead: 20_000, cacheWrite: 0 });
  assert.equal(t.turns, 2);
  assert.equal(t.title, "OS · agents deck build");
  assert.equal(t.branch, "main");
  // Opus 5.5: $4 in, $20 out, $0.20 cache read per million
  assert.ok(Math.abs(t.costUsd - (200 * 4 + 2000 * 20 + 20_000 * 0.2) / 1e6) < 1e-12);
  assert.equal(costOf("<synthetic>", { output_tokens: 5 }), 0);
});

test("a title older than the tail still counts; questions and tool targets reach the card", () => {
  assert.equal(parse([u("go"), toolUse("Read")].join("\n"), NOW, NOW, { title: "WM · site" }).title, "WM · site");
  const ask = line({ type: "assistant", message: { model: "claude-opus-5-5", content: [{ type: "tool_use", id: "q1", name: "AskUserQuestion",
    input: { questions: [{ header: "Orange test", question: "Is it orange?", options: [{ label: "Yes" }, { label: "No" }] }] } }] } });
  const q = parse([titled, u("go"), ask].join("\n"), NOW, NOW).question;
  assert.deepEqual(q, { title: "Orange test", detail: "Is it orange?", options: ["Yes", "No"] });
  const edit = line({ type: "assistant", message: { model: "claude-opus-5-5", content: [{ type: "tool_use", id: "e1", name: "Edit", input: { file_path: "C:/x/chats.mjs" } }] } });
  assert.equal(parse([titled, u("go"), edit].join("\n"), NOW, NOW).detail, "chats.mjs");
});

const use = (id, command) => JSON.stringify({ message: { content: [{ type: "tool_use", id, name: "Bash", input: { command } }] } });
const res = id => JSON.stringify({ message: { content: [{ type: "tool_result", tool_use_id: id }] } });
const rq = { tool_name: "Bash", tool_input: { command: "ls" } };

test("answeredElsewhere: needs a matching tool_use and a result for every match", () => {
  assert.equal(answeredElsewhere(use("a", "ls"), rq), false);
  assert.equal(answeredElsewhere([use("a", "ls"), res("a")].join("\n"), rq), true);
  assert.equal(answeredElsewhere(res("a"), rq), false);
  assert.equal(answeredElsewhere([use("a", "ls"), res("a"), use("b", "ls")].join("\n"), rq), false);
  assert.equal(answeredElsewhere([use("a", "pwd"), res("a")].join("\n"), rq), false);
  assert.equal(answeredElsewhere(["half a li\"ne", use("a", "ls"), res("a")].join("\n"), rq), true);
});

test("answeredElsewhere: key order does not matter (the hook gets schema order, the transcript model order)", () => {
  const t = JSON.stringify({ message: { content: [{ type: "tool_use", id: "a", name: "Bash", input: { command: "ls", description: "d", timeout: 5 } }] } });
  const hook = { tool_name: "Bash", tool_input: { command: "ls", timeout: 5, description: "d" } };
  assert.equal(answeredElsewhere([t, res("a")].join("\n"), hook), true);
  assert.equal(answeredElsewhere([t, res("a")].join("\n"), { ...hook, tool_input: { ...hook.tool_input, timeout: 6 } }), false);
});

test("registry: settle resolves null, refreshes, retires the id, leaves others", async () => {
  const { r, refreshes } = registry(), ac = new AbortController();
  const a = r.add(perm("aaaa1111"), ac.signal), b = r.add(perm("bbbb2222"), ac.signal);
  const [pa, pb] = r.list(), before = refreshes();
  assert.equal(r.settle(pa), true);
  assert.equal(await a, null);
  assert.equal(refreshes(), before + 1);
  assert.equal(r.answer("aaaa1111", pa.prompt.id, "1"), 409);
  assert.equal(await settled(b), "pending");
  assert.deepEqual(r.list(), [pb]);
  assert.equal(r.settle(pa), false);
});

test("transcript-only question is view-only: INPUT with no options", () => {
  const b = fakeBoard();
  b.s.update([chat({ status: "waiting", question: { title: "Pick", detail: "d", options: ["x", "y"] } })]);
  b.say({ seq: 1, hello: hello.hello });
  b.say({ seq: 2, subscribe: { slotCount: 0, fields: 1 | 2 | 4 | 8 } });
  const w = b.frames.find(f => f.agentChanged).agentChanged.agent.waiting;
  assert.equal(w.kind, 3);
  assert.deepEqual(w.options ?? [], []);
  assert.equal(w.title, "Pick");
});

test("a transcript-only waiting chat sorts above an idle chat", () => {
  const idle = chat({ id: "aaaa1111", status: "idle" }), ask = chat({ id: "bbbb2222", status: "waiting", statusSinceMs: 5 });
  assert.deepEqual(withPending([idle, ask], []).map(c => c.id), ["bbbb2222", "aaaa1111"]);
});

test("onAnswer that throws gives result 500 and the session keeps working", () => {
  const frames = [];
  const s = session(bytes => reader(pb => frames.push(Frame.toObject(Frame.decode(pb), { longs: Number })))(bytes), { onAnswer: () => { throw new Error("boom"); } });
  const say = obj => s.feed(pack(Frame.encode(Frame.fromObject(obj)).finish()));
  say(hello); frames.length = 0;
  say({ seq: 3, answer: { agentId: "abcd1234", promptId: "p", key: "1" } });
  say({ seq: 4, ping: { timeMs: 1 } });
  assert.equal(frames[0].result.code, 500);
  assert.equal(frames[1].pong.timeMs, 1);
});

test("focus opens that chat in VS Code; an unknown id gets 404", () => {
  const opened = [], chats = [{ id: "abcd1234", sessionId: "abcd1234-0000-4000-8000-000000000000" }];
  assert.equal(openInVscode("abcd1234", { chats, open: u => opened.push(u) }), 204);
  assert.equal(openInVscode("nope0000", { chats, open: u => opened.push(u) }), 404);
  assert.deepEqual(opened, ["vscode://anthropic.claude-code/open?session=abcd1234-0000-4000-8000-000000000000"]);
  const frames = [], s = session(bytes => reader(pb => frames.push(Frame.toObject(Frame.decode(pb), { longs: Number })))(bytes), { onFocus: id => id === "abcd1234" ? 204 : 404 });
  const say = obj => s.feed(pack(Frame.encode(Frame.fromObject(obj)).finish()));
  say(hello); frames.length = 0;
  say({ seq: 5, focus: { agentId: "abcd1234" } });
  assert.equal(frames[0].result.code, 204);
});

test("brand hats: Acme teal, WM red, Globex purple (the deck rings the tile in it)", () => {
  const hat = name => parse([line({ type: "custom-title", customTitle: name }), u("go")].join("\n"), NOW, NOW).hat;
  assert.deepEqual(hat("Acme · weekly posts"), { shape: "beanie", color: "teal" });
  assert.deepEqual(hat("WM · site"), { shape: "crown", color: "red" });
  assert.deepEqual(hat("Globex · offers"), { shape: "cap", color: "purple" });
  assert.equal(hat("random chat"), null);
});

test("usage tiles wear a hat no brand wears, in shape or colour", () => {
  const hat = name => parse([line({ type: "custom-title", customTitle: name }), u("go")].join("\n"), NOW, NOW).hat;
  const brands = ["Acme", "Globex", "WM", "OS", "Personal"].map(b => hat(`${b} · x`));
  assert.ok(brands.every(Boolean));
  for (const { name, hat: h } of ACCOUNTS) {
    assert.ok(HAT_SHAPES.includes(h.shape) && Object.hasOwn(HAT_COLORS, h.color), name);
    assert.ok(!brands.some(b => b.shape === h.shape || b.color === h.color), `${name}: ${h.shape} ${h.color}`);
  }
});

test("order: usage (locked, in account order), needs you, working, hungry, asleep; newest first inside each", () => {
  const c = (id, status, updatedAtMs, over = {}) => chat({ id, status, updatedAtMs, statusSinceMs: updatedAtMs, unseen: false, ...over });
  const chats = [
    c("old-idle", "idle", 1), c("new-idle", "idle", 9), c("hungry", "idle", 5, { unseen: true }),
    c("old-run", "running", 2), c("new-run", "running", 8), c("usage-claude", "idle", 3, { pinned: true }),
    c("ask", "waiting", 4), c("usage-work", "idle", 99, { pinned: true }),
  ];
  assert.deepEqual(withPending(chats, []).map(x => x.id), ["usage-claude", "usage-work", "ask", "new-run", "old-run", "hungry", "new-idle", "old-idle"]);
});

function wifiBoard(opts = {}) {
  const frames = [];
  const s = session(bytes => reader(pb => frames.push(Frame.toObject(Frame.decode(pb), { longs: Number })))(bytes), opts);
  const say = obj => s.feed(pack(Frame.encode(Frame.fromObject(obj)).finish()));
  say(hello); frames.length = 0;
  return { s, say, frames };
}
const issued = { cert: Buffer.from("c"), ca: Buffer.from("a"), hosts: ["h.local"], port: 7443, serverFingerprint: Buffer.from("f"), deviceName: "dev", certSerial: "ab12" };
const pairingOk = { certSerialFor: () => "ab12", issue: async () => issued };
const later = () => new Promise(r => setTimeout(r, 5));

test("welcome carries certSerial from pairing, empty without it", () => {
  const withP = frames => frames.find(f => f.welcome).welcome.certSerial;
  const a = [], sa = session(bytes => reader(pb => a.push(Frame.toObject(Frame.decode(pb), { longs: Number })))(bytes), { pairing: pairingOk });
  sa.feed(pack(Frame.encode(Frame.fromObject(hello)).finish()));
  assert.equal(withP(a), "ab12");
  const b = wifiBoard(); b.say(hello);
  assert.equal(b.frames[0].welcome.certSerial ?? "", "");
});

test("certRequest on USB returns certIssued with the same seq", async () => {
  let args;
  const b = wifiBoard({ pairing: { ...pairingOk, issue: async (...a) => { args = a; return issued; } } });
  b.say({ seq: 7, certRequest: { csr: Buffer.from("csr") } });
  await later();
  assert.equal(b.frames[0].seq, 7);
  assert.equal(b.frames[0].certIssued.certSerial, "ab12");
  assert.equal(b.frames[0].certIssued.port, 7443);
  assert.deepEqual(args.slice(1, 2).map(x => x.toString()), ["csr"]);
  assert.equal(args[2], "t4s3-panel-3fa9c1");
});

test("certRequest over wifi, oversized, or failing issue: 403 / 400 / 400 and session lives", async () => {
  const w = wifiBoard({ pairing: pairingOk, transport: "wifi" });
  w.say({ seq: 1, certRequest: { csr: Buffer.from("x") } });
  assert.equal(w.frames[0].result.code, 403);
  const b = wifiBoard({ pairing: pairingOk });
  b.say({ seq: 2, certRequest: { csr: Buffer.alloc(601) } });
  assert.equal(b.frames[0].result.code, 400);
  const c = wifiBoard({ pairing: { ...pairingOk, issue: async () => { throw new Error("no"); } } });
  c.say({ seq: 3, certRequest: { csr: Buffer.from("x") } });
  await later();
  c.say({ seq: 4, ping: { timeMs: 9 } });
  assert.equal(c.frames[0].result.code, 400);
  assert.equal(c.frames[1].pong.timeMs, 9);
});

test("sendWifi: 204 then JOINING then CONNECTED resolves ok with ip; password only in the wifiConfig frame", async () => {
  const written = [];
  const frames = [];
  const s = session(bytes => { written.push(Buffer.from(bytes)); reader(pb => frames.push(Frame.toObject(Frame.decode(pb), { longs: Number })))(bytes); }, {});
  const say = obj => s.feed(pack(Frame.encode(Frame.fromObject(obj)).finish()));
  say(hello); frames.length = 0; written.length = 0;
  const p = s.sendWifi({ ssid: "home", password: "hunter2-secret" });
  const cfg = frames[0];
  assert.equal(cfg.wifiConfig.ssid, "home");
  say({ seq: cfg.seq, result: { code: 204 } });
  say({ netStatus: { wifi: 4 } });
  say({ netStatus: { wifi: 5, ssid: "home", ip: "10.0.0.5" } });
  assert.deepEqual(await p, { ok: true, state: "CONNECTED", ip: "10.0.0.5" });
  const has = b => b.includes(Buffer.from("hunter2-secret"));
  assert.deepEqual(written.map(has), [true]);
});

test("sendWifi: WRONG_PASSWORD, REFUSED, TIMEOUT, and USB-only", async () => {
  const a = wifiBoard();
  const pa = a.s.sendWifi({ ssid: "h", password: "p" });
  a.say({ seq: a.frames[0].seq, result: { code: 204 } });
  a.say({ netStatus: { wifi: 6 } });
  assert.equal((await pa).state, "WRONG_PASSWORD");
  const b = wifiBoard();
  const pb = b.s.sendWifi({ ssid: "h", password: "p" });
  b.say({ seq: b.frames[0].seq, result: { code: 501 } });
  assert.deepEqual(await pb, { ok: false, state: "REFUSED" });
  const c = wifiBoard();
  assert.deepEqual(await c.s.sendWifi({ ssid: "h", password: "p" }, 50), { ok: false, state: "TIMEOUT" });
  const w = wifiBoard({ transport: "wifi" });
  await assert.rejects(async () => w.s.sendWifi({ ssid: "h", password: "p" }));
});

test("sendTailnet: the key goes in one tailnetConfig frame; 204 saved, other codes and silence fail; USB only", async () => {
  const a = wifiBoard();
  const pa = a.s.sendTailnet("tskey-auth-abc");
  assert.equal(a.frames[0].tailnetConfig.authKey, "tskey-auth-abc");
  a.say({ seq: a.frames[0].seq, result: { code: 204 } });
  assert.deepEqual(await pa, { ok: true, code: 204 });
  const b = wifiBoard();
  const pb = b.s.sendTailnet("tskey-auth-abc");
  b.say({ seq: b.frames[0].seq, result: { code: 501 } });
  assert.deepEqual(await pb, { ok: false, code: 501 });
  assert.deepEqual(await wifiBoard().s.sendTailnet("tskey-auth-abc", 50), { ok: false, code: 0 });
  await assert.rejects(async () => wifiBoard({ transport: "wifi" }).s.sendTailnet("tskey-auth-abc"));
  const c = wifiBoard();
  c.say({ seq: 7, tailnetConfig: { authKey: "tskey-auth-x" } }); // never from a board
  assert.equal(c.frames[0].result.code, 403);
});

test("sendWifi: a second overlapping call is BUSY and the first still resolves", async () => {
  const b = wifiBoard();
  const p1 = b.s.sendWifi({ ssid: "h", password: "p" }, 500);
  assert.deepEqual(await b.s.sendWifi({ ssid: "x", password: "y" }), { ok: false, state: "BUSY" });
  assert.equal(b.frames.length, 1);
  b.say({ seq: b.frames[0].seq, result: { code: 204 } });
  b.say({ netStatus: { wifi: 5, ip: "10.0.0.9" } });
  assert.equal((await p1).state, "CONNECTED");
});

test("sendWifi: a netStatus before the Result 204 does not count", async () => {
  const b = wifiBoard();
  const p = b.s.sendWifi({ ssid: "h", password: "p" }, 500);
  b.say({ netStatus: { wifi: 5, ip: "1.1.1.1" } });
  b.say({ seq: b.frames[0].seq, result: { code: 204 } });
  b.say({ netStatus: { wifi: 4 } });
  b.say({ netStatus: { wifi: 5, ip: "10.0.0.7" } });
  assert.deepEqual(await p, { ok: true, state: "CONNECTED", ip: "10.0.0.7" });
});

test("certRequest without pairing: 503 on USB, 403 on Wi-Fi", async () => {
  const csr = Buffer.from("x");
  const u = wifiBoard({ transport: "usb" }); u.say(hello); u.say({ seq: 9, certRequest: { csr } }); await later();
  assert.equal(u.frames.find(f => f.seq === 9).result.code, 503);
  const w = wifiBoard({ transport: "wifi" }); w.say(hello); w.say({ seq: 9, certRequest: { csr } }); await later();
  assert.equal(w.frames.find(f => f.seq === 9).result.code, 403);
});

test("makePairing: certSerialFor survives a corrupt boards.json; issue tells onIssued", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "deckpair-"));
  const file = path.join(dir, "boards.json");
  const boards = boardStore(file);
  const told = [];
  const p = makePairing({ dir, pki: { hostsKey: "k", caDer: Buffer.from("a"), hosts: ["h"], fingerprint: Buffer.from("f") }, boards, signCsr: async () => ({ certDer: Buffer.from("c"), serialHex: "ab" }), onIssued: id => told.push(id) });
  const r = await p.issue("b1", Buffer.from("x"), "dev");
  assert.equal(r.certSerial, "ab");
  assert.deepEqual(told, ["b1"]);
  assert.equal(p.certSerialFor("b1"), "ab");
  fs.writeFileSync(file, "{bad");
  assert.equal(p.certSerialFor("b1"), "");
});

test("say: the board's text goes to onSay and its code comes back", () => {
  const frames = [];
  const got = [];
  const s = session(bytes => reader(pb => frames.push(Frame.toObject(Frame.decode(pb), { longs: Number })))(bytes), {
    onSay: (id, text) => { got.push([id, text]); return 202; },
  });
  const board = obj => s.feed(pack(Frame.encode(Frame.fromObject(obj)).finish()));
  board({ seq: 1, hello: { protocol: 1, boardId: "b", type: "t4s3" } });
  board({ seq: 7, say: { agentId: "61c55a93", text: "keep going" } });
  assert.deepEqual(got, [["61c55a93", "keep going"]]);
  assert.equal(frames.find(f => f.seq === 7)?.result?.code, 202);
});

test("say: a second Result, same seq, once the relay is done (the deck's delivered / didn't arrive)", async () => {
  const frames = [];
  const s = session(bytes => reader(pb => frames.push(Frame.toObject(Frame.decode(pb), { longs: Number })))(bytes), {
    onSay: (id, text, done) => { setImmediate(() => done(false)); return 202; },
  });
  const board = obj => s.feed(pack(Frame.encode(Frame.fromObject(obj)).finish()));
  board({ seq: 1, hello: { protocol: 1, boardId: "b", type: "t4s3" } });
  board({ seq: 8, say: { agentId: "a", text: "hi" } });
  await new Promise(r => setImmediate(r));
  assert.deepEqual(frames.filter(f => f.seq === 8).map(f => f.result.code), [202, 502]);
});

test("voice: parts reach onVoice with no reply; the last part gets the 202 under its seq", () => {
  const frames = [];
  const got = [];
  const s = session(bytes => reader(pb => frames.push(Frame.toObject(Frame.decode(pb), { longs: Number })))(bytes), {
    onVoice: (v, seq, reply) => { got.push([v.agentId, v.part ?? 0, v.pcm.length, seq]); if (v.last) reply(202); },
  });
  const board = obj => s.feed(pack(Frame.encode(Frame.fromObject(obj)).finish()));
  board({ seq: 1, hello: { protocol: 1, boardId: "b", type: "t4s3" } });
  const before = frames.length;
  board({ voice: { agentId: "61c55a93", clip: 3, part: 0, pcm: Buffer.alloc(2048, 1) } });
  assert.equal(frames.length, before);   // a middle part is not answered
  board({ seq: 9, voice: { agentId: "61c55a93", clip: 3, part: 1, pcm: Buffer.alloc(100, 2), last: true } });
  assert.deepEqual(got, [["61c55a93", 0, 2048, 0], ["61c55a93", 1, 100, 9]]);
  assert.deepEqual(frames.filter(f => f.seq === 9).map(f => f.result.code), [202]);
});
