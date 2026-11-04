// Claude Code PermissionRequest hook: ask the desk bridge, print its decision. Every failure prints nothing.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";

const mac = (secret, who, nonce) => crypto.createHmac("sha256", secret).update(who + ":" + nonce).digest("hex"); // the secret itself never goes on the wire

export const call = (port, secret, method, route, body, timeout) => new Promise((ok, no) => {
  const nonce = crypto.randomBytes(16).toString("hex");
  const req = http.request({ host: "127.0.0.1", port, path: route, method, headers: { "x-deck-nonce": nonce, "x-deck-auth": mac(secret, "client", nonce), "content-type": "application/json" }, timeout, agent: false }, res => { // agent: false, Node's default agent drops an idle socket after 5 s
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
    if (env.CLAUDE_CODE_ENTRYPOINT !== "claude-vscode") return ""; // the only host tested live
    const { port, secret } = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!(await call(port, secret, "GET", "/ready", undefined, 300)).ready) return "";
    const { output } = await call(port, secret, "POST", "/prompt", JSON.stringify(JSON.parse(stdin))); // no timeout: Claude Code's hook timeout ends us
    return output ? JSON.stringify(output) : "";
  } catch { return ""; }
}

const MARK = "deck-hook.mjs", INSTALL_TIMEOUT_SEC = 3600; // an hour away from the desk and the prompt is still on the deck
const ours = h => String(h?.command ?? "").includes(MARK);
const stamp = () => { const d = new Date(), z = n => String(n).padStart(2, "0"); return `${d.getFullYear()}${z(d.getMonth() + 1)}${z(d.getDate())}-${z(d.getHours())}${z(d.getMinutes())}${z(d.getSeconds())}`; };

function loadSettings(file) {
  let raw;
  try { raw = fs.readFileSync(file, "utf8"); } catch { throw new Error(`settings file not found: ${file}`); }
  try { return { raw, json: JSON.parse(raw) }; } catch { throw new Error(`settings file is not valid JSON, left untouched: ${file}`); }
}

function save(file, raw, json) {
  let bak = `${file}.bak-${stamp()}`;
  for (let i = 2; fs.existsSync(bak); i++) bak = `${file}.bak-${stamp()}-${i}`; // same-second changes never overwrite a backup
  fs.writeFileSync(bak, raw);
  fs.writeFileSync(file, JSON.stringify(json, null, 2) + "\n");
}

export function installHook(settingsPath, hookPath, timeoutSec) {
  const { raw, json } = loadSettings(settingsPath);
  const groups = ((json.hooks ??= {}).PermissionRequest ??= []);
  if (groups.some(g => g?.hooks?.some(ours))) return "already";
  groups.push({ matcher: "*", hooks: [{ type: "command", command: `node "${hookPath}"`, timeout: timeoutSec }] });
  save(settingsPath, raw, json);
  return "added";
}

export function uninstallHook(settingsPath) {
  const { raw, json } = loadSettings(settingsPath);
  const groups = json.hooks?.PermissionRequest;
  if (!Array.isArray(groups) || !groups.some(g => g?.hooks?.some(ours))) return "absent";
  const kept = groups.map(g => Array.isArray(g?.hooks) ? { ...g, hooks: g.hooks.filter(h => !ours(h)) } : g).filter(g => !Array.isArray(g?.hooks) || g.hooks.length);
  if (kept.length) json.hooks.PermissionRequest = kept; else delete json.hooks.PermissionRequest;
  save(settingsPath, raw, json);
  return "removed";
}

function cli(flag) {
  const settings = path.join(os.homedir(), ".claude", "settings.json");
  try {
    const r = flag === "--install" ? installHook(settings, fileURLToPath(import.meta.url).replace(/\\/g, "/"), INSTALL_TIMEOUT_SEC) : uninstallHook(settings);
    console.log(`${flag.slice(2)}: ${r} (${settings})`);
  } catch (e) { console.error(e.message); process.exit(1); }
}

async function main() {
  let out = "";
  try {
    let stdin = "";
    process.stdin.setEncoding("utf8");
    for await (const c of process.stdin) stdin += c;
    out = await runHook({ stdin, env: process.env, file: path.join(os.homedir(), ".desk-deck", "hook.json") });
  } catch {}
  if (out) process.stdout.write(out, () => process.exit(0)); else process.exit(0);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const flag = process.argv.slice(2).find(a => a === "--install" || a === "--uninstall");
  if (flag) cli(flag); else main().catch(() => process.exit(0));
}
