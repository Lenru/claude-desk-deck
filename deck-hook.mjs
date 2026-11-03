// Claude Code PermissionRequest hook: ask the desk bridge, print its decision. Every failure prints nothing.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";

const mac = (secret, who, nonce) => crypto.createHmac("sha256", secret).update(who + ":" + nonce).digest("hex"); // the secret itself never goes on the wire

const call = (port, secret, method, route, body, timeout) => new Promise((ok, no) => {
  const nonce = crypto.randomBytes(16).toString("hex");
  const req = http.request({ host: "127.0.0.1", port, path: route, method, headers: { "x-deck-nonce": nonce, "x-deck-auth": mac(secret, "client", nonce), "content-type": "application/json" }, timeout }, res => {
    const chunks = [];
    res.on("data", c => chunks.push(c));
    res.on("end", () => {
      try {
        const got = Buffer.from(String(res.headers["x-deck-proof"] ?? "")), want = Buffer.from(mac(secret, "server", nonce));
        if (res.statusCode !== 200 || got.length !== want.length || !crypto.timingSafeEqual(got, want)) throw new Error("rejected");
        ok(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch (e) { no(e); }
    });
    res.on("error", no);
  });
  req.on("timeout", () => req.destroy(new Error("timeout")));
  req.on("error", no);
  req.end(body);
});

export async function runHook({ stdin, env, file }) {
  try {
    if ((env.CLAUDE_CODE_ENTRYPOINT || "").startsWith("sdk")) return "";
    const { port, secret } = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!(await call(port, secret, "GET", "/ready", undefined, 300)).ready) return "";
    const { output } = await call(port, secret, "POST", "/prompt", JSON.stringify(JSON.parse(stdin))); // no timeout: Claude Code's hook timeout ends us
    return output ? JSON.stringify(output) : "";
  } catch { return ""; }
}

async function main() {
  let out = "";
  try {
    let stdin = "";
    for await (const c of process.stdin) stdin += c;
    out = await runHook({ stdin, env: process.env, file: path.join(os.homedir(), ".desk-deck", "hook.json") });
  } catch {}
  if (out) process.stdout.write(out, () => process.exit(0)); else process.exit(0);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main().catch(() => process.exit(0));
