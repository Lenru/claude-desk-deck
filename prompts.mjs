// Turns a PermissionRequest hook payload into board prompts and board keys back into the hook's JSON output.
import path from "node:path";
import { clip } from "./deck.mjs";

const TITLES = { Bash: "run this command?", Edit: "edit this file?", MultiEdit: "edit this file?", NotebookEdit: "edit this file?",
  Write: "create this file?", Read: "read this file?", WebFetch: "fetch this url?", WebSearch: "search the web?" };

const decide = decision => ({ hookSpecificOutput: { hookEventName: "PermissionRequest", decision } });
const deny = { behavior: "deny", message: "Denied from the deck" };
const opt = (key, label, extra) => ({ key, label: clip(label, 96), ...extra });

const DETAIL = 511, bytes = Buffer.byteLength;
const take = (chars, max) => { let out = ""; for (const ch of chars) { if (bytes(out + ch) > max) break; out += ch; } return out; };

function permissionTitle(tool) {
  if (TITLES[tool]) return TITLES[tool];
  const m = /^mcp__.+?__(.+)$/.exec(tool);
  return m ? `use ${m[1]}?` : `allow ${tool}?`;
}

// the body comes first and a long one keeps head and tail, so a one-tap yes never hides a trailing command
function permissionDetail(req) {
  const i = req.tool_input ?? {};
  const body = String(i.command ?? i.file_path ?? i.notebook_path ?? i.url ?? i.query ?? JSON.stringify(i));
  if (bytes(body) > DETAIL) {
    const half = (DETAIL - bytes("\n…\n")) >> 1;
    return take(body, half) + "\n…\n" + [...take([...body].reverse(), half)].reverse().join("");
  }
  const room = DETAIL - bytes(body) - 1;
  return req.reason && room >= 4 ? `${body}\n${clip(req.reason, room + 1)}` : body;
}

// names what "always" saves, so the tap is informed
function alwaysLabel(sugg) {
  const rules = sugg.filter(s => s.type === "addRules").flatMap(s => (s.rules ?? []).map(r => r.ruleContent || r.toolName));
  const modes = sugg.filter(s => s.type === "setMode").map(s => s.mode);
  const parts = [rules.length && "always: " + rules.join(", "), ...modes.map(m => "and switch to " + m)].filter(Boolean);
  return "yes, " + (parts.join(", ") || "always");
}

// shortcut: a question with more than 5 options keeps the first 5 (the board fits 6 rows), upgrade if that bites
function questionPrompt(p, nextId) {
  const qs = p.req.tool_input.questions, q = qs[p.step];
  const opts = q.options.slice(0, 5).map((o, i) => opt(String(i + 1), o.label, q.multiSelect && p.picks.has(String(i + 1)) ? { selected: true } : {}));
  if (q.multiSelect) opts.push(opt(String(opts.length + 1), "done", { primary: true }));
  return { id: nextId(), kind: 2, title: clip(q.header || "question", 96), detail: clip(q.question, 512),
    context: clip(`question ${p.step + 1} of ${qs.length}`, 96), options: opts };
}

function build(p, nextId) {
  const { req } = p;
  if (p.kind === "question") return questionPrompt(p, nextId);
  const context = clip(`${req.tool_name.toLowerCase()} · ${path.basename(req.cwd ?? "")}`, 96);
  if (p.kind === "plan") return { id: nextId(), kind: 1, title: "approve this plan?", detail: clip(req.tool_input.plan ?? "", 512), context,
    options: [opt("1", "approve", { primary: true }), opt("2", "keep planning")] };
  const options = [opt("1", "yes", { primary: true })];
  if (req.permission_suggestions?.length) options.push(opt("2", alwaysLabel(req.permission_suggestions)));
  options.push(opt(String(options.length + 1), "no"));
  return { id: nextId(), kind: 1, title: clip(permissionTitle(req.tool_name), 96), detail: clip(permissionDetail(req), 512), context, options };
}

export function newPending(req, nextId) {
  // an AskUserQuestion with no questions falls through to a plain permission prompt
  const kind = req.tool_name === "AskUserQuestion" && req.tool_input?.questions?.length ? "question" : req.tool_name === "ExitPlanMode" ? "plan" : "permission";
  const p = { sessionId: req.session_id, agentId: req.session_id.slice(0, 8), kind, req, step: 0, answers: {}, picks: new Set(), since: Date.now() };
  p.prompt = build(p, nextId);
  return p;
}

export function answerPending(p, key, nextId) {
  const chosen = p.prompt.options.find(o => o.key === key);
  if (p.finished || !chosen) return { error: 404 };
  const last = String(p.prompt.options.length); // no / done / keep planning sits last; decide by key, never by label
  const finish = decision => { p.finished = true; return { done: true, output: decide(decision) }; };
  if (p.kind === "plan") return finish(key === "1" ? { behavior: "allow" } : deny);
  if (p.kind === "permission") {
    if (key === "1") return finish({ behavior: "allow" });
    if (key === last) return finish(deny);
    return finish({ behavior: "allow", updatedPermissions: p.req.permission_suggestions });
  }
  const qs = p.req.tool_input.questions, q = qs[p.step];
  if (q.multiSelect && key !== last) {
    if (!p.picks.delete(key)) p.picks.add(key);
    p.prompt = build(p, nextId);
    return { done: false };
  }
  p.answers[q.question] = q.multiSelect
    ? q.options.slice(0, 5).filter((_, i) => p.picks.has(String(i + 1))).map(o => o.label).join(", ")
    : chosen.label;
  p.picks = new Set();
  if (++p.step < qs.length) { p.prompt = build(p, nextId); return { done: false }; }
  return finish({ behavior: "allow", updatedInput: { ...p.req.tool_input, answers: p.answers } });
}
