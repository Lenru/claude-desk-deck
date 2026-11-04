// Claude subscription usage (5-hour and weekly limits), one deck tile per account.
// Reads each account's saved login and asks the endpoint Claude Code's /usage uses.
// The token is read, sent to Anthropic and dropped: never stored, logged, sent to the
// board or refreshed (refreshing could sign Claude Code out). An expired login, a 429
// or no network keeps the last numbers.
// shortcut: /api/oauth/usage is Anthropic's internal endpoint, not a published API; if it
// changes, the tiles freeze on their last numbers until this file is updated.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const URL = "https://api.anthropic.com/api/oauth/usage";
// Order is the deck's: the first row, WM on the left, Work on the right (Noah, 2026-11-04).
export const ACCOUNTS = [
  { name: "WM", dir: ".claude", hat: { shape: "top hat", color: "sky" } },
  { name: "Work", dir: ".claude-work", hat: { shape: "headphones", color: "sky" } },
];
const WARN_PCT = 80; // Noah, 2026-11-04: the tile turns striped from here

const win = w => (w && typeof w.utilization === "number" ? { pct: Math.round(w.utilization), resetsMs: Date.parse(w.resets_at) } : null);
export function parseUsage(j) {
  if (!j || (!("five_hour" in j) && !("seven_day" in j))) return null;
  return { five: win(j.five_hour), week: win(j.seven_day) };
}

export function usageChat(acct, u, fetchedMs, now = Date.now(), timeZone) {
  u ??= { five: null, week: null };
  const pct = w => (!w || w.resetsMs <= now ? 0 : w.pct); // a window that reset is empty, whatever we last heard
  const five = pct(u.five), week = pct(u.week), top = Math.max(five, week);
  const t = (ms, weekday) => new Date(ms).toLocaleString("en-US", { timeZone, hour: "numeric", minute: "2-digit", ...(weekday && { weekday: "short" }) });
  const resets = [u.five && u.five.resetsMs > now && `5h resets ${t(u.five.resetsMs)}`, u.week && u.week.resetsMs > now && `week resets ${t(u.week.resetsMs, true)}`];
  return {
    id: "usage-" + (acct.dir.replace(/^\.claude-?/, "") || "claude"),
    title: `Usage · ${acct.name}`,
    status: "idle",
    pinned: true, // sits right under the chats that need you
    statusSinceMs: fetchedMs,
    unseen: top >= WARN_PCT,
    tool: "",
    detail: fetchedMs ? `5h ${five}% · wk ${week}%` : "checking…", // no numbers yet: the tile still holds its spot
    question: null,
    cwd: "", folder: "", model: "", modelLabel: "",
    context: { used: top, window: 100 },
    lastPrompt: fetchedMs ? [...resets.filter(Boolean), `checked ${t(fetchedMs)}`].join(" · ") : "waiting for Anthropic's numbers",
    hat: acct.hat ?? null,
    startedAtMs: 0,
    updatedAtMs: fetchedMs,
  };
}

export function startUsage({ accounts = ACCOUNTS, home = os.homedir(), fetchFn = fetch, now = Date.now, intervalMs = 5 * 60_000, onChange = () => {}, log = () => {} } = {}) {
  const last = new Map(); // account dir -> { u, at }
  const heard = new Map(); // account dir -> last outcome, logged when it changes
  const note = (acct, what) => { if (heard.get(acct.dir) !== what) log("usage", acct.name, what); heard.set(acct.dir, what); };
  async function one(acct) {
    let o;
    try { o = JSON.parse(fs.readFileSync(path.join(home, acct.dir, ".credentials.json"), "utf8")).claudeAiOauth; } catch { return false; }
    if (!o?.accessToken || !(o.expiresAt > now())) return note(acct, "login expired, waiting for Claude Code to renew it"), false;
    try {
      const r = await fetchFn(URL, { headers: { Authorization: "Bearer " + o.accessToken, "anthropic-beta": "oauth-2025-04-20" }, signal: AbortSignal.timeout(10_000) });
      const u = r.status === 200 ? parseUsage(await r.json()) : null;
      note(acct, u ? "ok" : `HTTP ${r.status}`);
      if (!u) return false;
      last.set(acct.dir, { u, at: now() });
      return true;
    } catch (e) { note(acct, "failed: " + e.message); return false; }
  }
  const poll = async () => { if ((await Promise.all(accounts.map(one))).some(Boolean)) onChange(); };
  const timer = intervalMs ? setInterval(poll, intervalMs) : null;
  return {
    poll,
    list: () => accounts.map(a => usageChat(a, last.get(a.dir)?.u, last.get(a.dir)?.at ?? 0, now())),
    stop: () => timer && clearInterval(timer),
  };
}
