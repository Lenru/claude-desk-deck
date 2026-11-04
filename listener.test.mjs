import "reflect-metadata";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import tls from "node:tls";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import protobuf from "protobufjs";
import * as x509 from "@peculiar/x509";
import { loadPki, signCsr } from "./pki.mjs";
import { boardStore } from "./boards.mjs";
import { startListener } from "./listener.mjs";
import { session } from "./deck.mjs";
import { pack, reader } from "./frame.mjs";

x509.cryptoProvider.set(crypto.webcrypto);
const here = path.dirname(fileURLToPath(import.meta.url));
const Frame = protobuf.loadSync(path.join(here, "link.proto")).lookupType("agentsdeck.link.v1.Frame");
const HELLO = id => pack(Frame.encode(Frame.fromObject({ seq: 1, hello: { protocol: 1, boardId: id, type: "t", firmware: "1" } })).finish());
const REQ = "GET /v1/link HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: deck-link\r\n\r\n";

async function boardCert(dir, id) {
  const keys = await crypto.webcrypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const csr = await x509.Pkcs10CertificateRequestGenerator.create({ name: "CN=x", keys, signingAlgorithm: { name: "ECDSA", hash: "SHA-256" } });
  const { certDer, serialHex } = await signCsr(dir, Buffer.from(csr.rawData), id);
  const key = crypto.createPrivateKey({ key: Buffer.from(await crypto.webcrypto.subtle.exportKey("pkcs8", keys.privateKey)), format: "der", type: "pkcs8" });
  return { serialHex, cert: x509.PemConverter.encode(certDer, "CERTIFICATE"), key: key.export({ type: "pkcs8", format: "pem" }) };
}

async function rig(opts = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "decklis-"));
  const pki = await loadPki(dir, ["pc.local", "127.0.0.1"]);
  const boards = boardStore(path.join(dir, "boards.json"));
  const l = await startListener({
    pki, boards, port: 0, host: "127.0.0.1", ...opts,
    makeSession: (write, o) => session(write, { ...o, transport: "wifi" }),
  });
  const good = await boardCert(dir, "b1");
  boards.put("b1", { serial: good.serialHex, hostsKey: pki.hostsKey });
  const dial = (c, extra = {}) => {
    const sock = tls.connect({ host: "127.0.0.1", port: l.port, ca: pki.caPem, cert: c?.cert, key: c?.key, minVersion: "TLSv1.3", ...extra });
    const out = []; let ended = false;
    sock.on("data", d => out.push(d));
    sock.on("error", () => { ended = true; });
    sock.on("close", () => { ended = true; });
    return {
      sock,
      text: () => Buffer.concat(out).toString("latin1"),
      closed: () => new Promise(r => (ended ? r() : sock.once("close", r))),
      body: () => Buffer.concat(out).subarray(Buffer.concat(out).indexOf("\r\n\r\n") + 4),
    };
  };
  const wait = async f => { for (let i = 0; i < 150 && !f(); i++) await new Promise(r => setTimeout(r, 20)); };
  return { dir, pki, boards, l, good, dial, wait };
}

const frames = buf => { const f = []; reader(pb => f.push(Frame.toObject(Frame.decode(pb), { longs: Number })))(buf); return f; };

test("recorded cert + upgrade gets 101, then a Welcome for a Hello", async () => {
  const r = await rig();
  const c = r.dial(r.good);
  c.sock.write(REQ);
  await r.wait(() => c.text().includes("\r\n\r\n"));
  assert.match(c.text(), /^HTTP\/1.1 101/);
  c.sock.write(HELLO("b1"));
  await r.wait(() => frames(c.body()).some(f => f.welcome));
  assert.ok(frames(c.body()).some(f => f.welcome));
  c.sock.destroy(); await r.l.close();
});

test("bytes sent in the same write as the head reach the session", async () => {
  const r = await rig();
  const c = r.dial(r.good);
  c.sock.write(Buffer.concat([Buffer.from(REQ), HELLO("b1")]));
  await r.wait(() => frames(c.body()).some(f => f.welcome));
  assert.ok(frames(c.body()).some(f => f.welcome));
  c.sock.destroy(); await r.l.close();
});

test("a CA-signed cert not in the record gets 403, also after forget", async () => {
  const r = await rig();
  const s = r.dial(await boardCert(r.dir, "b9")); s.sock.write(REQ);
  await s.closed();
  assert.match(s.text(), /^HTTP\/1.1 403/);
  r.boards.forget();
  const c = r.dial(r.good); c.sock.write(REQ);
  await c.closed();
  assert.match(c.text(), /^HTTP\/1.1 403/);
  await r.l.close();
});

