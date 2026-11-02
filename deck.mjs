#!/usr/bin/env node
// desk-deck: plays the agents-deck daemon's side of Deck Link for a board on
// USB, on Windows, fed by your Claude chats (chats.mjs).
//
//   node deck.mjs            find the board on USB and run
//   node deck.mjs --port COM5
//   node deck.mjs --dry      no board: print what the screen would show
//   node deck.mjs --list     list serial ports
//
// Scope is VIEW: the board shows everything, and its answer / focus /
// interrupt buttons get a polite 501 until we wire hooks.

import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import protobuf from "protobufjs";
import { pack, reader } from "./frame.mjs";
import { readChats } from "./chats.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const Frame = protobuf.loadSync(path.join(here, "link.proto")).lookupType("agentsdeck.link.v1.Frame");

const VERSION = "desk-deck 0.1";
const STATUS = { running: 2, waiting: 3, idle: 4 };
const TILE = 1, CARD = 2, PROMPT = 4;

// nanopb max_size counts the terminating NUL; clip on a UTF-8 boundary with "…" like the real deck
export function clip(s, maxSize) {
  s = s ?? "";
  const limit = maxSize - 1;
  if (Buffer.byteLength(s) <= limit) return s;
  let out = "";
  for (const ch of s) {
    if (Buffer.byteLength(out + ch) > limit - 3) break;
    out += ch;
  }
  return out + "…";
}

export function toAgent(c, slot, fields) {
  const a = { id: clip(c.id, 12), slot };
  if (fields & TILE) Object.assign(a, {
    title: clip(c.title, 64),
    tool: 1, // TOOL_CLAUDE
    status: STATUS[c.status],
    statusSinceMs: c.statusSinceMs,
    folder: clip(c.folder, 48),
    context: c.context.used ? c.context : undefined,
    unseen: c.unseen,
    hat: c.hat ? { shape: c.hat.shape, color: c.hat.color, automatic: true } : undefined,
    activity: c.tool ? { tool: clip(c.tool, 24), detail: clip(c.detail, 128) } : undefined,
  });
  if (fields & CARD) Object.assign(a, {
    aiTitle: clip(c.title, 96),
    cwd: clip(c.cwd, 128),
    model: clip(c.model, 40),
    modelLabel: clip(c.modelLabel, 24),
    lastPrompt: clip(c.lastPrompt, 160),
    branch: clip(c.branch, 48),
    tokens: c.tokens,
    turns: c.turns,
    costUsd: c.costUsd,
    startedAtMs: c.startedAtMs,
    updatedAtMs: c.updatedAtMs,
  });
  if (fields & PROMPT && c.status === "waiting") {
    // the real question and its choices; answering from the board isn't wired, so it says where to answer
    const q = c.question ?? { title: "Claude asked you something", options: [] };
    a.waiting = {
      id: clip("q" + c.statusSinceMs, 16), kind: q.options.length ? 2 : 3, // QUESTION, or INPUT when there are no choices
      title: clip(q.title, 96), detail: clip(q.detail, 512), context: "answer it in VS Code",
      options: q.options.slice(0, 6).map((label, i) => ({ key: String(i + 1), label: clip(label, 96) })),
    };
  }
  return a;
}

