import "reflect-metadata";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import * as x509 from "@peculiar/x509";
import { lanHosts, hostsKey, loadPki, signCsr } from "./pki.mjs";
import { boardStore } from "./boards.mjs";

x509.cryptoProvider.set(crypto.webcrypto);
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "deckpki-"));
const A = (address, o = {}) => ({ address, family: "IPv4", internal: false, ...o });

test("lanHosts keeps real adapters only, hostname first, max 4", () => {
  const ifaces = {
    Ethernet: [A("10.0.0.50"), { address: "fe80::1", family: "IPv6", internal: false }],
    "vEthernet (WSL)": [A("172.28.96.1")],
    Tailscale: [A("100.64.0.10")],
    Loopback: [A("127.0.0.1", { internal: true })],
    Wifi: [A("169.254.1.2")],
  };
  assert.deepEqual(lanHosts(ifaces, "pc"), ["pc.local", "10.0.0.50", "100.64.0.10"]);
  const many = { E: [1, 2, 3, 4, 5].map(i => A(`10.0.0.${i}`)) };
  assert.equal(lanHosts(many, "pc").length, 4);
});

test("hostsKey ignores order", () => assert.equal(hostsKey(["b", "a"]), hostsKey(["a", "b"])));

test("loadPki is stable for same hosts, regenerates the listener cert for new ones", async () => {
  const dir = tmp();
  const hosts = ["pc.local", "10.0.0.50"];
  const a = await loadPki(dir, hosts);
  const b = await loadPki(dir, hosts);
  assert.equal(b.regenerated, false);
  assert.deepEqual(b.fingerprint, a.fingerprint);
  assert.ok(a.caPem.includes("BEGIN CERTIFICATE"));
  const ca = new x509.X509Certificate(a.caDer);
  const srv = new x509.X509Certificate(a.serverCertPem);
  assert.ok(await srv.verify({ publicKey: ca.publicKey, signatureOnly: true }));
  const san = srv.getExtension(x509.SubjectAlternativeNameExtension);
  assert.ok(san.names.items.some(n => n.type === "ip" && n.value === "10.0.0.50"));
  assert.ok(san.names.items.some(n => n.type === "dns" && n.value === "pc.local"));
  const c = await loadPki(dir, ["pc.local", "10.0.0.7"]);
  assert.equal(c.regenerated, true);
  assert.notDeepEqual(c.fingerprint, a.fingerprint);
  assert.deepEqual(c.caDer, a.caDer);
  if (process.platform !== "win32") assert.equal(fs.statSync(path.join(dir, "ca-key.pem")).mode & 0o777, 0o600);
});

async function makeCsr() {
  const keys = await crypto.webcrypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const csr = await x509.Pkcs10CertificateRequestGenerator.create({
    name: "CN=whatever", keys, signingAlgorithm: { name: "ECDSA", hash: "SHA-256" },
  });
  return Buffer.from(csr.rawData);
}

test("signCsr issues a client cert signed by the CA", async () => {
  const dir = tmp();
  const p = await loadPki(dir, ["pc.local"]);
  const r = await signCsr(dir, await makeCsr(), "board-1");
  const cert = new x509.X509Certificate(r.certDer);
  assert.equal(cert.subject, "CN=board-1");
  assert.equal(cert.serialNumber, r.serialHex);
  assert.ok(await cert.verify({ publicKey: new x509.X509Certificate(p.caDer).publicKey, signatureOnly: true }));
  const csrDer = await makeCsr();
  const asPem = x509.PemConverter.encode(csrDer, "CERTIFICATE REQUEST");
  assert.ok((await signCsr(dir, Buffer.from(asPem), "board-2")).certDer.length > 0);
});

test("signCsr rejects oversized, garbage and tampered CSRs", async () => {
  const dir = tmp();
  await loadPki(dir, ["pc.local"]);
  await assert.rejects(signCsr(dir, Buffer.alloc(700, 1), "b"));
  await assert.rejects(signCsr(dir, crypto.randomBytes(200), "b"));
  const bad = await makeCsr();
  bad[bad.length - 5] ^= 0xff; // flip a signature byte
  await assert.rejects(signCsr(dir, bad, "b"));
});

