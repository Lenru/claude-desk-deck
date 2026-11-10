// Critter looks: a body colour and an exact hat colour per tab-name group or per chat, from
// the hub's deck_looks_read RPC. Cached on disk so the deck keeps its looks offline. With no
// ~/.desk-deck/looks.json nothing changes: chats.mjs's BRANDS hats stay.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const HAT_COLORS = {
  teal: "#4FB3A6", blue: "#6F8FD8", yellow: "#E8B94A", green: "#6DBE6A", purple: "#A68BD8", pink: "#E58BB0",
  sky: "#5EC4D6", ink: "#E8E4DC", red: "#C42020",
};
export const HAT_SHAPES = ["hard hat", "cap", "beanie", "helmet", "wizard", "beret", "chef", "crown", "headphones", "propeller", "top hat", "cowboy", "bandana"];

const HEX = /^#[0-9a-fA-F]{6}$/;
const rgb = h => [1, 3, 5].map(i => parseInt(h.slice(i, i + 2), 16));

export function nearestHatColor(hex) {
  const [r, g, b] = rgb(hex);
  let best, bestD = Infinity;
  for (const [name, c] of Object.entries(HAT_COLORS)) {
    const [r2, g2, b2] = rgb(c), d = (r - r2) ** 2 + (g - g2) ** 2 + (b - b2) ** 2;
    if (d < bestD) { best = name; bestD = d; }
  }
  return best;
}

// 0x1000000 | 0xRRGGBB, 0 = not set
export const wire = hex => (hex ? 0x1000000 | parseInt(hex.slice(1), 16) : 0);

export function lookFor(title, sessionId, rows) {
  const prefix = (title ?? "").split(/\s*·\s*/)[0].trim().toLowerCase();
  // chat row, then the base row (the matched group, else the other row, never both): each field takes the first valid value
  const chain = [
    rows.find(r => r.kind === "chat" && r.match === sessionId),
    rows.find(r => r.kind === "group" && (r.match ?? "").toLowerCase() === prefix) ?? rows.find(r => r.kind === "other"),
  ].filter(Boolean);
  const first = (key, ok) => chain.map(r => r[key]).find(ok) ?? null;
  const isColor = v => typeof v === "string" && HEX.test(v);
  const body = first("body", isColor);
  const hatShape = first("hat_shape", v => v === "none" || HAT_SHAPES.includes(v));
  const hatColor = first("hat_color", isColor) ?? HAT_COLORS.ink;
  const hat = !hatShape || hatShape === "none" ? null : { shape: hatShape, color: nearestHatColor(hatColor), rgb: hatColor };
  return { body, hat };
}

export function applyLooks(chat, rows) {
  if (!rows?.length) return chat;
  const { body, hat } = lookFor(chat.title, chat.sessionId, rows);
  return { ...chat, hat, body };
}

export function startLooks({ dir = path.join(os.homedir(), ".desk-deck"), intervalMs = 15000, fetch = globalThis.fetch, onChange = () => {}, log = console.log } = {}) {
  let rows = null, timer = null, failed = false, busy = false, cfg = null;
  try { cfg = JSON.parse(fs.readFileSync(path.join(dir, "looks.json"), "utf8")); } catch {}
  const cache = path.join(dir, "looks-cache.json");
  const api = { rows: () => rows, poll: async () => {}, stop: () => clearInterval(timer) };
  if (!cfg?.url) { log("looks: not set up (no ~/.desk-deck/looks.json)"); return api; }
  try { const c = JSON.parse(fs.readFileSync(cache, "utf8")); if (Array.isArray(c)) rows = c; } catch {}

  const fail = why => { if (!failed) log(`looks: fetch failed (${why})`); failed = true; };
  api.poll = async () => {
    if (busy) return; // polls never overlap, so an older answer cannot overwrite a newer one
    busy = true;
    try {
      const res = await fetch(`${cfg.url}/rest/v1/rpc/deck_looks_read`, {
        method: "POST",
        headers: { apikey: cfg.key, Authorization: `Bearer ${cfg.key}`, "Content-Type": "application/json", "Content-Profile": "hub" },
        body: JSON.stringify({ p_token: cfg.token }),
        signal: AbortSignal.timeout(10000), // under the 15 s poll; the PC's connection blips past 4 s when it is busy
      });
      const data = res.status === 200 ? await res.json() : null;
      // the RPC answers 200 [] to a wrong token and a real read is never empty
      if (!Array.isArray(data)) return fail(res.status);
      if (!data.length) return fail("empty");
      failed = false;
      if (JSON.stringify(data) === JSON.stringify(rows)) return;
      rows = data;
      try { fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(cache, JSON.stringify(data)); } catch {}
      onChange();
    } catch (e) { fail(e?.name ?? "error"); } finally { busy = false; }
  };
  if (intervalMs > 0) { timer = setInterval(api.poll, intervalMs); timer.unref?.(); }
  return api;
}
