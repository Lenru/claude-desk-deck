// Turns a PermissionRequest hook payload into board prompts and board keys back into the hook's JSON output.
import path from "node:path";
import { clip } from "./deck.mjs";

const TITLES = { Bash: "run this command?", Edit: "edit this file?", MultiEdit: "edit this file?", NotebookEdit: "edit this file?",
  Write: "create this file?", Read: "read this file?", WebFetch: "fetch this url?", WebSearch: "search the web?" };

const decide = decision => ({ hookSpecificOutput: { hookEventName: "PermissionRequest", decision } });
const deny = { behavior: "deny", message: "Denied from the deck" };
const opt = (key, label, extra) => ({ key, label: clip(label, 96), ...extra });

function permissionTitle(tool) {
  if (TITLES[tool]) return TITLES[tool];
  const m = /^mcp__.+?__(.+)$/.exec(tool);
  return m ? `use ${m[1]}?` : `allow ${tool}?`;
}

function permissionDetail(req) {
  const i = req.tool_input ?? {};
  const body = i.command ?? i.file_path ?? i.notebook_path ?? i.url ?? i.query ?? JSON.stringify(i);
  return req.reason ? `${req.reason}\n${body}` : body;
}

// shortcut: a question with more than 5 options keeps the first 5 (the board fits 6 rows), upgrade if that bites
function questionPrompt(p, nextId) {
  const qs = p.req.tool_input.questions, q = qs[p.step];
  const opts = q.options.slice(0, 5).map((o, i) => opt(String(i + 1), o.label, q.multiSelect && p.picks.has(String(i + 1)) ? { selected: true } : {}));
  if (q.multiSelect) opts.push(opt(String(opts.length + 1), "done", { primary: true }));
  return { id: nextId(), kind: 2, title: clip(q.question, 96), detail: clip(q.header ?? "", 512),
    context: clip(`question ${p.step + 1} of ${qs.length}`, 96), options: opts };
}

function build(p, nextId) {
  const { req } = p;
  if (p.kind === "question") return questionPrompt(p, nextId);
  const context = clip(`${req.tool_name.toLowerCase()} · ${path.basename(req.cwd ?? "")}`, 96);
  if (p.kind === "plan") return { id: nextId(), kind: 1, title: "approve this plan?", detail: clip(req.tool_input.plan ?? "", 512), context,
    options: [opt("1", "approve", { primary: true }), opt("2", "keep planning")] };
  const options = [opt("1", "yes", { primary: true })];
  if (req.permission_suggestions?.length) options.push(opt("2", "yes, don't ask again"));
  options.push(opt(String(options.length + 1), "no"));
  return { id: nextId(), kind: 1, title: clip(permissionTitle(req.tool_name), 96), detail: clip(permissionDetail(req), 512), context, options };
}

export function newPending(req, nextId) {
  const kind = req.tool_name === "AskUserQuestion" ? "question" : req.tool_name === "ExitPlanMode" ? "plan" : "permission";
  const p = { sessionId: req.session_id, agentId: req.session_id.slice(0, 8), kind, req, step: 0, answers: {}, picks: new Set(), since: Date.now() };
  p.prompt = build(p, nextId);
  return p;
}

export function answerPending(p, key, nextId) {
  const chosen = p.prompt.options.find(o => o.key === key);
  if (!chosen) return { error: 404 };
  const label = chosen.label;
  if (p.kind === "plan") return { done: true, output: decide(key === "1" ? { behavior: "allow" } : deny) };
  if (p.kind === "permission") {
    if (label === "yes") return { done: true, output: decide({ behavior: "allow" }) };
    if (label === "no") return { done: true, output: decide(deny) };
    return { done: true, output: decide({ behavior: "allow", updatedPermissions: p.req.permission_suggestions }) };
  }
  const qs = p.req.tool_input.questions, q = qs[p.step];
  if (q.multiSelect && label !== "done") {
    if (!p.picks.delete(key)) p.picks.add(key);
    p.prompt = build(p, nextId);
    return { done: false };
  }
  p.answers[q.question] = q.multiSelect
    ? q.options.slice(0, 5).filter((_, i) => p.picks.has(String(i + 1))).map(o => o.label).join(", ")
    : label;
  p.picks = new Set();
  if (++p.step < qs.length) { p.prompt = build(p, nextId); return { done: false }; }
  return { done: true, output: decide({ behavior: "allow", updatedInput: { ...p.req.tool_input, answers: p.answers } }) };
}
