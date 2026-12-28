// Builds link.proto, the Deck Link v1 schema the bridge speaks. Runs on `npm install`.
//
// agents-deck (github.com/brushknight/agents-deck) has no license file, so its schema is not
// copied into this repo. This downloads it at the commit desk-deck was built on and adds what
// desk-deck sends on top: Say (typing from the deck), Voice (voice notes), TailnetConfig (the
// Tailscale key) and two exact-colour fields. Both hashes are checked, so a changed download
// fails loudly instead of building a schema that doesn't match the firmware.
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const COMMIT = "4baae4530b71dc6a6db58012b74f36d60bedb70f";
const SOURCE = `https://raw.githubusercontent.com/brushknight/agents-deck/${COMMIT}/proto/agentsdeck/link/v1/link.proto`;
const UPSTREAM_SHA256 = "18ca47d4e0904c0ef35420b08e3903ed1d8a022bd1808fa03472799e0222fabe";
const BUILT_SHA256 = "e3f2d1ad4afbc08bc885e108b13a0968b8fada033d007cc009d04c11b0cd3b98";
const OUT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "link.proto");

// Each anchor matches exactly one line of the upstream file; the lines go right after or before it.
const EDITS = [
  { after: "ListAccounts list_accounts = 44;", lines: [
    "    Say say = 45;                  // POST /v1/agents/{id}/say",
    "    Voice voice = 46;  // board -> deck: a voice note for a chat",
  ] },
  { after: "NetStatus net_status = 63;", lines: [
    "    TailnetConfig tailnet_config = 64; // deck → board, over USB serial only: join the tailnet with this key; the board answers with a Result",
  ] },
  { after: "Account account = 34;", lines: [
    "  uint32 body_rgb = 35;  // 0x1000000 | 0xRRGGBB, 0 = not set (desk-deck customiser)",
  ] },
  { after: "bool automatic = 3;", lines: [
    "  uint32 rgb = 4;  // 0x1000000 | 0xRRGGBB, 0 = not set (desk-deck customiser)",
  ] },
  { before: "// ---- replies", lines: [
    "// Text typed on the board, for the agent as if typed into it. 202: on its way.",
    "message Say {",
    "  string agent_id = 1;",
    "  string text = 2;",
    "}",
    "",
    "// A voice note for a chat, sent after recording, in order: 16 kHz mono signed 16-bit little-endian PCM.",
    "// Only the last part carries a seq; the deck answers it like a Say: Result 202 (on its way) at once,",
    "// then a second Result with the same seq: 204 delivered, 400 heard nothing, 413 too long, 500 failed.",
    "message Voice {",
    "  string agent_id = 1;",
    "  uint32 clip = 2;   // a new number per recording",
    "  uint32 part = 3;   // 0, 1, 2 ... in order",
    "  bytes pcm = 4;     // at most 2048 bytes",
    "  bool last = 5;     // the final part: transcribe it and send",
    "}",
    "",
  ] },
  { before: "message WifiConfig {", lines: [
    "// A Tailscale auth key (tskey-auth-...). Only the board's first join needs it: after that the board",
    "// keeps its own tailnet identity and drops the key. \"\" forgets the identity too.",
    "message TailnetConfig {",
    "  string auth_key = 1;",
    "}",
    "",
  ] },
];

const sha256 = (text) => createHash("sha256").update(text, "utf8").digest("hex");
const fail = (why) => {
  console.error(`link-proto: ${why}\nGet ${SOURCE} by hand, or run \`npm run link-proto\` when online.`);
  process.exit(1);
};

export function build(upstream) {
  const lines = upstream.replace(/\r/g, "").split("\n");
  for (const edit of EDITS) {
    const anchor = edit.after ?? edit.before;
    const at = lines.flatMap((line, i) => (line.includes(anchor) ? [i] : []));
    if (at.length !== 1) throw new Error(`anchor "${anchor}" matched ${at.length} lines, expected 1`);
    lines.splice(edit.after ? at[0] + 1 : at[0], 0, ...edit.lines);
  }
  return lines.join("\n");
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (existsSync(OUT) && sha256(readFileSync(OUT, "utf8").replace(/\r/g, "")) === BUILT_SHA256) {
    console.log("link-proto: link.proto is up to date");
    process.exit(0);
  }
  let upstream;
  try {
    const res = await fetch(SOURCE);
    if (!res.ok) fail(`download failed: HTTP ${res.status}`);
    upstream = (await res.text()).replace(/\r/g, "");
  } catch (err) {
    fail(`download failed: ${err.message}`);
  }
  if (sha256(upstream) !== UPSTREAM_SHA256) fail("the downloaded schema is not the one desk-deck was built on");
  const built = build(upstream);
  if (sha256(built) !== BUILT_SHA256) fail("the built schema does not match what the bridge expects");
  writeFileSync(OUT, built);
  console.log(`link-proto: wrote link.proto (agents-deck ${COMMIT.slice(0, 7)} + desk-deck's messages)`);
}
