import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { wav, makeVoice, MAX_BYTES } from "./voice.mjs";

// A handler with transcription and say injected; replies and the WAVs it saw are recorded.
function rig({ text = "testing the pocket deck", sayCode = 202, delivered = true, fail = false, now } = {}) {
  const tmpdir = fs.mkdtempSync(path.join(os.tmpdir(), "voice-"));
  const replies = [], said = [], seen = [];
  const transcribe = async file => {
    seen.push({ file, bytes: fs.readFileSync(file) });
    if (fail) throw new Error("python died");
    return text;
  };
  const say = (id, t, done) => { said.push([id, t]); if (sayCode === 202) setImmediate(() => done(delivered)); return sayCode; };
  const handle = makeVoice({ say, transcribe, tmpdir, now });
  const send = (v, seq = 0) => handle(v, seq, code => replies.push(code));
  return { send, replies, said, seen, tmpdir };
}
const settle = () => new Promise(r => setImmediate(r));
const part = (n, pcm, last = false) => ({ agentId: "a1", clip: 7, part: n, pcm, last });

test("wav: a 44-byte RIFF header, 16 kHz mono 16-bit, then the samples", () => {
  const pcm = Buffer.from([1, 2, 3, 4]);
  const w = wav(pcm);
  assert.equal(w.length, 48);
  assert.equal(w.toString("ascii", 0, 4), "RIFF");
  assert.equal(w.readUInt32LE(4), 40);
  assert.equal(w.toString("ascii", 8, 16), "WAVEfmt ");
  assert.equal(w.readUInt32LE(16), 16);
  assert.equal(w.readUInt16LE(20), 1);       // PCM
  assert.equal(w.readUInt16LE(22), 1);       // mono
  assert.equal(w.readUInt32LE(24), 16000);
  assert.equal(w.readUInt32LE(28), 32000);
  assert.equal(w.readUInt16LE(32), 2);
  assert.equal(w.readUInt16LE(34), 16);
  assert.equal(w.toString("ascii", 36, 40), "data");
  assert.equal(w.readUInt32LE(40), 4);
  assert.deepEqual([...w.subarray(44)], [1, 2, 3, 4]);
});

test("voice: parts join in order, 202 at once, say gets the text, 204 once delivered, WAV gone", async () => {
  const r = rig();
  r.send(part(0, Buffer.from([1, 0, 2, 0])));
  r.send(part(1, Buffer.from([3, 0])));
  assert.deepEqual(r.replies, []);             // middle parts get no reply
  r.send(part(2, Buffer.from([4, 0]), true), 5);
  assert.deepEqual(r.replies, [202]);
  await settle(); await settle();
  assert.deepEqual([...r.seen[0].bytes.subarray(44)], [1, 0, 2, 0, 3, 0, 4, 0]);
  assert.equal(r.seen[0].bytes.readUInt32LE(40), 8);
  assert.deepEqual(r.said, [["a1", "testing the pocket deck"]]);
  assert.deepEqual(r.replies, [202, 204]);
  assert.equal(fs.existsSync(r.seen[0].file), false);
  assert.deepEqual(fs.readdirSync(r.tmpdir), []);
});

test("voice: a part out of order or missing fails the clip: 202 then 400, nothing transcribed", async () => {
  const r = rig();
  r.send(part(0, Buffer.alloc(4)));
  r.send(part(2, Buffer.alloc(4)));            // part 1 went missing
  await r.send(part(3, Buffer.alloc(4), true), 5);
  assert.deepEqual(r.replies, [202, 400]);
  assert.equal(r.seen.length, 0);
  const s = rig();
  await s.send({ agentId: "a1", clip: 8, part: 1, pcm: Buffer.alloc(4), last: true }, 6);   // part 0 never came
  assert.deepEqual(s.replies, [202, 400]);
});

test("voice: more than 30.5 s of audio is 413", async () => {
  const r = rig();
  const big = Buffer.alloc(2048);
  let n = 0;
  for (; (n + 1) * 2048 <= MAX_BYTES; n++) r.send(part(n, big));
  await r.send(part(n, big, true), 5);          // this one tips it over
  assert.deepEqual(r.replies, [202, 413]);
  assert.equal(r.seen.length, 0);
});

test("voice: a clip with no new part for 60 s is dropped", async () => {
  let t = 0;
  const r = rig({ now: () => t });
  r.send(part(0, Buffer.alloc(4)));
  t = 61_000;
  await r.send(part(1, Buffer.alloc(4), true), 5);   // its part 0 is gone, so this is a part missing
  assert.deepEqual(r.replies, [202, 400]);
  t = 62_000;
  r.send(part(0, Buffer.alloc(4)));
  t = 100_000;                                       // 38 s later: still alive
  await r.send(part(1, Buffer.alloc(4), true), 6);
  await settle();
  assert.deepEqual(r.replies, [202, 400, 202, 204]);
});

test("voice: an empty transcript is 400 heard nothing, and the WAV is still deleted", async () => {
  const r = rig({ text: "  \n" });
  await r.send(part(0, Buffer.alloc(4), true), 5);
  assert.deepEqual(r.replies, [202, 400]);
  assert.equal(r.said.length, 0);
  assert.equal(fs.existsSync(r.seen[0].file), false);
});

test("voice: a transcription failure is 500 and the WAV is deleted", async () => {
  const r = rig({ fail: true });
  await r.send(part(0, Buffer.alloc(4), true), 5);
  assert.deepEqual(r.replies, [202, 500]);
  assert.equal(fs.existsSync(r.seen[0].file), false);
  assert.deepEqual(fs.readdirSync(r.tmpdir), []);
});

test("voice: say refusing (chat gone) or the relay failing is 500", async () => {
  const gone = rig({ sayCode: 410 });
  await gone.send(part(0, Buffer.alloc(4), true), 5);
  assert.deepEqual(gone.replies, [202, 500]);
  const lost = rig({ delivered: false });
  await lost.send(part(0, Buffer.alloc(4), true), 5);
  await settle();
  assert.deepEqual(lost.replies, [202, 500]);
});

test("voice: two chats' clips stay apart", async () => {
  const r = rig();
  r.send({ agentId: "a1", clip: 1, part: 0, pcm: Buffer.from([1, 0]) });
  r.send({ agentId: "b2", clip: 1, part: 0, pcm: Buffer.from([9, 0]) });
  await r.send({ agentId: "a1", clip: 1, part: 1, pcm: Buffer.from([2, 0]), last: true }, 5);
  assert.deepEqual([...r.seen[0].bytes.subarray(44)], [1, 0, 2, 0]);
});
