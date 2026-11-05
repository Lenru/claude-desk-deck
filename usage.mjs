// Claude subscription usage (5-hour and weekly limits), one deck tile per account.
// First Claude Code's own saved copy (cachedUsageUtilization in the account's .claude.json,
// free); when that is over 5 minutes old, the account's saved login asks the endpoint
// Claude Code's /usage uses, honouring a 429's retry-after (Claude Code polls it too).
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
  { name: "WM", dir: ".claude", cache: ".claude.json", hat: { shape: "top hat", color: "sky" } },
  { name: "Work", dir: ".claude-work", cache: ".claude-work/.claude.json", hat: { shape: "headphones", color: "sky" } },
];
const FRESH_MS = 5 * 60_000; // numbers younger than this are not worth a request
// The critter tells the account's state (Noah, 2026-11-04): awake with room, alert from
// 80%, asleep at a full limit (it cannot work), with when it wakes.
const WARN_PCT = 80;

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
    status: !fetchedMs || top >= 100 ? "idle" : top >= WARN_PCT ? "error" : "running",
    pinned: true, // the first row, never moving
    statusSinceMs: fetchedMs,
    unseen: false,
    tool: "",
    detail: !fetchedMs ? "checking…" // no numbers yet: the tile still holds its spot
      : five >= 100 ? `back at ${t(u.five.resetsMs)}` // asleep says "full"; 16 characters fit
      : week >= 100 ? `back ${t(u.week.resetsMs, true)}`
      : `5h ${five}% · wk ${week}%`,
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
  // The last good numbers survive a restart: without them a restart fell back to Claude Code's saved copy,
  // which the VS Code extension rarely refreshes (38 hours old on 2026-11-05) while the endpoint answered 429.
  const saved = path.join(home, ".desk-deck", "usage-last.json");
  try { for (const [dir, v] of Object.entries(JSON.parse(fs.readFileSync(saved, "utf8")))) if (v?.at > 0 && v.u) last.set(dir, v); } catch {}
  const save = () => { try { fs.mkdirSync(path.dirname(saved), { recursive: true }); fs.writeFileSync(saved, JSON.stringify(Object.fromEntries(last))); } catch {} };
  const heard = new Map(); // account dir -> last outcome, logged when it changes
  const note = (acct, what) => { if (heard.get(acct.dir) !== what) log("usage", acct.name, what); heard.set(acct.dir, what); };
  const waitUntil = new Map(); // account dir -> no request before this (a 429's retry-after)
  function fromCache(acct) {
    try {
      const c = JSON.parse(fs.readFileSync(path.join(home, acct.cache), "utf8")).cachedUsageUtilization;
      const u = parseUsage(c?.utilization);
      if (!u || !(c.fetchedAtMs > (last.get(acct.dir)?.at ?? 0))) return false;
      last.set(acct.dir, { u, at: c.fetchedAtMs });
      return true;
    } catch { return false; }
  }
  async function one(acct) {
    const cached = acct.cache ? fromCache(acct) : false;
    if (now() - (last.get(acct.dir)?.at ?? 0) < FRESH_MS || now() < (waitUntil.get(acct.dir) ?? 0)) return cached;
    let o;
    try { o = JSON.parse(fs.readFileSync(path.join(home, acct.dir, ".credentials.json"), "utf8")).claudeAiOauth; } catch { return cached; }
    if (!o?.accessToken || !(o.expiresAt > now())) return note(acct, "login expired, waiting for Claude Code to renew it"), cached;
    try {
      const r = await fetchFn(URL, { headers: { Authorization: "Bearer " + o.accessToken, "anthropic-beta": "oauth-2025-04-20" }, signal: AbortSignal.timeout(10_000) });
      const u = r.status === 200 ? parseUsage(await r.json()) : null;
      note(acct, u ? "ok" : `HTTP ${r.status}`);
      const ra = Number(r.headers?.get?.("retry-after"));
      if (r.status === 429) waitUntil.set(acct.dir, now() + (ra > 0 ? ra * 1000 : FRESH_MS) + 5_000);
      if (!u) return cached;
      last.set(acct.dir, { u, at: now() });
      save();
      return true;
    } catch (e) { note(acct, "failed: " + e.message); return cached; }
  }
  const poll = async () => { if ((await Promise.all(accounts.map(one))).some(Boolean)) onChange(); };
  const timer = intervalMs ? setInterval(poll, intervalMs) : null;
  return {
    poll,
    list: () => accounts.map(a => usageChat(a, last.get(a.dir)?.u, last.get(a.dir)?.at ?? 0, now())),
    stop: () => timer && clearInterval(timer),
  };
}