test("a client without a cert is refused", async () => {
  const r = await rig();
  const c = r.dial(null); c.sock.write(REQ);
  await c.closed();
  assert.ok(!c.text().includes("101"));
  await r.l.close();
});

test("anything but the upgrade request gets 400", async () => {
  const r = await rig();
  const c = r.dial(r.good); c.sock.write("GET / HTTP/1.1\r\nHost: x\r\n\r\n");
  await c.closed();
  assert.match(c.text(), /^HTTP\/1.1 400/);
  const d = r.dial(r.good); d.sock.write("x".repeat(2000));
  await d.closed();
  assert.match(d.text(), /^HTTP\/1.1 400/);
  await r.l.close();
});

test("a Hello with another board id closes the socket without a Welcome", async () => {
  const r = await rig();
  const c = r.dial(r.good); c.sock.write(REQ);
  await r.wait(() => c.text().includes("101"));
  c.sock.write(HELLO("other"));
  await c.closed();
  assert.equal(frames(c.body()).length, 0);
  await r.l.close();
});

test("a TLS 1.2 client fails the handshake", async () => {
  const r = await rig();
  const c = r.dial(r.good, { minVersion: undefined, maxVersion: "TLSv1.2" }); c.sock.write(REQ);
  await c.closed();
  assert.equal(c.text(), "");
  await r.l.close();
});

test("Hello with another board id plus an Answer in one write never reaches onAnswer", async () => {
  const r = await rig2();
  const ANS = pack(Frame.encode(Frame.fromObject({ seq: 2, answer: { agentId: "a", promptId: "p", key: "y" } })).finish());
  const c = r.dial(r.good); c.sock.write(REQ);
  await r.wait(() => c.text().includes("101"));
  c.sock.write(Buffer.concat([HELLO("other"), ANS]));
  await c.closed();
  assert.equal(r.answers.length, 0);
  await r.l.close();
});

test("an Answer before any Hello never reaches onAnswer", async () => {
  const r = await rig2();
  const ANS = pack(Frame.encode(Frame.fromObject({ seq: 2, answer: { agentId: "a", promptId: "p", key: "y" } })).finish());
  const c = r.dial(r.good); c.sock.write(Buffer.concat([Buffer.from(REQ), ANS]));
  await r.wait(() => c.text().includes("101"));
  await new Promise(r => setTimeout(r, 150));
  assert.equal(r.answers.length, 0);
  c.sock.destroy(); await r.l.close();
});

async function rig2() {
  const answers = [];
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "decklis-"));
  const pki = await loadPki(dir, ["pc.local", "127.0.0.1"]);
  const boards = boardStore(path.join(dir, "boards.json"));
  const l = await startListener({
    pki, boards, port: 0, host: "127.0.0.1",
    makeSession: (write, o) => session(write, { ...o, transport: "wifi", onAnswer: (...a) => { answers.push(a); return 204; } }),
  });
  const good = await boardCert(dir, "b1");
  boards.put("b1", { serial: good.serialHex, hostsKey: pki.hostsKey });
  const dial = c => {
    const sock = tls.connect({ host: "127.0.0.1", port: l.port, ca: pki.caPem, cert: c.cert, key: c.key, minVersion: "TLSv1.3" });
    const out = []; let ended = false;
    sock.on("data", d => out.push(d)); sock.on("error", () => { ended = true; }); sock.on("close", () => { ended = true; });
    return { sock, text: () => Buffer.concat(out).toString("latin1"), closed: () => new Promise(r => (ended ? r() : sock.once("close", r))) };
  };
  const wait = async f => { for (let i = 0; i < 150 && !f(); i++) await new Promise(r => setTimeout(r, 20)); };
  return { l, good, dial, wait, answers };
}

test("a corrupt boards.json refuses the socket without throwing", async () => {
  const r = await rig();
  fs.writeFileSync(path.join(r.dir, "boards.json"), "{not json");
  const c = r.dial(r.good); c.sock.write(REQ);
  await c.closed();
  assert.ok(!c.text().includes("101"));
  const d = r.dial(r.good); d.sock.write(REQ);
  await d.closed();
  await r.l.close();
});

test("a Wi-Fi session with no frame for idleMs is closed", async () => {
  const r = await rig({ idleMs: 200 });
  const c = r.dial(r.good); c.sock.write(REQ);
  await r.wait(() => c.text().includes("101"));
  await c.closed();
  assert.match(c.text(), /^HTTP\/1.1 101/);
  await r.l.close();
});
