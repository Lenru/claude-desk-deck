#!/usr/bin/env node
// desk-deck: plays the agents-deck daemon's side of Deck Link for a board on
// USB, on Windows, fed by your Claude chats (chats.mjs).
//
//   node deck.mjs            find the board on USB and run
//   node deck.mjs --port COM5
//   node deck.mjs --dry      no board: print what the screen would show
//   node deck.mjs --list     list serial ports
//   node deck.mjs --wifi     give the deck its Wi-Fi (bridge running, deck on USB)
//   node deck.mjs --forget-board  unpair every board
//
// Scope is ACT: the board shows everything and can answer permission,
// question and plan prompts (hookserver.mjs + prompts.mjs). Focus opens the
// chat in VS Code; interrupt still gets a polite 501.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync, spawn } from "node:child_process";
import net from "node:net";
import protobuf from "protobufjs";
import { pack, reader } from "./frame.mjs";
import { readChats, tail } from "./chats.mjs";
import { startLooks, applyLooks, wire } from "./looks.mjs";
import { newPending, answerPending } from "./prompts.mjs";
import { startHookServer } from "./hookserver.mjs";
import { startUsage } from "./usage.mjs";
import { boardStore } from "./boards.mjs";
import { runTailscale, runWifi, ttyAsk } from "./wifi-cli.mjs";
import { makeSay } from "./say.mjs";
import { makeVoice } from "./voice.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const Frame = protobuf.loadSync(path.join(here, "link.proto")).lookupType("agentsdeck.link.v1.Frame");

const VERSION = "desk-deck 0.1";
const STATUS = { running: 2, waiting: 3, idle: 4, error: 5 };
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
    hat: c.hat ? { shape: c.hat.shape, color: c.hat.color, automatic: true, rgb: wire(c.hat.rgb ?? null) } : undefined,
    bodyRgb: wire(c.body ?? null),
    activity: c.tool || c.detail ? { tool: clip(c.tool, 24), detail: clip(c.detail, 128) } : undefined, // an idle detail: a usage tile's numbers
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
    // a hook-held prompt the board can answer, else the transcript's question (view only: INPUT, no options, since a tap would 404)
    const q = c.question ?? { title: "Claude asked you something" };
    if (c.prompt) a.waiting = c.prompt;
    else a.waiting = {
      id: clip("q" + c.statusSinceMs, 16), kind: 3,
      title: clip(q.title, 96), detail: clip(q.detail, 512), context: "answer it in VS Code", options: [],
    };
  }
  return a;
}

const log = (...a) => { if (!process.env.NODE_TEST_CONTEXT) console.log(new Date().toISOString(), ...a); };

// Hook-held prompts, one structure: each entry is { pending, resolve }. Ids of prompts that
// are gone (answered, aborted, or replaced by the next question step) are remembered so a
// late tap from the board gets 409, not 404.
export function pendingRegistry({ nextId, refresh }) {
  const live = new Set();
  const retired = new Set();
  const retire = id => { retired.add(id); if (retired.size > 200) retired.delete(retired.values().next().value); };

  function add(body, signal) {
    return new Promise(resolve => {
      const p = newPending(body, nextId);
      const entry = { p, resolve };
      live.add(entry);
      log("prompt", p.prompt.id, p.agentId, body?.tool_name);
      signal.addEventListener("abort", () => {
        if (!live.delete(entry)) return;
        log("hook gone", p.prompt.id);
        retire(p.prompt.id); resolve(null); refresh(); // null = no decision; never an allow
      }, { once: true });
      refresh();
    });
  }

  function answer(agentId, promptId, key) {
    const mine = [...live].filter(e => e.p.agentId === agentId);
    const e = mine.find(x => x.p.prompt.id === promptId);
    if (!e) return mine.length || retired.has(promptId) ? 409 : 404;
    const r = answerPending(e.p, key, nextId);
    if (r.error) return r.error;
    retire(promptId);
    if (r.done) { live.delete(e); e.resolve(r.output); }
    refresh();
    return 200;
  }

  // answered in VS Code: drop it with no decision; a late board tap gets 409
  function settle(p) {
    const e = [...live].find(x => x.p === p);
    if (!e) return false;
    log("answered in VS Code", p.prompt.id);
    live.delete(e); retire(p.prompt.id); e.resolve(null); refresh();
    return true;
  }

  return { add, answer, settle, list: () => [...live].map(e => e.p) };
}

