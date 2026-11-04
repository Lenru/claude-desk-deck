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

test("usageChat: a tile with both numbers, a bar at the fuller limit, striped at 80%", () => {
  const c = usageChat(acct, parseUsage(reply(42, 61)), NOW, NOW, "America/New_York");
  assert.equal(c.id, "usage-work");
  assert.equal(c.title, "Usage · Work");
  assert.equal(c.status, "idle");
  assert.equal(c.detail, "5h 42% · wk 61%");
  assert.deepEqual(c.context, { used: 61, window: 100 });
  assert.equal(c.unseen, false);
  assert.deepEqual(c.hat, acct.hat);
  assert.equal(c.lastPrompt, "5h resets 7:49 AM · week resets Mon 5:59 PM · checked 4:00 AM");
  assert.equal(usageChat(acct, parseUsage(reply(80, 10)), NOW, NOW).unseen, true);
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