// One conversation with one board. write(bytes) sends to it.
export function session(write, { serverName = os.hostname() } = {}) {
  let sub = null;           // { first, count, fields } once the board subscribes
  let welcomed = false;
  let chats = [];
  let sent = new Map();     // agent id -> JSON of what the board has

  const send = obj => write(pack(Frame.encode(Frame.fromObject(obj)).finish()));
  const result = (seq, code, error = "") => send({ seq, result: { code, error: clip(error, 96) } });

  function visible() {
    const all = chats.map((c, i) => ({ c, slot: i }));
    if (!sub || !sub.count) return all;
    return all.filter(x => x.slot >= sub.first && x.slot < sub.first + sub.count);
  }

  function snapshot() {
    sent = new Map();
    send({ snapshotBegin: { server: { name: clip(serverName, 48), version: VERSION, timeMs: Date.now() }, agentCount: chats.length } });
    for (const { c, slot } of visible()) {
      const a = toAgent(c, slot, sub.fields);
      sent.set(a.id, JSON.stringify(a));
      send({ agentChanged: { agent: a } });
    }
    send({ snapshotEnd: {} });
  }

  function onFrame(pb) {
    let f;
    try { f = Frame.toObject(Frame.decode(pb), { longs: Number, defaults: false }); } catch { return; }
    const seq = f.seq ?? 0;
    if (f.hello) {
      welcomed = true; sub = null;
      const name = clip(`${f.hello.type || "board"}-${(f.hello.boardId || "").slice(-6)}`, 40);
      send({ welcome: { protocol: 1, serverName: clip(serverName, 48), serverVersion: VERSION, deviceName: name, scope: 1, approved: true } });
    } else if (!welcomed) {
      return; // Hello must come first
    } else if (f.subscribe) {
      sub = { first: f.subscribe.firstSlot ?? 0, count: f.subscribe.slotCount ?? 0, fields: f.subscribe.fields || TILE };
      snapshot();
    } else if (f.ping) {
      send({ seq, pong: { timeMs: f.ping.timeMs ?? 0 } });
    } else if (f.getState) {
      if (sub) snapshot();
      result(seq, 204);
    } else if (f.listHats) {
      send({ seq, hatList: {} });
    } else if (f.listAccounts) {
      send({ seq, accountList: {} });
    } else if (!f.pong && seq) {
      result(seq, 501, "not on Windows yet");
    }
  }

  // Call with the latest chats; sends only what changed.
  function update(next) {
    const countChanged = next.length !== chats.length;
    chats = next;
    if (!sub) return;
    if (countChanged) return snapshot(); // slots shifted: simplest correct thing is a fresh snapshot
    const seen = new Set();
    for (const { c, slot } of visible()) {
      const a = toAgent(c, slot, sub.fields);
      const json = JSON.stringify(a);
      seen.add(a.id);
      if (sent.get(a.id) !== json) { sent.set(a.id, json); send({ agentChanged: { agent: a } }); }
    }
    for (const id of [...sent.keys()]) if (!seen.has(id)) { sent.delete(id); send({ agentRemoved: { id } }); }
  }

  function ping() { if (welcomed) send({ seq: 0, ping: { timeMs: Date.now() } }); }

  return { feed: reader(onFrame), update, ping };
}

// ---------------- CLI ----------------

function printBoard(chats) {
  const mark = { running: "working", waiting: "NEEDS YOU", idle: "idle" };
  console.clear();
  console.log(`desk-deck (dry run): ${chats.filter(c => c.status === "waiting").length} waiting, ${chats.filter(c => c.status === "running").length} running\n`);
  for (const c of chats) {
    const state = c.status === "idle" && c.unseen ? "done, unread" : mark[c.status];
    const pct = c.context.used ? `${Math.round(c.context.used * 100 / c.context.window)}% ctx` : "";
    console.log(`  ${c.title.slice(0, 34).padEnd(34)} ${state.padEnd(13)} ${(c.tool || "").padEnd(12)} ${pct}`);
  }
  if (!chats.length) console.log("  no chats in the last 2 hours");
}

async function main() {
  const args = process.argv.slice(2);
  const opt = k => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : undefined; };

  if (args.includes("--dry")) {
    const tick = () => printBoard(readChats());
    tick(); setInterval(tick, 2000);
    return;
  }

  const { SerialPort } = await import("serialport");
  if (args.includes("--list")) {
    for (const p of await SerialPort.list()) console.log(p.path, p.vendorId ?? "", p.productId ?? "", p.manufacturer ?? "");
    return;
  }

  const connect = async () => {
    let portPath = opt("--port");
    if (!portPath) {
      const ports = await SerialPort.list();
      portPath = ports.find(p => (p.vendorId ?? "").toLowerCase() === "303a")?.path; // Espressif's USB id: the ESP32-S3's own USB
    }
    if (!portPath) { console.log("no board on USB yet; looking again in 3s"); return setTimeout(connect, 3000); }

    const port = new SerialPort({ path: portPath, baudRate: 115200 });
    const s = session(bytes => port.write(Buffer.from(bytes)));
    const refresh = () => { try { s.update(readChats()); } catch (e) { console.error("reading chats failed:", e.message); } };
    let timers = [];
    port.on("open", () => {
      console.log(`connected to ${portPath}`);
      refresh();
      timers = [setInterval(refresh, 1000), setInterval(s.ping, 5000)];
    });
    port.on("data", s.feed);
    // a failed open (a flasher has the port) emits error and never close
    port.on("error", e => { console.error(`${portPath}: ${e.message}`); if (!port.isOpen) setTimeout(connect, 3000); });
    port.on("close", () => { timers.forEach(clearInterval); console.log("board unplugged; looking again in 3s"); setTimeout(connect, 3000); });
  };
  connect();
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
