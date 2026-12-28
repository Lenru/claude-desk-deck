// Your Claude chats, read straight from the transcripts Claude Code writes in
// ~/.claude/projects. Nothing else has to report in: a chat's state is visible
// in how its transcript ends.
//
//   last entry is your prompt / a tool result / a tool call  -> running
//   last tool call is AskUserQuestion with no answer yet     -> waiting (needs you)
//   last entry is Claude's finished reply                    -> idle (unseen for a while)

import fs from "node:fs";
import path from "node:path";
import os from "node:os";

const PROJECTS = path.join(os.homedir(), ".claude", "projects");
const SETTINGS = path.join(os.homedir(), ".claude", "settings.json");
const ACTIVE_MS = 24 * 3600_000;  // a chat untouched for a day leaves the screen (transcripts cannot tell an open tab from a closed one)
const STALE_MS = 10 * 60_000;     // "running" with no write for 10 min was abandoned mid-turn
const UNSEEN_MS = 30 * 60_000;    // a finished reply stays "hungry" this long
const TAIL = 300_000;

// Hats by the brand at the front of the tab name ("Acme · weekly posts").
// Colours are the names the panel firmware knows; red needs my firmware patches (not published here).
const BRANDS = {
  acme: { shape: "beanie", color: "teal" },
  globex: { shape: "cap", color: "purple" },
  wm: { shape: "crown", color: "red" },
  os: { shape: "wizard", color: "purple" },
  personal: { shape: "propeller", color: "pink" },
};

// API list prices per million tokens [input, output, cache read]; cache write is 1.25x input.
// The card labels it "cost · est": on a subscription this is what the tokens would cost on the API.
// shortcut: Opus 4.1 and older were dearer than this table says; add rows if those come back
const PRICES = [
  [/fable|mythos/, 10, 50, 0.25],
  [/opus-5-5/, 4, 20, 0.2],
  [/opus/, 5, 25],
  [/sonnet-5/, 2, 10],
  [/sonnet/, 3, 15],
  [/haiku-5/, 0.1, 0.5],
  [/haiku/, 1, 5],
];
export function costOf(model, u) {
  const row = PRICES.find(([re]) => re.test(model ?? ""));
  if (!row) return 0;
  const [, inp, out, read = inp / 10] = row;
  return ((u.input_tokens ?? 0) * inp + (u.output_tokens ?? 0) * out +
    (u.cache_read_input_tokens ?? 0) * read + (u.cache_creation_input_tokens ?? 0) * inp * 1.25) / 1e6;
}

const isPrompt = (o, content) => o.type === "user" && !o.isMeta &&
  !(Array.isArray(content) && content.some(c => c?.type === "tool_result")) && /^[^<\s]/.test(textOf(content).trim());

// Whole-transcript totals, fed new lines as the file grows. One assistant message is
// written as several lines (one per content block) with the same usage: count it once.
export function addLines(t, text) {
  for (const line of text.split("\n")) {
    if (!line.startsWith("{")) continue;
    let o; try { o = JSON.parse(line); } catch { continue; }
    if (o.type === "custom-title" && o.customTitle) t.title = o.customTitle;
    if (o.type === "ai-title" && o.aiTitle) t.aiTitle = o.aiTitle;
    if (o.gitBranch) t.branch = o.gitBranch;
    if (o.isSidechain) continue;
    if (isPrompt(o, o.message?.content)) t.turns++;
    const m = o.type === "assistant" && o.message;
    if (!m?.usage || !m.id || t.ids.has(m.id)) continue;
    t.ids.add(m.id);
    const u = m.usage;
    t.tokens.input += u.input_tokens ?? 0;
    t.tokens.output += u.output_tokens ?? 0;
    t.tokens.cacheRead += u.cache_read_input_tokens ?? 0;
    t.tokens.cacheWrite += u.cache_creation_input_tokens ?? 0;
    t.costUsd += costOf(m.model, u);
  }
  return t;
}
export const newTally = () => ({ offset: 0, ids: new Set(), turns: 0, costUsd: 0, title: "", aiTitle: "", branch: "",
  tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } });

