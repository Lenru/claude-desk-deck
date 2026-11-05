// `deck.mjs --wifi`: ask for the network and password, hand them to the running bridge, which owns the USB port.
import fs from "node:fs";
import { call } from "./deck-hook.mjs";

const LINES = {
  WRONG_PASSWORD: "wrong password",
  NO_NETWORK: "network not found",
  NO_USB: "the deck is not on USB: plug it into this PC and try again",
};

// `deck.mjs --tailscale`: the auth key from the clipboard (pasting into a hidden prompt fails in VS Code's terminal).
export async function runTailscale({ readKey, file, out }) {
  const key = String((await readKey()) ?? "").trim();
  if (!/^tskey-[A-Za-z0-9-]+$/.test(key)) { out("copy the key first (it starts with tskey-auth-), then run this again"); return 1; }
  let hook;
  try { hook = JSON.parse(fs.readFileSync(file, "utf8")); } catch { out("bridge not running"); return 1; }
  try {
    const { result } = await call(hook.port, hook.secret, "POST", "/tailscale", JSON.stringify({ authKey: key }), 15_000);
    if (result.ok) { out("saved: the deck joins Tailscale the next time it is away from home"); return 0; }
    out(result.state === "NO_USB" ? LINES.NO_USB
      : result.code === 400 ? "the deck refused the key (it must start with tskey-)"
      : result.code === 501 ? "this deck's firmware has no Tailscale: flash it first"
      : result.code === 0 ? "the deck did not answer: try again"
      : `the deck could not save it (${result.code})`);
  } catch (e) {
    out(e.code === "ECONNREFUSED" ? "bridge not running" : e.message === "rejected" ? "bridge rejected the request (restart the bridge: node deck.mjs)" : "could not reach the bridge");
  }
  return 1;
}

export async function runWifi({ ask, file, out }) {
  const ssid = await ask("Wi-Fi network name:", { hidden: false });
  const password = await ask("Password (not shown):", { hidden: true });
  if (Buffer.byteLength(ssid) > 32) { out("network name too long (max 32 bytes)"); return 1; }
  if (Buffer.byteLength(password) > 64) { out("password too long (max 64 bytes)"); return 1; }
  let hook;
  try { hook = JSON.parse(fs.readFileSync(file, "utf8")); } catch { out("bridge not running"); return 1; }
  try {
    const { result } = await call(hook.port, hook.secret, "POST", "/wifi", JSON.stringify({ ssid, password }), 45_000);
    if (result.ok && result.state === "CONNECTED") { out(`joined ${ssid} (${result.ip})`); return 0; }
    out(LINES[result.state] ?? `could not join: ${result.state}`);
  } catch (e) {
    out(e.code === "ECONNREFUSED" ? "bridge not running" : e.message === "rejected" ? "bridge rejected the request (restart the bridge: node deck.mjs)" : `could not join: ${e.message}`);
  }
  return 1;
}

// Raw mode on a TTY so the password never echoes; a pipe reads lines from one shared buffer so it can be scripted.
export function ttyAsk(stdin = process.stdin, stdout = process.stdout) {
  let buf = "", ended = false, wake = null;
  if (!stdin.isTTY) {
    stdin.setEncoding("utf8");
    stdin.on("data", d => { buf += d; wake?.(); });
    stdin.on("end", () => { ended = true; wake?.(); });
  }
  const line = () => new Promise((ok, no) => {
    const check = () => {
      const i = buf.indexOf("\n");
      if (i >= 0) { const l = buf.slice(0, i).replace(/\r$/, ""); buf = buf.slice(i + 1); wake = null; return ok(l); }
      if (ended && buf) { const l = buf.replace(/\r$/, ""); buf = ""; wake = null; return ok(l); } // last line without a newline
      if (ended) { wake = null; return no(new Error("input ended")); }
      wake = check;
    };
    check();
  });
  return (question, { hidden }) => {
    stdout.write(question + " ");
    if (!stdin.isTTY) return line();
    return new Promise((ok, no) => {
      let typed = "";
      stdin.setRawMode(true); stdin.setEncoding("utf8"); stdin.resume();
      const done = () => { stdin.off("data", onKey); stdin.setRawMode(false); stdin.pause(); stdout.write("\n"); };
      const onKey = d => {
        for (const ch of d) {
          if (ch === "\r" || ch === "\n") { done(); return ok(typed); }
          if (ch === "\x03") { done(); return no(new Error("aborted")); }
          if (ch === "\x7f" || ch === "\b") typed = typed.slice(0, -1);
          else { typed += ch; if (!hidden) stdout.write(ch); }
        }
      };
      stdin.on("data", onKey);
    });
  };
}
