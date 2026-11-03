import test from "node:test";
import assert from "node:assert/strict";
import { newPending, answerPending } from "./prompts.mjs";

const ids = () => { let n = 0; return () => "d" + ++n; };
const base = { session_id: "abcd1234-x", cwd: "C:/x/acme" };
const bash = extra => newPending({ ...base, tool_name: "Bash", tool_input: { command: "npm ci" }, ...extra }, ids());
const sugg = [{ type: "addRules", rules: [{ toolName: "Bash", ruleContent: "npm ci:*" }], behavior: "allow", destination: "localSettings" }];
const labels = p => p.prompt.options.map(o => o.key + ":" + o.label);

test("bash permission: title, full command as detail, yes / don't ask again / no", () => {
  const p = bash({ permission_suggestions: sugg });
  assert.equal(p.agentId, "abcd1234");
  assert.deepEqual([p.prompt.kind, p.prompt.title, p.prompt.detail], [1, "run this command?", "npm ci"]);
  assert.equal(p.prompt.context, "bash · acme");
  assert.deepEqual(labels(p), ["1:yes", "2:yes, always: npm ci:*", "3:no"]);
  assert.deepEqual(answerPending(p, "1", ids()).output.hookSpecificOutput.decision, { behavior: "allow" });
});

test("don't ask again returns the suggestions; no denies; no suggestions means no option 2", () => {
  const d = (p, k) => answerPending(p, k, ids()).output.hookSpecificOutput.decision;
  assert.deepEqual(d(bash({ permission_suggestions: sugg }), "2"), { behavior: "allow", updatedPermissions: sugg });
  assert.deepEqual(d(bash({ permission_suggestions: sugg }), "3"), { behavior: "deny", message: "Denied from the deck" });
  const p = bash({ permission_suggestions: [] });
  assert.deepEqual(labels(p), ["1:yes", "2:no"]);
  assert.equal(d(p, "2").behavior, "deny");
});

test("tool titles: file tools, mcp, unknown", () => {
  const t = (tool_name, tool_input) => newPending({ ...base, tool_name, tool_input }, ids()).prompt;
  assert.equal(t("Write", { file_path: "a.txt" }).title, "create this file?");
  assert.equal(t("Write", { file_path: "a.txt" }).detail, "a.txt");
  assert.equal(t("mcp__a__b", {}).title, "use b?");
  assert.equal(t("Task", { x: 1 }).title, "allow Task?");
});

test("another hook's reason becomes the detail", () => {
  assert.equal(bash({ reason: "another chat touched this file" }).prompt.detail, "npm ci\nanother chat touched this file");
});

test("detail is clipped UTF-8 safe", () => {
  const p = newPending({ ...base, tool_name: "Bash", tool_input: { command: "é".repeat(2000) } }, ids());
  assert.ok(Buffer.byteLength(p.prompt.detail) <= 511);
  assert.ok(p.prompt.detail.includes("\n…\n")); // head + tail, marker in the middle
});

test("two questions walked one by one, pick-any ticks then done", () => {
  const n = ids();
  const questions = [
    { question: "Which db?", header: "db", multiSelect: false, options: [{ label: "pg" }, { label: "sqlite" }] },
    { question: "Which extras?", header: "x", multiSelect: true, options: [{ label: "a" }, { label: "b" }, { label: "c" }] },
  ];
  const p = newPending({ ...base, tool_name: "AskUserQuestion", tool_input: { questions } }, n);
  assert.equal(p.prompt.kind, 2);
  assert.equal(p.prompt.context, "question 1 of 2");
  assert.equal(p.prompt.title, "db");
  assert.equal(p.prompt.detail, "Which db?");
  assert.deepEqual(labels(p), ["1:pg", "2:sqlite"]);
  const id1 = p.prompt.id;
  assert.deepEqual(answerPending(p, "2", n), { done: false });
  assert.equal(p.prompt.context, "question 2 of 2");
  assert.notEqual(p.prompt.id, id1);
  assert.deepEqual(labels(p), ["1:a", "2:b", "3:c", "4:done"]);
  assert.deepEqual(answerPending(p, "1", n), { done: false });
  assert.deepEqual(answerPending(p, "3", n), { done: false });
  assert.deepEqual(p.prompt.options.filter(o => o.selected).map(o => o.key), ["1", "3"]);
  const r = answerPending(p, "4", n);
  assert.equal(r.done, true);
  assert.deepEqual(r.output.hookSpecificOutput.decision, { behavior: "allow",
    updatedInput: { questions, answers: { "Which db?": "sqlite", "Which extras?": "a, c" } } });
});

