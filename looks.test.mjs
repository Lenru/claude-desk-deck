import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { nearestHatColor, wire, lookFor, applyLooks, startLooks } from "./looks.mjs";

const g = (match, hat_shape, hat_color) => ({ kind: "group", match, body: null, hat_shape, hat_color });
const seed = [
  g("Acme", "beanie", "#4FB3A6"), g("Globex", "cap", "#A68BD8"), g("WM", "crown", "#C42020"),
  g("OS", "wizard", "#A68BD8"), g("Personal", "propeller", "#E58BB0"),
  { kind: "other", match: "", body: null, hat_shape: null, hat_color: null },
];
const acmeHat = { shape: "beanie", color: "teal", rgb: "#4FB3A6" };
const none = { body: null, hat: null };

test("nearestHatColor and wire", () => {
  assert.equal(nearestHatColor("#4FB3A6"), "teal");
  assert.equal(nearestHatColor("#A68BD9"), "purple");
  assert.equal(nearestHatColor("#FFFFFF"), "ink");
  assert.equal(wire(null), 0);
  assert.equal(wire("#000000"), 0x1000000);
  assert.equal(wire("#FF4C00"), 0x1FF4C00);
});

test("lookFor resolves group, chat and other rows", () => {
  assert.deepEqual(lookFor("Acme · weekly", "s1", seed), { body: null, hat: acmeHat });
  assert.deepEqual(lookFor("acme · x", "s1", seed), { body: null, hat: acmeHat });
  const chat = { kind: "chat", match: "s1", body: "#FFFFFF", hat_shape: null, hat_color: null };
  assert.deepEqual(lookFor("Acme · weekly", "s1", [...seed, chat]), { body: "#FFFFFF", hat: acmeHat });
  const bare = { ...chat, body: null, hat_shape: "none" };
  assert.deepEqual(lookFor("Acme · weekly", "s1", [...seed, bare]), none);
  assert.deepEqual(lookFor("random chat", "s9", seed), none);
  assert.deepEqual(lookFor("", "s9", seed), none);
  assert.deepEqual(lookFor("random chat", "s9", seed.slice(0, 5)), none);
  const other = { kind: "other", match: "", body: "#112233", hat_shape: "cap", hat_color: null };
  const rows = [...seed.slice(0, 5), other];
  assert.deepEqual(lookFor("random", "s9", rows), { body: "#112233", hat: { shape: "cap", color: "ink", rgb: "#E8E4DC" } });
  assert.deepEqual(lookFor("", "s9", rows), lookFor("random", "s9", rows));
});

test("invalid values count as null and fall through", () => {
  const rows = [
    { kind: "group", match: "Acme", body: "orange", hat_shape: "sombrero", hat_color: "#4FB3A6" },
    { kind: "other", match: "", body: null, hat_shape: "crown", hat_color: null },
  ];
  assert.deepEqual(lookFor("Acme · x", "s", rows), none);
});

test("the other row never repaints a grouped chat", () => {
  const rows = [...seed.slice(0, 5), { kind: "other", match: "", body: "#FFFFFF", hat_shape: "crown", hat_color: null }];
  assert.deepEqual(lookFor("Acme · x", "s", rows), { body: null, hat: acmeHat });
  assert.equal(lookFor("random", "s", rows).body, "#FFFFFF");
});

test("a deleted group row falls to the other row", () => {
  const other = { kind: "other", match: "", body: "#000000", hat_shape: "chef", hat_color: "#FFFFFF" };
  const rows = [...seed.filter(r => r.match !== "Acme" && r.kind !== "other"), other];
  assert.deepEqual(lookFor("Acme · x", "s", rows), { body: "#000000", hat: { shape: "chef", color: "ink", rgb: "#FFFFFF" } });
});

test("applyLooks", () => {
  const c = { title: "Globex · x", sessionId: "s", hat: null };
  assert.equal(applyLooks(c, null), c);
  assert.equal(applyLooks(c, []), c);
  assert.deepEqual(applyLooks(c, seed).hat, { shape: "cap", color: "purple", rgb: "#A68BD8" });
});

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "looks-"));

test("startLooks without looks.json never polls", async () => {
  let calls = 0;
  const lines = [];
  const l = startLooks({ dir: tmp(), intervalMs: 0, fetch: async () => { calls++; }, log: m => lines.push(m) });
  await l.poll();
  assert.equal(l.rows(), null);
  assert.equal(calls, 0);
  assert.equal(lines.length, 1);
});

test("startLooks fetches, caches, notifies once, survives failures", async () => {
  const dir = tmp(), token = "sekret-token";
  fs.writeFileSync(path.join(dir, "looks.json"), JSON.stringify({ url: "https://x.test", key: "k", token }));
  let changes = 0, req;
  const lines = [];
  let f = async (u, o) => { req = { u, o }; return { status: 200, json: async () => seed }; };
  const l = startLooks({ dir, intervalMs: 0, fetch: (u, o) => f(u, o), onChange: () => changes++, log: m => lines.push(m) });
  await l.poll(); await l.poll();
  assert.deepEqual(l.rows(), seed);
  assert.equal(changes, 1);
  assert.equal(req.u, "https://x.test/rest/v1/rpc/deck_looks_read");
  assert.equal(req.o.headers["Content-Profile"], "hub");
  assert.equal(req.o.body, JSON.stringify({ p_token: token }));
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, "looks-cache.json"), "utf8")), seed);
  f = async () => ({ status: 500, json: async () => null });
  await l.poll(); await l.poll();
  assert.deepEqual(l.rows(), seed);
  assert.equal(lines.length, 1);
  assert.match(lines[0], /500/);
  assert.ok(!lines.join().includes(token));
  f = async () => ({ status: 200, json: async () => seed });
  await l.poll(); // success ends the failure streak
  f = async () => ({ status: 200, json: async () => [] });
  await l.poll(); await l.poll();
  assert.deepEqual(l.rows(), seed);
  assert.equal(changes, 1);
  assert.equal(lines.length, 2);
  assert.match(lines[1], /empty/);
  assert.ok(!lines.join().includes(token));
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, "looks-cache.json"), "utf8")), seed);
  const offline = startLooks({ dir, intervalMs: 0, fetch: async () => { throw new TypeError("down"); }, log: () => {} });
  await offline.poll();
  assert.deepEqual(offline.rows(), seed);
});

test("a hung fetch is aborted, logs once, keeps rows; overlapping polls are skipped", async () => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, "looks.json"), JSON.stringify({ url: "https://x.test", key: "k", token: "t" }));
  fs.writeFileSync(path.join(dir, "looks-cache.json"), JSON.stringify(seed));
  let calls = 0;
  const lines = [];
  const hang = (u, o) => { calls++; return new Promise((_, rej) => o.signal.addEventListener("abort", () => rej(o.signal.reason))); };
  const l = startLooks({ dir, intervalMs: 0, fetch: hang, log: m => lines.push(m) });
  const first = l.poll();
  await l.poll(); // first is still pending: returns at once
  assert.equal(calls, 1);
  await first;
  assert.equal(lines.length, 1);
  assert.match(lines[0], /TimeoutError/);
  assert.deepEqual(l.rows(), seed);
});