// A click in VS Code never ends the hook, so the transcript is the tell: the
// tool_use line precedes the hook, and a tool_result for it lands once answered.
// Inputs compare with sorted keys: the hook gets them in the tool's schema order
// (command, timeout, description), the transcript in the model's order.
const canon = v => JSON.stringify(v, (k, x) => x && typeof x === "object" && !Array.isArray(x) ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => (a < b ? -1 : a > b))) : x);
export function answeredElsewhere(text, req) {
  const want = canon(req.tool_input), ids = [], done = new Set();
  for (const line of text.split("\n")) {
    let o; try { o = JSON.parse(line); } catch { continue; }
    if (!Array.isArray(o?.message?.content)) continue;
    for (const b of o.message.content) {
      if (b?.type === "tool_use" && b.name === req.tool_name && canon(b.input) === want) ids.push(b.id);
      else if (b?.type === "tool_result") done.add(b.tool_use_id);
    }
  }
  return ids.length > 0 && ids.every(id => done.has(id));
}

// Overlay hook-held prompts on the chats: each chat's oldest pending makes it
// "waiting" with that prompt. Order (the board keeps the first 16): pinned (usage, in
// account order, never moving), waiting oldest wait first, then working, unread, asleep,
// each newest first.
export function withPending(chats, pendings) {
  const oldest = new Map();
  for (const p of [...pendings].sort((a, b) => a.since - b.since)) if (!oldest.has(p.agentId)) oldest.set(p.agentId, p);
  const out = chats.map(c => {
    const p = oldest.get(c.id);
    return p ? { ...c, status: "waiting", prompt: p.prompt, statusSinceMs: p.since } : c;
  });
  for (const [id, p] of oldest) {
    if (chats.some(c => c.id === id)) continue;
    const cwd = p.req?.cwd ?? "", folder = path.win32.basename(cwd); // win32 splits on / and , so any cwd works
    out.push({ id, title: folder, folder, cwd, status: "waiting", prompt: p.prompt, statusSinceMs: p.since, unseen: false,
      tool: "", detail: "", model: "", modelLabel: "", lastPrompt: "", branch: "", tokens: undefined, turns: 0, costUsd: 0,
      startedAtMs: p.since, updatedAtMs: p.since, context: { used: 0, window: 200000 } });
  }
  const rank = c => (c.pinned ? 0 : c.status === "waiting" ? 1 : c.status === "running" ? 2 : c.unseen ? 3 : 4);
  const within = [() => 0, (a, b) => a.statusSinceMs - b.statusSinceMs, (a, b) => (b.updatedAtMs ?? 0) - (a.updatedAtMs ?? 0)];
  return out.sort((a, b) => rank(a) - rank(b) || within[Math.min(rank(a), 2)](a, b));
}

// One conversation with one board. write(bytes) sends to it.
// certSerialFor must never throw: a corrupt boards.json would otherwise take USB down with it
export function makePairing({ dir, pki, boards, signCsr, onIssued = () => {} }) {
  return {
    certSerialFor: id => { try { const r = boards.get(id); return r && r.hostsKey === pki.hostsKey ? r.serial : ""; } catch { return ""; } },
    async issue(id, csr, deviceName) {
      const { certDer, serialHex } = await signCsr(dir, csr, id);
      boards.put(id, { serial: serialHex, hostsKey: pki.hostsKey });
      onIssued(id);
      return { cert: certDer, ca: pki.caDer, hosts: pki.hosts, port: 7341, serverFingerprint: pki.fingerprint, deviceName, certSerial: serialHex };
    },
  };
}

