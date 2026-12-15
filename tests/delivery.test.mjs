import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { Delivery } from "../agent/delivery.mjs";
import { CodexBridge } from "../agent/codex-bridge.mjs";
import { AntigravityBridge } from "../agent/agy-bridge.mjs";

const target = { provider: "codex", conversationId: "sample" };
function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "test-delivery-"));
  const conv = { id: "sample", status: "running", activeTurnId: "start" };
  const snap = { codex: { online: true, conversations: [conv] }, pendingApprovals: [] };
  const sent = [];
  const open = () => new Delivery(path.join(dir, "test.db"), {
    snapshot: () => snap, changed() {}, saveImages: images => images || [],
    send: async p => {
      sent.push(p);
      conv.status = "running";
      conv.activeTurnId = "turn" + sent.length;
      return { ok: true, turnId: conv.activeTurnId };
    },
  });
  let d = open();
  t.after(() => {
    d.db.close();
    fs.unlinkSync(path.join(dir, "test.db"));
    fs.rmdirSync(dir);
  });
  return { d, conv, snap, sent, restart() { d.db.close(); d = open(); return d; },
    finish(status = "completed") {
      conv.outcome = { turnId: conv.activeTurnId, status };
      conv.status = "idle";
      delete conv.activeTurnId;
    },
    edit(op, i, prompt) {
      const q = d.list()[0];
      d.edit({ ...target, op, id: q.items[i]?.id, version: q.version, prompt });
    },
  };
}

test("edit, cancel, reorder; only one send per successful turn, never steer", async t => {
  const { d, finish, sent, edit, snap } = fixture(t);
  for (const prompt of ["one", "two", "three"]) d.enqueue({ ...target, prompt, images: ["image"] });
  const old = d.list()[0];
  edit("edit", 1, "second");
  assert.throws(() => d.edit({ ...target, version: old.version, op: "cancel", id: old.items[0].id }));
  edit("cancel", 2);
  edit("up", 1);
  await d.advance();
  assert.equal(sent.length, 0);
  finish();
  snap.pendingApprovals.push({ provider: "codex", threadId: "sample" });
  await d.advance();
  assert.equal(sent.length, 0);
  snap.pendingApprovals = [];
  await Promise.all([d.advance(), d.advance()]);
  assert.deepEqual(sent.map(p => p.prompt), ["second"]);
  assert.equal(sent[0].mode, "queued");
  assert.deepEqual(sent[0].imagePaths, ["image"]);
  await d.advance();
  assert.equal(sent.length, 1);
  finish();
  await d.advance();
  assert.equal(sent[1].prompt, "one");
  assert.deepEqual(d.list(), []);
});

test("failure, cancellation, mismatched turn and offline all stop the queue", async t => {
  for (const cause of ["failed", "interrupted", "unknown", "offline", "other"]) {
    const { d, finish, sent, edit, snap, conv } = fixture(t);
    d.enqueue({ ...target, prompt: "wait" });
    finish(cause);
    if (cause === "offline") snap.codex.online = false;
    if (cause === "other") conv.outcome = { status: "completed", turnId: "other" };
    await d.advance();
    assert.ok(d.list()[0].reason);
    snap.codex.online = true;
    await d.advance();
    assert.equal(sent.length, 0);
    edit("resume", 0);
    await d.advance();
    assert.equal(sent.length, 1);
  }
});

test("unacknowledged send cannot be resumed or replayed across restarts", async t => {
  let { d, finish, edit, restart } = fixture(t);
  d.enqueue({ ...target, prompt: "A" });
  finish();
  d.send = async () => { throw Error("超时"); };
  await d.advance();
  d = restart();
  assert.ok(d.list()[0].items[0].uncertain);
  assert.throws(() => edit("resume", 0));
  edit("cancel", 0);
  assert.equal(d.list().length, 0);
});

test("receipt deduplicates concurrent and restarted requests, permits rejected retry", async t => {
  let { d, restart } = fixture(t);
  const p = { ...target, clientMessageId: "a-long-client-id", prompt: "test" };
  let calls = 0;
  const send = () => d.once("send_message", p, async () => { calls++; return { ok: true }; });
  await Promise.all([send(), send()]);
  d = restart();
  assert.equal((await send()).ok, true);
  assert.equal(calls, 1);
  assert.equal(d.receipt(p.clientMessageId).state, "confirmed");
  p.prompt = "different";
  await assert.rejects(send, /不同内容/);
  p.clientMessageId += "-2";
  await assert.rejects(d.once("send_message", p, () => { throw Error("rejected"); }));
  await send();
  assert.equal(calls, 2);
  p.clientMessageId += "-3";
  assert.equal((await d.once("send_message", p, () => { throw Error("超时"); })).uncertain, true);
  assert.equal((await send()).uncertain, true);
  assert.equal(calls, 2);
});