const tallies = new Map(); // file -> tally, read up to tally.offset
function tallyFile(file, size) {
  let t = tallies.get(file);
  if (!t || size < t.offset) tallies.set(file, t = newTally()); // shrank: rewritten, start over
  if (size === t.offset) return t;
  const fd = fs.openSync(file, "r");
  try {
    const buf = Buffer.alloc(size - t.offset);
    fs.readSync(fd, buf, 0, buf.length, t.offset);
    const end = buf.lastIndexOf(0x0a) + 1; // only whole lines; the rest waits for the next write
    addLines(t, buf.subarray(0, end).toString("utf8"));
    t.offset += end;
  } finally { fs.closeSync(fd); }
  return t;
}

// What a tool call is working on, for the card's "doing now".
const detailOf = i => {
  if (!i || typeof i !== "object") return "";
  const f = i.file_path ?? i.notebook_path ?? i.path;
  return String(i.description ?? (f ? path.basename(f) : "") ?? "") || String(i.pattern ?? i.query ?? i.url ?? i.skill ?? i.command ?? i.prompt ?? "");
};

const cache = new Map(); // file -> { mtimeMs, size, chat }
const coldUntil = new Map(); // file -> when to look again; stat-ing ~3k old transcripts every second cost ~400 ms

export function tail(file, size) {
  const start = Math.max(0, size - TAIL);
  const fd = fs.openSync(file, "r");
  try {
    const buf = Buffer.alloc(size - start);
    fs.readSync(fd, buf, 0, buf.length, start);
    const text = buf.toString("utf8");
    return start === 0 ? text : text.slice(text.indexOf("\n") + 1);
  } finally { fs.closeSync(fd); }
}

const textOf = c => typeof c === "string" ? c : Array.isArray(c) ? c.filter(x => x?.type === "text").map(x => x.text).join(" ") : "";

// One transcript's text -> what the panel needs. Pure, so it is testable.
// known: what the whole-file tally saw (a title can be older than the tail).
export function parse(text, mtimeMs, now = Date.now(), known = {}) {
  let sessionId, title = known.title, aiTitle = known.aiTitle, cwd, model, usage, lastPrompt, entry;
  let state = null, tool = "", detail = "", stateTs = mtimeMs, startedTs;
  const open = new Map(); // tool_use id -> its tool_use block, until its result arrives

  for (const line of text.split("\n")) {
    if (!line.startsWith("{")) continue;
    let o; try { o = JSON.parse(line); } catch { continue; }
    if (o.entrypoint) entry = o.entrypoint;
    if (o.sessionId) sessionId = o.sessionId;
    if (o.cwd) cwd = o.cwd;
    if (o.type === "custom-title" && o.customTitle) title = o.customTitle;
    if (o.type === "ai-title" && o.aiTitle) aiTitle = o.aiTitle;
    if (o.type !== "user" && o.type !== "assistant") continue;
    if (o.isSidechain) continue; // a subagent's turn, not this chat's
    const ts = Date.parse(o.timestamp) || mtimeMs;
    startedTs ??= ts;
    const content = o.message?.content;

    if (o.type === "user") {
      const results = Array.isArray(content) ? content.filter(c => c?.type === "tool_result") : [];
      results.forEach(r => open.delete(r.tool_use_id));
      if (!results.length && !o.isMeta) {
        const t = textOf(content).trim();
        if (t && !t.startsWith("<")) { lastPrompt = t.replace(/\s+/g, " "); state = "running"; tool = detail = ""; stateTs = ts; }
      } else if (results.length) { state = "running"; stateTs = ts; }
      continue;
    }

    // assistant
    model = o.message?.model ?? model;
    if (o.message?.usage) usage = o.message.usage;
    const uses = Array.isArray(content) ? content.filter(c => c?.type === "tool_use") : [];
    uses.forEach(u => open.set(u.id, u));
    if (uses.length) { tool = uses.at(-1).name; detail = detailOf(uses.at(-1).input).replace(/\s+/g, " "); state = "running"; stateTs = ts; }
    else if (o.message?.stop_reason === "end_turn") { state = "idle"; tool = detail = ""; stateTs = ts; }
  }

  if (entry && entry.startsWith("sdk")) return null; // a headless heartbeat, not a chat
  if (!title && !aiTitle) return null; // scripted claude runs (grading, drafting) never get a title; real chats do
  if (!sessionId || !state) return null;

  const ask = [...open.values()].findLast(u => u.name === "AskUserQuestion");
  const asking = !!ask;
  let status = asking ? "waiting" : state;
  if (status === "running" && now - mtimeMs > STALE_MS) status = "idle";

  const used = usage ? (usage.input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0) : 0;
  // shortcut: assumes a 200k window unless the chat has already gone past it; read the real window if Claude Code ever writes it to the transcript
  const window = used > 200_000 ? 1_000_000 : 200_000;
  const name = title || aiTitle || path.basename(cwd ?? "") || "chat";
  const brand = BRANDS[name.split(/\s*·\s*/)[0].trim().toLowerCase()];

  return {
    id: sessionId.slice(0, 8),
    sessionId,
    title: name,
    status,
    statusSinceMs: stateTs,
    unseen: status === "idle" && now - stateTs < UNSEEN_MS,
    tool: status === "running" ? tool.replace(/^PowerShell$/, "Bash") : "",
    detail: status === "running" ? detail : "",
    question: asking ? questionOf(ask.input) : null,
    cwd: cwd ?? "",
    folder: path.basename(cwd ?? ""),
    model: model ?? "",
    modelLabel: (model ?? "").replace(/^claude-/, "").replace(/-(\d+)-(\d+)$/, " $1.$2"),
    context: { used, window },
    lastPrompt: lastPrompt ?? "",
    hat: brand ?? null,
    startedAtMs: startedTs ?? mtimeMs,
    updatedAtMs: mtimeMs,
  };
}