export function session(write, { serverName = os.hostname(), onAnswer = () => 501, onFocus = () => 501, onSay = () => 501, onVoice = (v, seq, reply) => { if (v.last) reply(501); }, transport = "usb", pairing = null, onBoard = () => {} } = {}) {
  let sub = null;           // { first, count, fields } once the board subscribes
  let welcomed = false;
  let chats = [];
  let sent = new Map();     // agent id -> JSON of what the board has
  let boardId = "", deviceName = "";
  let dead = false;         // onBoard refused this board: act on nothing more
  let net = null;           // last NetStatus
  let waiter = null;        // the one pending sendWifi: { seq, done }
  let outSeq = 0x1000;
  const WIFI = { 5: "CONNECTED", 6: "WRONG_PASSWORD", 7: "NO_NETWORK", 8: "FAILED", 9: "DECK_UNREACHABLE" };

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
    if (dead) return;
    let f;
    try { f = Frame.toObject(Frame.decode(pb), { longs: Number, defaults: false }); } catch { return; }
    const seq = f.seq ?? 0;
    if (f.hello) {
      welcomed = true; sub = null; log("board hello");
      boardId = f.hello.boardId || "";
      if (onBoard(boardId) === false) { dead = true; return; }
      deviceName = clip(`${f.hello.type || "board"}-${boardId.slice(-6)}`, 40);
      send({ welcome: { protocol: 1, serverName: clip(serverName, 48), serverVersion: VERSION, deviceName, scope: 2, approved: true, certSerial: pairing?.certSerialFor(boardId) ?? "" } });
    } else if (!welcomed) {
      return; // Hello must come first
    } else if (f.subscribe) {
      sub = { first: f.subscribe.firstSlot ?? 0, count: f.subscribe.slotCount ?? 0, fields: f.subscribe.fields || TILE }; log("board subscribe");
      snapshot();
    } else if (f.ping) {
      send({ seq, pong: { timeMs: f.ping.timeMs ?? 0 } });
    } else if (f.getState) {
      log("board get state");
      if (sub) snapshot();
      result(seq, 204);
    } else if (f.answer) {
      let code;
      try { code = onAnswer(f.answer.agentId, f.answer.promptId, f.answer.key); } catch { code = 500; }
      log("board answer", f.answer.agentId, f.answer.promptId, f.answer.key, "->", code);
      result(seq, code);
    } else if (f.focus) {
      let code;
      try { code = onFocus(f.focus.agentId); } catch { code = 500; }
      log("board focus", f.focus.agentId, "->", code);
      result(seq, code);
    } else if (f.say) {
      let code;
      // 202 now; a second Result with the same seq when it lands (204) or not (502): the deck's "delivered"
      const done = ok => { if (!dead) try { result(seq, ok ? 204 : 502); } catch {} };
      try { code = onSay(f.say.agentId, f.say.text, done); } catch { code = 500; }
      log("board say", f.say.agentId, `${(f.say.text || "").length} chars`, "->", code);   // not the text: it may be private
      result(seq, code);
    } else if (f.voice) {
      // parts carry no seq and get no reply; the last gets 202 now and a second Result when done (voice.mjs)
      const reply = code => { if (!dead) try { result(seq, code); } catch {} };
      const fail = () => { if (f.voice.last) reply(500); };
      try { Promise.resolve(onVoice(f.voice, seq, reply)).catch(fail); } catch { fail(); }   // a rejection must not take the bridge down
      if (f.voice.last) log("board voice", f.voice.agentId, `clip ${f.voice.clip ?? 0}`, `${(f.voice.part ?? 0) + 1} parts`);
    } else if (f.certRequest) {
      const csr = f.certRequest.csr;
      if (transport !== "usb") return result(seq, 403, "pair over USB");
      if (!pairing) return result(seq, 503, "wifi off");
      if (!csr || csr.length > 600) return result(seq, 400, "bad csr");
      Promise.resolve().then(() => pairing.issue(boardId, Buffer.from(csr), deviceName))
        .then(c => { log("board paired", c.certSerial); send({ seq, certIssued: c }); })
        .catch(() => result(seq, 400, "pairing failed"));
    } else if (f.wifiConfig || f.tailnetConfig) {
      result(seq, 403, "USB only");
    } else if (f.netStatus) {
      net = f.netStatus;
      waiter?.done(net);
    } else if (f.result) {
      if (waiter && seq === waiter.seq) { if (f.result.code !== 204) waiter.done(null); else waiter.acked = true; }
      if (tsWaiter && seq === tsWaiter.seq) tsWaiter.done(f.result.code ?? 0);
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
    if (countChanged) { log("snapshot", next.length); return snapshot(); } // slots shifted: simplest correct thing is a fresh snapshot
    const seen = new Set();
    for (const { c, slot } of visible()) {
      const a = toAgent(c, slot, sub.fields);
      const json = JSON.stringify(a);
      seen.add(a.id);
      if (sent.get(a.id) !== json) { sent.set(a.id, json); send({ agentChanged: { agent: a } }); }
    }
    for (const id of [...sent.keys()]) if (!seen.has(id)) { sent.delete(id); log("removed", id); send({ agentRemoved: { id } }); }
  }

  function ping() { if (welcomed) send({ seq: 0, ping: { timeMs: Date.now() } }); }

  const ready = () => welcomed && !!sub;

  // Password lives only in this call's frame; resolves with the board's Wi-Fi outcome.
  function sendWifi({ ssid, password }, timeoutMs = 30_000) {
    if (transport !== "usb") throw new Error("Wi-Fi is set over USB only");
    if (waiter) return Promise.resolve({ ok: false, state: "BUSY" });
    return new Promise(resolve => {
      const seq = ++outSeq;
      const finish = r => { clearTimeout(timer); if (waiter === me) waiter = null; resolve(r); };
      const timer = setTimeout(() => finish({ ok: false, state: "TIMEOUT" }), timeoutMs);
      const me = waiter = { seq, acked: false, done: n => {
        if (!n) return finish({ ok: false, state: "REFUSED" });
        if (!me.acked) return; // a status before the Result 204 is from before the config
        if (n.wifi === 5 || (n.wifi === 3 && n.ip)) finish({ ok: true, state: "CONNECTED", ip: n.ip });
        else if (WIFI[n.wifi]) finish({ ok: false, state: WIFI[n.wifi] });
      } };
      send({ seq, wifiConfig: { ssid, password, forget: false } });
    });
  }

  // The Tailscale auth key, like the password: only in this call's frame. Resolves with the board's Result code (0: no answer).
  let tsWaiter = null;
  function sendTailnet(authKey, timeoutMs = 5_000) {
    if (transport !== "usb") throw new Error("Tailscale is set over USB only");
    return new Promise(resolve => {
      const seq = ++outSeq;
      const timer = setTimeout(() => me.done(0), timeoutMs);
      const me = tsWaiter = { seq, done: code => { clearTimeout(timer); if (tsWaiter === me) tsWaiter = null; resolve({ ok: code === 204, code }); } };
      send({ seq, tailnetConfig: { authKey } });
    });
  }

  return { feed: reader(onFrame), update, ping, ready, sendWifi, sendTailnet, transport, get boardId() { return boardId; }, get net() { return net; } };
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
  if (!chats.length) console.log("  no chats in the last 24 hours");
}

