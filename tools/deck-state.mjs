// Writes what the bridge would show right now (your chats, in the bridge's order, plus
// usage tiles) as an agents-deck State JSON, for the firmware's host renderer:
//   node tools/deck-state.mjs out/state.json [--sample-usage]
//   bash tools/render.sh does both and writes PNGs to out/t4s3/
// --sample-usage skips the network and uses made-up numbers (one tile at 85%).
import fs from "node:fs";
import path from "node:path";
import { readChats } from "../chats.mjs";
import { withPending } from "../deck.mjs";
import { startUsage, usageChat, ACCOUNTS } from "../usage.mjs";

const out = process.argv[2] ?? "out/state.json";
const iso = ms => new Date(ms || Date.now()).toISOString();
const KIND = { 1: "permission", 2: "question", 3: "input" };

let usage;
if (process.argv.includes("--sample-usage")) {
  const at = Date.now(), w = (pct, h) => ({ pct, resetsMs: at + h * 3600_000 });
  usage = [usageChat(ACCOUNTS[0], { five: w(42, 3), week: w(61, 90) }, at), usageChat(ACCOUNTS[1], { five: w(85, 2), week: w(18, 120) }, at)];
} else {
  const u = startUsage({ intervalMs: 0 });
  await u.poll();
  usage = u.list();
}

const agents = withPending([...usage, ...readChats()], []).map((c, slot) => ({
  id: c.id, slot, title: c.title, aiTitle: c.title, tool: "claude", status: c.status,
  statusSince: iso(c.statusSinceMs), cwd: c.cwd, folder: c.folder, model: c.model, modelLabel: c.modelLabel,
  activity: c.tool || c.detail ? { tool: c.tool, detail: c.detail } : null,
  lastPrompt: c.lastPrompt,
  waiting: c.prompt ? { id: c.prompt.id, kind: KIND[c.prompt.kind] ?? "input", title: c.prompt.title, detail: c.prompt.detail, context: c.prompt.context, options: c.prompt.options }
    : c.question ? { id: "q", kind: "question", title: c.question.title, detail: c.question.detail, context: "", options: c.question.options.map((label, i) => ({ key: String(i + 1), label })) }
    : null,
  context: c.context?.used ? c.context : null, unseen: !!c.unseen,
  hat: c.hat ? { ...c.hat, auto: true } : undefined,
  startedAt: iso(c.startedAtMs), updatedAt: iso(c.updatedAtMs),
}));
fs.mkdirSync(path.dirname(out), { recursive: true });
fs.writeFileSync(out, JSON.stringify({ server: { name: "pc", version: "desk-deck", time: iso() }, agents }, null, 2));
console.log(`${agents.length} agents -> ${out}: ${agents.slice(0, 6).map(a => a.title).join(" | ")}`);