// AskUserQuestion's first question, as the panel's prompt card shows it.
function questionOf(i) {
  const q = i?.questions?.[0];
  if (!q) return { title: "Claude asked you something", options: [] };
  const more = i.questions.length > 1 ? ` (+${i.questions.length - 1} more)` : "";
  return { title: (q.header || "question") + more, detail: q.question ?? "", options: (q.options ?? []).map(o => o.label ?? String(o)) };
}

// Claude Code compacts a chat at autoCompactWindow tokens when that is set (Noah: 700k of the 1M window),
// so the deck's context bar runs to that point: 100% is "about to compact", not the model's limit.
function compactAt(file) {
  try { const n = JSON.parse(fs.readFileSync(file, "utf8")).autoCompactWindow; return Number.isFinite(n) && n > 0 ? n : 0; } catch { return 0; }
}

export function readChats(now = Date.now(), root = PROJECTS, settings = SETTINGS) {
  const out = [];
  let dirs = [];
  try { dirs = fs.readdirSync(root); } catch { return out; }
  const at = compactAt(settings);
  for (const d of dirs) {
    let names = [];
    try { names = fs.readdirSync(path.join(root, d)); } catch { continue; }
    for (const n of names) {
      if (!n.endsWith(".jsonl")) continue;
      const file = path.join(root, d, n);
      if (now < (coldUntil.get(file) ?? 0)) continue;
      let st; try { st = fs.statSync(file); } catch { continue; }
      if (now - st.mtimeMs > ACTIVE_MS) { coldUntil.set(file, now + 60_000); continue; } // a resumed chat shows within a minute
      const hit = cache.get(file);
      let chat;
      if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) chat = hit.chat;
      else {
        try {
          const t = tallyFile(file, st.size);
          chat = parse(tail(file, st.size), st.mtimeMs, now, t);
          if (chat) Object.assign(chat, { tokens: { ...t.tokens }, turns: t.turns, costUsd: t.costUsd, branch: t.branch });
        } catch { chat = null; }
        cache.set(file, { mtimeMs: st.mtimeMs, size: st.size, chat });
      }
      if (!chat) continue;
      // time-based fields move even when the file doesn't
      if (chat.status === "running" && now - st.mtimeMs > STALE_MS) chat = { ...chat, status: "idle" };
      if (chat.status === "idle") chat = { ...chat, unseen: now - chat.statusSinceMs < UNSEEN_MS };
      if (at) chat = { ...chat, context: { ...chat.context, window: at } };
      out.push(chat);
    }
  }
  return out.sort((a, b) => a.startedAtMs - b.startedAtMs);
}
