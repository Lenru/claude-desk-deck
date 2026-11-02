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
const ACTIVE_MS = 24 * 3600_000;  // a chat untouched for a day leaves the screen (transcripts cannot tell an open tab from a closed one)
const STALE_MS = 10 * 60_000;     // "running" with no write for 10 min was abandoned mid-turn
const UNSEEN_MS = 30 * 60_000;    // a finished reply stays "hungry" this long
const TAIL = 300_000;

// Hats by the brand at the front of the tab name ("Acme · weekly posts").
// Colours are the names the panel firmware knows.
const BRANDS = {
  acme: { shape: "beanie", color: "teal" },
  globex: { shape: "cap", color: "blue" },
  wm: { shape: "crown", color: "yellow" },
  os: { shape: "wizard", color: "purple" },
  personal: { shape: "propeller", color: "pink" },
};

const cache = new Map(); // file -> { mtimeMs, size, chat }

function tail(file, size) {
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
export function parse(text, mtimeMs, now = Date.now()) {
  let sessionId, title, aiTitle, cwd, model, usage, lastPrompt, entry;
  let state = null, tool = "", stateTs = mtimeMs, startedTs;
  const open = new Map(); // tool_use id -> name, until its result arrives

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
        if (t && !t.startsWith("<")) { lastPrompt = t.replace(/\s+/g, " "); state = "running"; tool = ""; stateTs = ts; }
      } else if (results.length) { state = "running"; stateTs = ts; }
      continue;
    }

    // assistant
    model = o.message?.model ?? model;
    if (o.message?.usage) usage = o.message.usage;
    const uses = Array.isArray(content) ? content.filter(c => c?.type === "tool_use") : [];
    uses.forEach(u => open.set(u.id, u.name));
    if (uses.length) { tool = uses.at(-1).name; state = "running"; stateTs = ts; }
    else if (o.message?.stop_reason === "end_turn") { state = "idle"; tool = ""; stateTs = ts; }
  }

  if (entry && entry.startsWith("sdk")) return null; // a headless heartbeat, not a chat
  if (!title && !aiTitle) return null; // scripted claude runs (grading, drafting) never get a title; real chats do
  if (!sessionId || !state) return null;

  const asking = [...open.values()].includes("AskUserQuestion");
  let status = asking ? "waiting" : state;
  if (status === "running" && now - mtimeMs > STALE_MS) status = "idle";

  const used = usage ? (usage.input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0) : 0;
  // shortcut: assumes a 200k window unless the chat has already gone past it; read the real window if Claude Code ever writes it to the transcript
  const window = used > 200_000 ? 1_000_000 : 200_000;
  const name = title || aiTitle || path.basename(cwd ?? "") || "chat";
  const brand = BRANDS[name.split(/\s*·\s*/)[0].trim().toLowerCase()];

  return {
    id: sessionId.slice(0, 8),
    title: name,
    status,
    statusSinceMs: stateTs,
    unseen: status === "idle" && now - stateTs < UNSEEN_MS,
    tool: status === "running" ? tool.replace(/^PowerShell$/, "Bash") : "",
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

export function readChats(now = Date.now(), root = PROJECTS) {
  const out = [];
  let dirs = [];
  try { dirs = fs.readdirSync(root); } catch { return out; }
  for (const d of dirs) {
    let names = [];
    try { names = fs.readdirSync(path.join(root, d)); } catch { continue; }
    for (const n of names) {
      if (!n.endsWith(".jsonl")) continue;
      const file = path.join(root, d, n);
      let st; try { st = fs.statSync(file); } catch { continue; }
      if (now - st.mtimeMs > ACTIVE_MS) continue;
      const hit = cache.get(file);
      let chat;
      if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) chat = hit.chat;
      else {
        try { chat = parse(tail(file, st.size), st.mtimeMs, now); } catch { chat = null; }
        cache.set(file, { mtimeMs: st.mtimeMs, size: st.size, chat });
      }
      if (!chat) continue;
      // time-based fields move even when the file doesn't
      if (chat.status === "running" && now - st.mtimeMs > STALE_MS) chat = { ...chat, status: "idle" };
      if (chat.status === "idle") chat = { ...chat, unseen: now - chat.statusSinceMs < UNSEEN_MS };
      out.push(chat);
    }
  }
  return out.sort((a, b) => a.startedAtMs - b.startedAtMs);
}
