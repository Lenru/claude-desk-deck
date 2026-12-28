// Text typed on the deck, into a VS Code chat.
// Chats message each other over a pipe whose wire format is private to Claude Code, so the bridge
// asks a one-shot `claude -p` to do it with SendMessage. Two things make it land (learned 2026-11-11):
// the sender runs in bypass mode (otherwise the chat holds the message for approval), and `--tools`
// limits that bypass run's built-in tools to messaging. `--tools` alone still loads your MCP servers
// and hooks, so `--strict-mcp-config` and `disableAllHooks` turn those off. "[deck] " in front marks
// it as typed on the deck.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";

const SESSIONS = path.join(os.homedir(), ".claude", "sessions");

// The chat's messaging address ("uds:\\.\pipe\..."), or an HTTP-ish code: 404 no such chat, 410 not open.
export function sayTarget(agentId, { chats, dir = SESSIONS }) {
  const c = chats.find(c => c.id === agentId && c.sessionId);
  if (!c) return 404;
  let best = null;
  let names = [];
  try { names = fs.readdirSync(dir).filter(n => n.endsWith(".json")); } catch {}
  for (const n of names) {
    let j;
    try { j = JSON.parse(fs.readFileSync(path.join(dir, n), "utf8")); } catch { continue; }
    if (j.sessionId !== c.sessionId || !j.messagingSocketPath) continue;
    if (!best || (j.updatedAt ?? 0) > (best.updatedAt ?? 0)) best = j;   // a stale file from an older window loses
  }
  return best ? "uds:" + best.messagingSocketPath : 410;
}

// Printable text only, one line, at most max characters: 255 for typed Say (the deck's keyboard is ASCII
// anyway), more for a transcribed voice note (30 s is ~450 characters).
export function cleanText(t, max = 255) {
  return String(t ?? "").replace(/[\x00-\x1f\x7f]+/g, " ").trim().slice(0, max);
}

export function relayPrompt(addr, text) {
  return [
    "Load SendMessage with ToolSearch if you need to, then call SendMessage exactly once:",
    `to: ${JSON.stringify(addr)}`,
    `message: ${JSON.stringify("[deck] " + text)}`,
    "Use those two values exactly as given (they are JSON strings). Do nothing else, then reply SENT or the error.",
  ].join("\n");
}

// The settings JSON in quotes with \" inside: shell: true makes one command line of the args, and
// reading that back strips bare quotes, which would leave the JSON unreadable.
const NO_HOOKS = '"{\\"disableAllHooks\\":true}"';

// One relay run: resolves true when the run says SENT. On the subscription (no API key), Opus as Noah asked.
export function relay(addr, text, { run = spawn, timeoutMs = 120_000 } = {}) {
  return new Promise(resolve => {
    const p = run("claude", ["-p", "--no-session-persistence", "--model", "opus", "--permission-mode", "bypassPermissions",
      "--strict-mcp-config", "--settings", NO_HOOKS,
      "--tools", "SendMessage", "ListAgents", "ToolSearch"], { shell: true, windowsHide: true });
    let out = "";
    const timer = setTimeout(() => { try { p.kill(); } catch {} resolve(false); }, timeoutMs);
    p.stdout?.on("data", d => { out += d; });
    p.on("error", () => { clearTimeout(timer); resolve(false); });
    p.on("close", () => { clearTimeout(timer); resolve(/\bSENT\b/.test(out)); });
    p.stdin.end(relayPrompt(addr, text));
  });
}

// The bridge's Say handler: answers at once (202 on its way), the relay finishes in the background.
export function makeSay({ readChats, log = () => {}, send = relay, dir, max = 255 }) {
  return (agentId, rawText, done = () => {}) => {
    const text = cleanText(rawText, max);
    if (!text) return 400;
    const addr = sayTarget(agentId, { chats: readChats(), dir });
    if (typeof addr === "number") return addr;
    const t0 = Date.now();
    send(addr, text).then(ok => {
      log("say", agentId, ok ? "delivered" : "FAILED", `${Math.round((Date.now() - t0) / 1000)} s`);
      done(ok);
    });
    return 202;
  };
}
