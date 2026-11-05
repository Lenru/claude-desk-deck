import "reflect-metadata"; // x509 needs the polyfill before it loads
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import * as x509 from "@peculiar/x509";

const subtle = globalThis.crypto.subtle;
x509.cryptoProvider.set(globalThis.crypto);

const EC = { name: "ECDSA", namedCurve: "P-256" };
const SIG = { name: "ECDSA", hash: "SHA-256" };
const TEN_YEARS = 10 * 365 * 24 * 3600 * 1000;
const SKIP_NAME = /vEthernet|WSL|Hyper-V|Docker|VirtualBox|VMware|Loopback|Tailscale|Wintun|OpenVPN|ZeroTier|TAP/i;

export function lanHosts(ifaces = os.networkInterfaces(), hostname = os.hostname()) {
  const ips = [], tailnet = [];
  const cgnat = addr => { const [o1, o2] = addr.split(".").map(Number); return o1 === 100 && o2 >= 64 && o2 <= 127; };
  for (const [name, list] of Object.entries(ifaces)) {
    // the PC's tailnet address goes last: the deck tries it only when the LAN ones fail (away from home)
    if (/^Tailscale/i.test(name)) {
      const a = (list ?? []).find(a => a.family === "IPv4" && cgnat(a.address));
      if (a) tailnet.push(a.address);
      continue;
    }
    if (SKIP_NAME.test(name)) continue;
    for (const a of list ?? []) {
      if (a.family !== "IPv4" || a.internal) continue;
      const [o1, o2] = a.address.split(".").map(Number);
      if (o1 === 169 && o2 === 254) continue;
      if (cgnat(a.address)) continue; // CGNAT, Tailscale
      ips.push(a.address);
    }
  }
  return [`${hostname}.local`, ...ips.slice(0, 3 - tailnet.slice(0, 1).length), ...tailnet.slice(0, 1)];
}

export const hostsKey = hosts => [...hosts].sort().join(",");

const pemOf = (der, label) => x509.PemConverter.encode(der, label);
const write = (file, data) => fs.writeFileSync(file, data, { mode: 0o600 });
const randSerial = () => { const b = crypto.randomBytes(16); b[0] = (b[0] & 0x7f) | 0x10; return b.toString("hex"); };

async function importKey(pem) {
  const [der] = x509.PemConverter.decode(pem);
  return subtle.importKey("pkcs8", der, EC, true, ["sign"]);
}
const exportKeyPem = async key => pemOf(await subtle.exportKey("pkcs8", key), "PRIVATE KEY");

async function loadCa(dir) {
  const keyFile = path.join(dir, "ca-key.pem"), certFile = path.join(dir, "ca.pem");
  if (fs.existsSync(keyFile) && fs.existsSync(certFile)) {
    return { key: await importKey(fs.readFileSync(keyFile, "utf8")), cert: new x509.X509Certificate(fs.readFileSync(certFile, "utf8")) };
  }
  const keys = await subtle.generateKey(EC, true, ["sign", "verify"]);
  const now = new Date();
  const cert = await x509.X509CertificateGenerator.createSelfSigned({
    serialNumber: randSerial(), name: "CN=desk-deck CA", notBefore: now, notAfter: new Date(now.getTime() + 2 * TEN_YEARS),
    keys, signingAlgorithm: SIG,
    extensions: [
      new x509.BasicConstraintsExtension(true, 0, true),
      new x509.KeyUsagesExtension(x509.KeyUsageFlags.keyCertSign | x509.KeyUsageFlags.cRLSign, true),
    ],
  });
  fs.mkdirSync(dir, { recursive: true });
  write(keyFile, await exportKeyPem(keys.privateKey));
  write(certFile, cert.toString("pem"));
  return { key: keys.privateKey, cert };
}

export async function loadPki(dir, hosts) {
  fs.mkdirSync(dir, { recursive: true });
  const ca = await loadCa(dir);
  const files = ["server-key.pem", "server.pem", "pki.json"].map(f => path.join(dir, f));
  let stored = null;
  try { stored = JSON.parse(fs.readFileSync(files[2], "utf8")).hostsKey; } catch {}
  // no LAN address yet (started before DHCP): keep the stored certificate rather than unpair every board
  const keptOld = !!stored && files.every(f => fs.existsSync(f)) && !hosts.some(h => /^[\d.]+$/.test(h));
  if (keptOld) hosts = stored.split(",");
  const key = hostsKey(hosts);
  const regenerated = !(stored === key && files.every(f => fs.existsSync(f)));
  if (regenerated) {
    const keys = await subtle.generateKey(EC, true, ["sign", "verify"]);
    const now = new Date();
    const cert = await x509.X509CertificateGenerator.create({
      serialNumber: randSerial(), subject: "CN=desk-deck bridge", issuer: ca.cert.subject,
      notBefore: now, notAfter: new Date(now.getTime() + TEN_YEARS),
      signingKey: ca.key, publicKey: keys.publicKey, signingAlgorithm: SIG,
      extensions: [
        new x509.BasicConstraintsExtension(false, undefined, true),
        new x509.KeyUsagesExtension(x509.KeyUsageFlags.digitalSignature, true),
        new x509.ExtendedKeyUsageExtension([x509.ExtendedKeyUsage.serverAuth], false),
        new x509.SubjectAlternativeNameExtension(hosts.map(h => ({ type: /^[\d.]+$/.test(h) ? "ip" : "dns", value: h }))),
      ],
    });
    write(files[0], await exportKeyPem(keys.privateKey));
    write(files[1], cert.toString("pem"));
    write(files[2], JSON.stringify({ hostsKey: key }));
  }
  const serverCertPem = fs.readFileSync(files[1], "utf8");
  const serverCert = new x509.X509Certificate(serverCertPem);
  return {
    caDer: Buffer.from(ca.cert.rawData),
    caPem: ca.cert.toString("pem"),
    serverKeyPem: fs.readFileSync(files[0], "utf8"),
    serverCertPem,
    fingerprint: crypto.createHash("sha256").update(Buffer.from(serverCert.rawData)).digest(),
    hosts, hostsKey: key, regenerated, keptOld,
  };
}

export async function signCsr(dir, csr, boardId) {
  if (csr.length > 600) throw new Error("csr too large");
  // the CN is built by string, so a board id must not carry DN syntax
  if (!/^[\w-]{1,64}$/.test(boardId)) throw new Error("bad board id");
  const text = csr.toString("latin1");
  const req = new x509.Pkcs10CertificateRequest(text.includes("-----BEGIN") ? text : csr);
  const k = req.publicKey.algorithm;
  if (k.name !== "ECDSA" || k.namedCurve !== "P-256") throw new Error("csr key must be EC P-256");
  if (!(await req.verify())) throw new Error("csr signature invalid");
  const ca = await loadCa(dir);
  const serialHex = randSerial();
  const now = new Date();
  const cert = await x509.X509CertificateGenerator.create({
    serialNumber: serialHex, subject: `CN=${boardId}`, issuer: ca.cert.subject,
    notBefore: now, notAfter: new Date(now.getTime() + TEN_YEARS),
    signingKey: ca.key, publicKey: req.publicKey, signingAlgorithm: SIG,
    extensions: [
      new x509.BasicConstraintsExtension(false, undefined, true),
      new x509.KeyUsagesExtension(x509.KeyUsageFlags.digitalSignature, true),
      new x509.ExtendedKeyUsageExtension([x509.ExtendedKeyUsage.clientAuth], false),
    ],
  });
  return { certDer: Buffer.from(cert.rawData), serialHex };
}
