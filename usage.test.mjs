import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseUsage, usageChat, startUsage } from "./usage.mjs";

const NOW = Date.parse("2026-11-04T09:00:00Z");
const reply = (five, week) => ({
  five_hour: five == null ? null : { utilization: five, resets_at: "2026-11-04T12:49:59.73+00:00" },
  seven_day: week == null ? null : { utilization: week, resets_at: "2026-11-09T22:59:59.73+00:00" },
});
const acct = { name: "Work", dir: ".claude-work", hat: { shape: "headphones", color: "sky" } };

test("parseUsage: the 5-hour and weekly percentages and resets; a missing window is null", () => {
  assert.deepEqual(parseUsage(reply(42, 61)), {
    five: { pct: 42, resetsMs: Date.parse("2026-11-04T12:49:59.73Z") },
    week: { pct: 61, resetsMs: Date.parse("2026-11-09T22:59:59.73Z") },
  });
  assert.deepEqual(parseUsage(reply(null, 5)).five, null);
  assert.equal(parseUsage({ error: { type: "rate_limit_error" } }), null);
  assert.equal(parseUsage(null), null);
});

test("usageChat: awake with room, alert from 80%, both numbers, a bar at the fuller limit", () => {
  const c = usageChat(acct, parseUsage(reply(42, 61)), NOW, NOW, "America/New_York");
  assert.equal(c.id, "usage-work");
  assert.equal(c.title, "Usage · Work");
  assert.equal(c.status, "running");
  assert.equal(c.detail, "5h 42% · wk 61%");
  assert.deepEqual(c.context, { used: 61, window: 100 });
  assert.equal(c.unseen, false);
  assert.deepEqual(c.hat, acct.hat);
  assert.equal(c.lastPrompt, "5h resets 7:49 AM · week resets Mon 5:59 PM · checked 4:00 AM");
  assert.equal(usageChat(acct, parseUsage(reply(80, 10)), NOW, NOW).status, "error");
  const p = usageChat({ name: "Personal", dir: ".claude" }, parseUsage(reply(1, 2)), NOW, NOW);
  assert.equal(p.id, "usage-claude");
  assert.equal(p.hat, null);
});

test("usageChat: a 5-hour window that already reset reads 0%, not the old number", () => {
  const c = usageChat(acct, parseUsage(reply(100, 18)), NOW, Date.parse("2026-11-04T13:00:00Z"), "America/New_York");
  assert.equal(c.detail, "5h 0% · wk 18%");
  assert.equal(c.unseen, false);
});

function home(accounts) {
  const h = fs.mkdtempSync(path.join(os.tmpdir(), "deckusage-"));
  for (const [dir, expiresAt] of accounts) {
    fs.mkdirSync(path.join(h, dir));
    fs.writeFileSync(path.join(h, dir, ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: "tok-" + dir, expiresAt } }));
  }
  return h;
}

test("startUsage: asks once per account with the saved login, keeps the last numbers on a 429, never asks with an expired login", async () => {
  const h = home([[".claude", NOW + 3600_000], [".claude-work", NOW - 1]]);
  const asked = [];
  let answer = { status: 200, body: reply(10, 20) };
  const fetchFn = async (url, opt) => (asked.push([url, opt.headers.Authorization]), { status: answer.status, json: async () => answer.body });
  const u = startUsage({ accounts: [{ name: "Personal", dir: ".claude" }, acct], home: h, fetchFn, now: () => NOW, intervalMs: 0 });
  await u.poll();
  assert.deepEqual(asked, [["https://api.anthropic.com/api/oauth/usage", "Bearer tok-.claude"]]);
  assert.deepEqual(u.list().map(c => c.detail), ["5h 10% · wk 20%", "checking…"]);
  answer = { status: 429, body: { error: { type: "rate_limit_error" } } };
  await u.poll();
  assert.deepEqual(u.list().map(c => c.detail), ["5h 10% · wk 20%", "checking…"]);
  u.stop();
  fs.rmSync(h, { recursive: true, force: true });
});

test("startUsage: an account with no numbers yet keeps its spot with a checking tile, never a throw", async () => {
  const h = home([[".claude", NOW + 3600_000]]);
  const u = startUsage({ accounts: [{ name: "Personal", dir: ".claude" }, acct], home: h, fetchFn: async () => { throw new Error("offline"); }, now: () => NOW, intervalMs: 0 });
  await u.poll();
  assert.deepEqual(u.list().map(c => [c.id, c.detail, c.pinned, c.context.used]), [["usage-claude", "checking…", true, 0], ["usage-work", "checking…", true, 0]]);
  u.stop();
  fs.rmSync(h, { recursive: true, force: true });
});