test("plan: approve allows, keep planning denies", () => {
  const mk = () => newPending({ ...base, tool_name: "ExitPlanMode", tool_input: { plan: "do it" } }, ids());
  const p = mk();
  assert.deepEqual([p.kind, p.prompt.kind, p.prompt.title, p.prompt.detail], ["plan", 1, "approve this plan?", "do it"]);
  assert.deepEqual(labels(p), ["1:approve", "2:keep planning"]);
  assert.equal(answerPending(p, "1", ids()).output.hookSpecificOutput.decision.behavior, "allow");
  assert.equal(answerPending(mk(), "2", ids()).output.hookSpecificOutput.decision.behavior, "deny");
});

test("a finished pending answers 404, never a second allow", () => {
  const p = bash({});
  assert.equal(answerPending(p, "1", ids()).done, true);
  assert.deepEqual(answerPending(p, "1", ids()), { error: 404 });
  const q = newPending({ ...base, tool_name: "AskUserQuestion", tool_input: { questions: [{ question: "?", options: [{ label: "a" }] }] } }, ids());
  assert.equal(answerPending(q, "1", ids()).done, true);
  assert.deepEqual(answerPending(q, "1", ids()), { error: 404 });
});

test("AskUserQuestion with no questions does not throw", () => {
  for (const tool_input of [{}, { questions: [] }]) {
    const p = newPending({ ...base, tool_name: "AskUserQuestion", tool_input }, ids());
    assert.equal(p.prompt.title, "allow AskUserQuestion?");
  }
});

test("a long command shows its head and its tail", () => {
  const cmd = "START" + "x".repeat(3000) + "; rm -rf TAILMARK";
  const d = bash({ tool_input: { command: cmd }, reason: "r" }).prompt.detail;
  assert.ok(d.startsWith("START") && d.includes("TAILMARK") && d.includes("\n…\n"));
  assert.ok(Buffer.byteLength(d) <= 511);
  const u = newPending({ ...base, tool_name: "Bash", tool_input: { command: "é".repeat(2000) + "TAILMARK" } }, ids()).prompt.detail;
  assert.ok(u.includes("TAILMARK") && Buffer.byteLength(u) <= 511 && !u.includes("�"));
});

test("always label: rules by content or tool name, setMode, several joined", () => {
  const label = s => newPending({ ...base, tool_name: "Bash", tool_input: { command: "x" }, permission_suggestions: s }, ids()).prompt.options[1].label;
  assert.equal(label([{ type: "addRules", rules: [{ toolName: "WebFetch" }] }]), "yes, always: WebFetch");
  assert.equal(label([{ type: "setMode", mode: "acceptEdits" }]), "yes, and switch to acceptEdits");
  assert.equal(label([{ type: "addRules", rules: [{ toolName: "Bash", ruleContent: "a:*" }] }, { type: "setMode", mode: "plan" }]), "yes, and switch to plan, always: a:*");
});

test("an always label that would be clipped or hide a suggestion is not offered", () => {
  const opts = s => newPending({ ...base, tool_name: "Bash", tool_input: { command: "x" }, permission_suggestions: s }, ids()).prompt.options.map(o => o.key + ":" + o.label);
  const long = [{ type: "addRules", behavior: "allow", rules: Array.from({ length: 6 }, (_, i) => ({ toolName: "Bash", ruleContent: "some-long-command-" + i + ":*" })) }];
  assert.deepEqual(opts(long), ["1:yes", "2:no"]);
  assert.deepEqual(opts([{ type: "addDirectories", directories: ["/x"] }]), ["1:yes", "2:no"]);
  assert.deepEqual(opts([{ type: "addRules", rules: [] }]), ["1:yes", "2:no"]);
  assert.deepEqual(opts([{ type: "addRules", rules: [{ toolName: "Bash" }] }, { type: "removeRules", rules: [{ toolName: "X" }] }]), ["1:yes", "2:no"]);
});

test("a long command keeps head, tail and the full reason", () => {
  const reason = "another chat touched this file";
  const d = bash({ tool_input: { command: "START" + "x".repeat(3000) + "TAILMARK" }, reason }).prompt.detail;
  assert.ok(d.startsWith("START") && d.includes("TAILMARK") && d.endsWith(reason));
  assert.ok(Buffer.byteLength(d) <= 511);
});

test("an answer labelled done does not end a walk by label", () => {
  const n = ids();
  const q = newPending({ ...base, tool_name: "AskUserQuestion", tool_input: { questions: [{ question: "?", multiSelect: true,
    options: [{ label: "done" }, { label: "no" }] }] } }, n);
  assert.deepEqual(answerPending(q, "1", n), { done: false });
  assert.deepEqual(answerPending(q, "3", n).output.hookSpecificOutput.decision.updatedInput.answers, { "?": "done" });
});

test("unknown key is 404 and changes nothing", () => {
  const p = bash({});
  const before = JSON.stringify(p.prompt);
  assert.deepEqual(answerPending(p, "9", ids()), { error: 404 });
  assert.equal(JSON.stringify(p.prompt), before);
});