// Focus on the deck: bring VS Code forward with that chat open (the extension's own /open link).
export function openInVscode(agentId, { chats = readChats(), open = url => spawn("cmd", ["/c", "start", "", url], { detached: true, stdio: "ignore", windowsHide: true }).unref() } = {}) {
  const c = chats.find(c => c.id === agentId && c.sessionId);
  if (!c) return 404;
  open(`vscode://anthropic.claude-code/open?session=${c.sessionId}`);
  return 204;
}

async function main() {
  const args = process.argv.slice(2);
  const opt = k => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : undefined; };

  if (args.includes("--dry")) {
    const tick = () => printBoard(readChats());
    tick(); setInterval(tick, 2000);
    return;
  }

  if (args.includes("--wifi")) {
    process.exitCode = await runWifi({ ask: ttyAsk(), file: path.join(os.homedir(), ".desk-deck", "hook.json"), out: console.log }).catch(() => 1);
    return;
  }
  if (args.includes("--tailscale")) {
    const ps = cmd => execFileSync("powershell.exe", ["-NoProfile", "-Command", cmd], { encoding: "utf8" });
    // the key is read from the clipboard and the clipboard cleared after, so it never sits on screen or in a log
    const readKey = async () => { try { return ps("Get-Clipboard"); } catch { return ""; } };
    process.exitCode = await runTailscale({ readKey, file: path.join(os.homedir(), ".desk-deck", "hook.json"), out: console.log }).catch(() => 1);
    if (process.exitCode === 0) try { ps("Set-Clipboard -Value ' '"); } catch {}
    return;
  }
  if (args.includes("--forget-board")) {
    console.log(`forgot ${boardStore().forget()} board(s)`);
    return;
  }

  const { SerialPort } = await import("serialport");
  if (args.includes("--list")) {
    for (const p of await SerialPort.list()) console.log(p.path, p.vendorId ?? "", p.productId ?? "", p.manufacturer ?? "");
    return;
  }

  // One bridge at a time: a second copy would take over the hook file and fight the first for the deck.
  // A held localhost port, not a pid file: the OS frees it when the bridge dies, so it never goes stale.
  const lock = net.createServer();
  try { await new Promise((ok, no) => { lock.once("error", no); lock.listen(7342, "127.0.0.1", ok); }); }
  catch { log("another bridge is already running (port 7342 held); exiting"); return; }
  lock.unref();
  log("starting: reading chats (a cold start takes 5-20 s)");

  // every live board session, USB and Wi-Fi
  const sessions = new Set();
  let counter = 0;
  const stamp = Date.now().toString(36).slice(-4); // ids stay unique across bridge restarts
  const nextId = () => "d" + stamp + (++counter).toString(36);
  const usage = startUsage({ onChange: () => refresh(), log });
  const looks = startLooks({ onChange: () => refresh(), log });
  looks.poll();
  // Usage tiles go first, so they sit right under any chat that needs you.
  const refresh = () => { try { { const list = withPending([...usage.list(), ...readChats().map(c => applyLooks(c, looks.rows()))], registry.list()); for (const s of sessions) s.update(list); }; } catch (e) { console.error("reading chats failed:", e.message); } };
  const registry = pendingRegistry({ nextId, refresh });
  const onFocus = openInVscode;
  const onSay = makeSay({ readChats, log });
  const onVoice = makeVoice({ say: makeSay({ readChats, log, max: 2000 }), log });   // a 30 s note is ~450 chars, past typed Say's 255
  usage.poll();

  try {
    await startHookServer({ isReady: () => [...sessions].some(s => s.ready()), onPrompt: registry.add, onWifi: async body => {
      const usb = [...sessions].find(s => s.transport === "usb" && s.ready());
      return usb ? usb.sendWifi(body) : { ok: false, state: "NO_USB" };
    }, onTailscale: async body => {
      const usb = [...sessions].find(s => s.transport === "usb" && s.ready());
      return usb ? usb.sendTailnet(String(body.authKey ?? "")) : { ok: false, state: "NO_USB" };
    } });
  } catch (e) {
    console.error("hook server failed, running view-only:", e.message);
  }

  const sweep = () => {
    for (const p of registry.list()) {
      try {
        const f = p.req.transcript_path;
        if (f && answeredElsewhere(tail(f, fs.statSync(f).size), p.req)) registry.settle(p);
      } catch { /* unreadable: keep waiting */ }
    }
  };

  setInterval(() => { sweep(); refresh(); }, 1000);

  let pairing = null; // stays null only if the PKI cannot load; a bind failure still allows USB pairing
  try {
    const { loadPki, lanHosts, signCsr } = await import("./pki.mjs");
    const { startListener } = await import("./listener.mjs");
    const dir = path.join(os.homedir(), ".desk-deck"), boards = boardStore();
    const pki = await loadPki(dir, lanHosts());
    if (pki.keptOld) log("wifi: no LAN address yet, keeping the old certificate");
    if (pki.regenerated) boards.forget();
    const socks = new Map(); // live Wi-Fi session -> its socket
    pairing = makePairing({ dir, pki, boards, signCsr, onIssued: id => { for (const [s, k] of socks) if (s.boardId === id) k.destroy(); } });
    const l = await startListener({
      pki, boards, port: 7341,
      makeSession: (write, { socket, onBoard }) => {
        const s = session(write, { transport: "wifi", pairing, onBoard, onAnswer: registry.answer, onFocus, onSay, onVoice });
        sessions.add(s); socks.set(s, socket);
        log("wifi: board connected");
        const ping = setInterval(s.ping, 5000);
        socket.on("close", () => { sessions.delete(s); socks.delete(s); clearInterval(ping); log("wifi: board left"); });
        refresh();
        return s;
      },
    });
    log(`wifi: listening on ${l.port} (if the deck can't reach it, mark this network Private)`);
  } catch (e) {
    console.error("wifi: listener off (USB pairing still works, Wi-Fi is off):", e.message);
  }

  const connect = async () => {
    let portPath = opt("--port");
    if (!portPath) {
      const ports = await SerialPort.list();
      portPath = ports.find(p => (p.vendorId ?? "").toLowerCase() === "303a")?.path; // Espressif's USB id: the ESP32-S3's own USB
    }
    if (!portPath) { console.log("no board on USB yet; looking again in 3s"); return setTimeout(connect, 3000); }

    const port = new SerialPort({ path: portPath, baudRate: 115200 });
    const s = session(bytes => port.write(Buffer.from(bytes)), { onAnswer: registry.answer, onFocus, onSay, onVoice, pairing });
    sessions.add(s);
    let timers = [];
    port.on("open", () => {
      console.log(`connected to ${portPath}`);
      refresh();
      timers = [setInterval(s.ping, 5000)];
    });
    port.on("data", s.feed);
    // a failed open (a flasher has the port) emits error and never close
    port.on("error", e => { console.error(`${portPath}: ${e.message}`); if (!port.isOpen) setTimeout(connect, 3000); });
    port.on("close", () => { sessions.delete(s); timers.forEach(clearInterval); console.log("board unplugged; looking again in 3s"); setTimeout(connect, 3000); });
  };
  connect();
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