const wm = { name: "WM", dir: ".claude", cache: ".claude.json" };
const withCache = (h, fetchedAtMs, utilization) => fs.writeFileSync(path.join(h, ".claude.json"), JSON.stringify({ other: "x", cachedUsageUtilization: { fetchedAtMs, utilization } }));

test("startUsage: Claude Code's saved copy is used first; no request while it is fresh", async () => {
  const h = home([[".claude", NOW + 3600_000]]);
  withCache(h, NOW - 60_000, reply(3, 52));
  let asked = 0;
  const u = startUsage({ accounts: [wm], home: h, fetchFn: async () => (asked++, { status: 200, json: async () => reply(9, 9) }), now: () => NOW, intervalMs: 0 });
  await u.poll();
  assert.equal(asked, 0);
  assert.deepEqual(u.list().map(c => c.detail), ["5h 3% · wk 52%"]);
  withCache(h, NOW - 10 * 60_000, reply(3, 52)); // stale now: ask
  const v = startUsage({ accounts: [wm], home: h, fetchFn: async () => (asked++, { status: 200, json: async () => reply(9, 9) }), now: () => NOW, intervalMs: 0 });
  await v.poll();
  assert.equal(asked, 1);
  assert.deepEqual(v.list().map(c => c.detail), ["5h 9% · wk 9%"]);
  fs.rmSync(h, { recursive: true, force: true });
});

test("startUsage: a restart keeps the last good numbers, not Claude Code's older saved copy", async () => {
  const h = home([[".claude", NOW + 3600_000]]);
  withCache(h, NOW - 38 * 3600_000, reply(0, 52)); // Claude Code's copy, 38 hours old
  const ok = startUsage({ accounts: [wm], home: h, fetchFn: async () => ({ status: 200, json: async () => reply(30, 61) }), now: () => NOW, intervalMs: 0 });
  await ok.poll();
  assert.deepEqual(ok.list().map(c => c.detail), ["5h 30% · wk 61%"]);
  const rateLimited = async () => ({ status: 429, headers: new Headers({ "retry-after": "600" }), json: async () => ({}) });
  const again = startUsage({ accounts: [wm], home: h, fetchFn: rateLimited, now: () => NOW + 60_000, intervalMs: 0 }); // the bridge restarted
  await again.poll();
  assert.deepEqual(again.list().map(c => c.detail), ["5h 30% · wk 61%"]);
  assert.equal(again.list()[0].updatedAtMs, NOW); // and it says when they are from
  const saved = fs.readFileSync(path.join(h, ".desk-deck", "usage-last.json"), "utf8");
  assert.ok(!saved.includes("tok-")); // numbers only, never the login
  fs.rmSync(h, { recursive: true, force: true });
});

test("startUsage: a 429's retry-after is honoured before asking again", async () => {
  const h = home([[".claude", NOW + 3600_000]]);
  let t = NOW, asked = 0;
  const fetchFn = async () => (asked++, { status: 429, headers: new Headers({ "retry-after": "347" }), json: async () => ({}) });
  const u = startUsage({ accounts: [wm], home: h, fetchFn, now: () => t, intervalMs: 0 });
  await u.poll();
  t += 300_000; await u.poll();   // the old 5-minute poll: too early, no request
  assert.equal(asked, 1);
  t += 60_000; await u.poll();    // past 347 s
  assert.equal(asked, 2);
  fs.rmSync(h, { recursive: true, force: true });
});

test("usageChat: a full limit sleeps and says when it wakes; never hungry", () => {
  const five = usageChat(acct, parseUsage(reply(100, 18)), NOW, NOW, "America/New_York");
  assert.deepEqual([five.status, five.unseen, five.detail], ["idle", false, "back at 7:49 AM"]);
  const week = usageChat(acct, parseUsage(reply(40, 100)), NOW, NOW, "America/New_York");
  assert.deepEqual([week.status, week.detail], ["idle", "back Mon 5:59 PM"]);
  assert.equal(usageChat(acct, parseUsage(reply(100, 18)), NOW, Date.parse("2026-11-04T13:00:00Z")).status, "running"); // it reset
});