test("boardStore round trips and reads fresh", () => {
  const file = path.join(tmp(), "boards.json");
  const s = boardStore(file);
  assert.equal(s.get("x"), null);
  s.put("x", { serial: "ab12", hostsKey: "k" });
  s.put("y", { serial: "cd34", hostsKey: "k" });
  assert.deepEqual(s.get("x"), { serial: "ab12", hostsKey: "k" });
  assert.deepEqual(s.bySerial("cd34"), { boardId: "y", hostsKey: "k" });
  const s2 = boardStore(file);
  s.forget("x");
  assert.equal(s2.get("x"), null);
  assert.ok(s2.get("y"));
  s.forget();
  assert.equal(s2.bySerial("cd34"), null);
});

test("signCsr rejects non-P-256 keys", async () => {
  const dir = tmp();
  await loadPki(dir, ["pc.local"]);
  const gen = async (alg) => {
    const keys = await crypto.webcrypto.subtle.generateKey(alg, true, ["sign", "verify"]);
    const sig = alg.name === "ECDSA" ? { name: "ECDSA", hash: "SHA-256" } : alg;
    return Buffer.from((await x509.Pkcs10CertificateRequestGenerator.create({ name: "CN=x", keys, signingAlgorithm: sig })).rawData);
  };
  await assert.rejects(signCsr(dir, await gen({ name: "ECDSA", namedCurve: "P-384" }), "b"), /P-256/);
  const rsa = await gen({ name: "RSASSA-PKCS1-v1_5", modulusLength: 1024, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" });
  await assert.rejects(signCsr(dir, rsa, "b"), /P-256/);
});

test("signCsr rejects board ids carrying DN syntax", async () => {
  const dir = tmp();
  await loadPki(dir, ["pc.local"]);
  const csr = await makeCsr();
  for (const id of ["a,O=x", "a+CN=b", "", "x".repeat(65)]) await assert.rejects(signCsr(dir, csr, id), /board id/);
});

test("boardStore refuses a corrupt file and leaves it untouched", () => {
  const file = path.join(tmp(), "boards.json");
  fs.writeFileSync(file, "{not json");
  const s = boardStore(file);
  assert.throws(() => s.get("x"));
  assert.throws(() => s.put("x", { serial: "1", hostsKey: "k" }));
  assert.equal(fs.readFileSync(file, "utf8"), "{not json");
});

test("boardStore.forget returns how many boards it removed", () => {
  const s = boardStore(path.join(fs.mkdtempSync(path.join(os.tmpdir(), "boards-")), "b.json"));
  s.put("a", { serial: "1", hostsKey: "k" }); s.put("b", { serial: "2", hostsKey: "k" });
  assert.equal(s.forget(), 2);
  assert.equal(s.forget(), 0);
});

test("loadPki keeps the stored certificate when the host set has no IP yet", async () => {
  const dir = tmp();
  const a = await loadPki(dir, ["pc.local", "10.0.0.50"]);
  const b = await loadPki(dir, ["pc.local"]);
  assert.equal(b.regenerated, false);
  assert.equal(b.keptOld, true);
  assert.equal(b.hostsKey, a.hostsKey);
  assert.deepEqual(b.fingerprint, a.fingerprint);
  assert.equal((await loadPki(tmp(), ["pc.local"])).keptOld, false);
});

test("lanHosts puts the Tailscale address last, still max 4", () => {
  const ts = { Tailscale: [A("100.64.0.10")], Ethernet: [A("10.0.0.5")] };
  assert.deepEqual(lanHosts(ts, "pc"), ["pc.local", "10.0.0.5", "100.64.0.10"]);
  const many = { Tailscale: [A("100.64.0.9")], Ethernet: [A("10.0.0.5"), A("10.0.0.6"), A("10.0.0.7")] };
  assert.deepEqual(lanHosts(many, "pc"), ["pc.local", "10.0.0.5", "10.0.0.6", "100.64.0.9"]);
  assert.deepEqual(lanHosts({ Tailscale: [A("10.0.0.9")], Ethernet: [A("10.0.0.5")] }, "pc"), ["pc.local", "10.0.0.5"]);
});

test("lanHosts skips VPN and tap adapters", () => {
  const ifaces = { "OpenVPN TAP": [A("10.8.0.2")], Wintun: [A("10.9.0.2")], ZeroTier: [A("10.7.0.2")], Ethernet: [A("10.0.0.5")] };
  assert.deepEqual(lanHosts(ifaces, "pc"), ["pc.local", "10.0.0.5"]);
});
