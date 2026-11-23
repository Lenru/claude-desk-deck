// A voice note from the deck's mic, into a VS Code chat: the board streams Voice parts (16 kHz mono
// 16-bit PCM), the last one is transcribed on this PC (transcribe.py, faster-whisper) and the text goes
// the same way typed text does (say.mjs), so it lands as "[deck] <text>". The audio only ever lives in
// memory and one temp WAV that is deleted before the text moves on; the log never holds what was said.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";

const RATE = 16000;
export const MAX_BYTES = 976_000;    // 30.5 s at 32000 bytes/s: the deck stops at 30 s, a little slack for the last part
const STALE_MS = 60_000;             // a clip with no new part for this long is dropped (the deck went away mid-note)
const MAX_CLIPS = 8;                 // clips in flight at once; more means a confused board, drop the oldest
const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), "transcribe.py");

// A 44-byte RIFF header in front of the PCM: mono, 16-bit, 16 kHz.
export function wav(pcm) {
  const h = Buffer.alloc(44);
  h.write("RIFF", 0, "ascii");
  h.writeUInt32LE(36 + pcm.length, 4);
  h.write("WAVEfmt ", 8, "ascii");
  h.writeUInt32LE(16, 16);          // fmt chunk size
  h.writeUInt16LE(1, 20);           // PCM
  h.writeUInt16LE(1, 22);           // channels
  h.writeUInt32LE(RATE, 24);
  h.writeUInt32LE(RATE * 2, 28);    // bytes per second
  h.writeUInt16LE(2, 32);           // bytes per frame
  h.writeUInt16LE(16, 34);          // bits per sample
  h.write("data", 36, "ascii");
  h.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([h, pcm]);
}

// The text in a WAV, from `python transcribe.py <wav>`; rejects on a non-zero exit or a hung run.
export function transcribeWav(file, { run = spawn, timeoutMs = 120_000 } = {}) {
  return new Promise((resolve, reject) => {
    const p = run("python", [SCRIPT, file], { windowsHide: true });
    let out = "";
    const timer = setTimeout(() => { try { p.kill(); } catch {} reject(new Error("transcribe timed out")); }, timeoutMs);
    p.stdout?.setEncoding("utf8");
    p.stdout?.on("data", d => { out += d; });
    p.on("error", e => { clearTimeout(timer); reject(e); });
    p.on("close", code => { clearTimeout(timer); code === 0 ? resolve(out.trim()) : reject(new Error(`transcribe exit ${code}`)); });
  });
}

// The bridge's Voice handler: handler(voice, seq, reply) with reply(code) sending a Result with that seq.
// say is makeSay's handler. Only the last part is answered: 202 at once, then 204 / 400 / 413 / 500.
export function makeVoice({ say, transcribe = transcribeWav, log = () => {}, now = Date.now, tmpdir = os.tmpdir() }) {
  const clips = new Map();   // "agent\0clip" -> { chunks, bytes, next, fail, at }
  let n = 0;

  function sweep() {
    const t = now();
    for (const [k, c] of clips) if (t - c.at > STALE_MS) { clips.delete(k); log("voice", k.split("\0")[0], "dropped a clip the deck never finished"); }
    while (clips.size > MAX_CLIPS) clips.delete(clips.keys().next().value);
  }

  async function finish(agentId, pcm, reply) {
    const secs = `${(pcm.length / (RATE * 2)).toFixed(1)} s`;
    const file = path.join(tmpdir, `deck-voice-${process.pid}-${++n}.wav`);
    let text;
    try {
      fs.writeFileSync(file, wav(pcm));
      text = String((await transcribe(file)) ?? "").trim();
    } catch (e) {
      log("voice", agentId, secs, "transcribe FAILED", e?.message ?? "");
      return reply(500);
    } finally {
      try { fs.rmSync(file, { force: true }); } catch {}
    }
    if (!text) { log("voice", agentId, secs, "heard nothing"); return reply(400); }
    log("voice", agentId, secs, `${text.length} chars`);   // not the text: it may be private
    let code;
    try { code = say(agentId, text, ok => reply(ok ? 204 : 500)); } catch { code = 500; }
    if (code !== 202) reply(500);   // 400/404/410 from say: the chat is gone, the note did not land
  }

  return (v, seq, reply) => {
    sweep();
    const agentId = v.agentId ?? "", key = agentId + "\0" + (v.clip ?? 0), part = v.part ?? 0;
    let c = clips.get(key);
    if (!c) clips.set(key, c = { chunks: [], bytes: 0, next: 0, fail: 0 });
    c.at = now();
    if (!c.fail) {
      const pcm = Buffer.from(v.pcm ?? []);
      if (part !== c.next) c.fail = 400;                         // a part went missing or came out of order
      else if (c.bytes + pcm.length > MAX_BYTES) c.fail = 413;
      else { c.chunks.push(pcm); c.bytes += pcm.length; c.next++; }
      if (c.fail) c.chunks = [];
    }
    if (!v.last) return;   // only the last part carries a seq
    clips.delete(key);
    reply(202);
    if (c.fail) { log("voice", agentId, `clip ${v.clip ?? 0}`, c.fail === 413 ? "too long" : "a part went missing"); return reply(c.fail); }
    const pcm = Buffer.concat(c.chunks);
    return finish(agentId, pcm.subarray(0, pcm.length & ~1), reply);   // whole samples only
  };
}