test("rollout links interleaved outputs, real failure, duration, image-independent text, unknown result", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "test-tools-"));
  const file = path.join(dir, "rollout.jsonl");
  const rows = [
    ...["a", "b", "c"].map(call_id => ({ type: "function_call", call_id, name: "exec_command", arguments: "args-" + call_id })),
    { type: "function_call_output", call_id: "b", output: [{ type: "output_text", text: "Exit code: 0\nOutput:\nok" }] },
    { type: "function_call_output", call_id: "a", output: "Wall time: 1.15 seconds\nProcess exited with code 1\nOutput:\nfailed" },
    { type: "exec_command_end", call_id: "d", command: ["echo", "d"], exit_code: 3, aggregated_output: "d".repeat(10000) },
  ];
  try {
    fs.writeFileSync(file, rows.map(payload => JSON.stringify({ type: payload.type === "exec_command_end" ? "event_msg" : "response_item", payload })).join("\n"));
    const [a,b,c,d] = new CodexBridge()._parseRolloutJsonl(file, "", 1);
    assert.equal(a.exitCode, 1);
    assert.equal(a.status, "failed");
    assert.equal(a.durationMs, 1150);
    assert.equal(a.args, "args-a");
    assert.match(a.output, /failed/);
    assert.equal(b.exitCode, 0);
    assert.equal(c.status, "unknown");
    assert.equal(c.output, undefined);
    assert.equal(d.exitCode, 3);
    assert.ok(d.output.length < 6100);
  } finally { fs.unlinkSync(file); fs.rmdirSync(dir); }
});

test("Codex failed steer never starts a turn; outcomes and live commands survive refresh", async () => {
  const c = new CodexBridge();
  c.threadsMap.set("sample", { id: "sample" });
  const notify = (method, extra) => c._handleNotification(method, { threadId: "sample", turnId: "start", ...extra });
  notify("turn/started", {});
  c._ensureThreadReadyForWrite = async () => ({ targetThreadId: "sample", apCfg: {} });
  const methods = [];
  c.request = async method => { methods.push(method); throw new Error("rejected"); };
  await assert.rejects(c.sendMessage({ ...target, prompt: "hi", mode: "steer", expectedTurnId: "start" }));
  assert.deepEqual(methods, ["turn/steer"]);
  const item = { id: "cmd", type: "commandExecution", command: "fixture" };
  notify("item/started", { item });
  notify("item/commandExecution/outputDelta", { itemId: "cmd", delta: "text" });
  notify("item/completed", { item: { ...item, exitCode: 2, durationMs: 120 } });
  assert.equal(c.commandItems.get("cmd").entry.output, "text");
  assert.equal(c.commandItems.get("cmd").entry.status, "failed");
  notify("turn/completed", { turn: { id: "start", status: "failed" } });
  assert.equal(c.getSnapshot().conversations[0].outcome.status, "failed");
});

test("provider rejection retains approvals", async () => {
  const c = new CodexBridge();
  c.pendingApprovals.set("a", { kind: "command" });
  assert.throws(() => c.respondApproval("a"));
  assert.equal(c.pendingApprovals.size, 1);
  const agy = Object.create(AntigravityBridge.prototype);
  agy.pendingApprovals = new Map([["b", { kind: "plan", dedupKey: "x" }]]);
  agy.dismissedApprovalKeys = new Set();
  agy.sendMessage = async () => { throw Error("failed"); };
  await assert.rejects(agy.respondApproval("b"));
  assert.equal(agy.pendingApprovals.size, 1);
  assert.equal(agy.dismissedApprovalKeys.size, 0);
});

test("Antigravity requires a new final reply or an explicit successful state", async () => {
  const a = Object.create(AntigravityBridge.prototype);
  let runState = "RUN_STATE_RUNNING";
  let finalResponseTs = 40;
  Object.assign(a, {
    conversations: [], onSnapshotChange() {}, _refreshPendingApprovals() {},
    _scanAllTranscripts: () => new Map([["demo", { finalResponseTs }]]),
    _computeUsageFromTranscripts: () => ({}),
    _callConversationService: async () => ({ conversations: [{ id: "demo", state: { runState } }] }),
  });
  await a.refreshAll();
  const turn = a.conversations[0].activeTurnId;
  runState = "RUN_STATE_IDLE";
  await a.refreshAll();
  assert.equal(a.conversations[0].outcome.status, "unknown");
  assert.equal(a.conversations[0].outcome.turnId, turn);
  runState = "RUN_STATE_RUNNING";
  await a.refreshAll();
  runState = "RUN_STATE_IDLE";
  finalResponseTs++;
  await a.refreshAll();
  assert.equal(a.conversations[0].outcome.status, "completed");
  runState = "RUN_STATE_CANCELLING";
  await a.refreshAll();
  runState = "RUN_STATE_IDLE";
  finalResponseTs++;
  await a.refreshAll();
  assert.equal(a.conversations[0].outcome.status, "failed");
});

test("Codex completion drives the real snapshot-to-queue path", async t => {
  const { d, sent } = fixture(t);
  const c = new CodexBridge();
  c.threadsMap.set("sample", { id: "sample", status: "idle" });
  d.snapshot = () => ({ codex: { ...c.getSnapshot(), online: true }, pendingApprovals: c.getPendingApprovals() });
  const turn = { id: "codex-123" };
  c._handleNotification("turn/started", { threadId: "sample", turn });
  d.enqueue({ ...target, expectedTurnId: turn.id, prompt: "next" });
  await d.advance();
  assert.equal(sent.length, 0);
  c._handleNotification("turn/completed", { threadId: "sample", turn: { ...turn, status: "completed" } });
  await d.advance();
  assert.equal(sent.length, 1);
  assert.equal(sent[0].prompt, "next");
});
