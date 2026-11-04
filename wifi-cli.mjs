// `deck.mjs --wifi`: ask for the network and password, hand them to the running bridge, which owns the USB port.
import fs from "node:fs";
import { call } from "./deck-hook.mjs";

const LINES = {
  WRONG_PASSWORD: "wrong password",
  NO_NETWORK: "network not found",
  NO_USB: "the deck is not on USB: plug it into this PC and try again",
};

export async function runWifi({ ask, file, out }) {
  const ssid = await ask("Wi-Fi network name:", { hidden: false });
  const password = await ask("Password (not shown):", { hidden: true });
  let hook;
  try { hook = JSON.parse(fs.readFileSync(file, "utf8")); } catch { out("bridge not running"); return 1; }
  try {
    const { result } = await call(hook.port, hook.secret, "POST", "/wifi", JSON.stringify({ ssid, password }), 45_000);
    if (result.ok && result.state === "CONNECTED") { out(`joined ${ssid} (${result.ip})`); return 0; }
    out(LINES[result.state] ?? `could not join: ${result.state}`);
  } catch (e) {
    out(e.code === "ECONNREFUSED" ? "bridge not running" : `could not join: ${e.message}`);
  }
  return 1;
}

// Raw mode on a TTY so the password never echoes; a pipe just reads a line so it can be scripted.
export function ttyAsk(stdin = process.stdin, stdout = process.stdout) {
  return (question, { hidden }) => new Promise((ok, no) => {
    stdout.write(question + " ");
    let buf = "";
    if (!stdin.isTTY) {
      stdin.setEncoding("utf8");
      const onLine = d => { buf += d; const i = buf.indexOf("\n"); if (i >= 0) { stdin.off("data", onLine); stdin.pause(); ok(buf.slice(0, i).replace(/\r$/, "")); } };
      return void stdin.on("data", onLine).resume();
    }
    stdin.setRawMode(true); stdin.setEncoding("utf8"); stdin.resume();
    const done = () => { stdin.off("data", onKey); stdin.setRawMode(false); stdin.pause(); stdout.write("\n"); };
    const onKey = d => {
      for (const ch of d) {
        if (ch === "\r" || ch === "\n") { done(); return ok(buf); }
        if (ch === "\x03") { done(); return no(new Error("aborted")); }
        if (ch === "\x7f" || ch === "\b") buf = buf.slice(0, -1);
        else { buf += ch; if (!hidden) stdout.write(ch); }
      }
    };
    stdin.on("data", onKey);
  });
}
