import os from "node:os";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { desktopTurnLookup } from "./desktop-rollout.mjs";
import { hasWriter } from "./desktop-sessions.mjs";

// Only inspect the newest indexed turn of each desktop chat. The normal
// app-server list may omit a newly started thread or an older long-running one.
export function runningDesktop(home = process.env.CODEX_SQLITE_HOME || process.env.CODEX_HOME || path.join(os.homedir(), ".codex"),
  originator = "Codex Desktop") {
  let state, history;
  try {
    state = new DatabaseSync(path.join(home, "state_5.sqlite"), {readOnly:true});
    history = new DatabaseSync(path.join(home, "thread_history_1.sqlite"), {readOnly:true});
    const lockHome = home === process.env.CODEX_SQLITE_HOME ? process.env.CODEX_HOME || path.join(os.homedir(), ".codex") : home;
    const last = desktopTurnLookup(history, id => hasWriter(lockHome,id));
    const details = state.prepare("SELECT id, originator, name, title, cwd, rollout_path AS path, updated_at AS updatedAt FROM threads WHERE id=? AND archived=0");
    const active = new Map();
    for (const {id,rollout_path} of state.prepare("SELECT id, rollout_path FROM threads WHERE archived=0 AND originator=? AND source IN ('cli','vscode','exec','appServer')").all(originator)) {
      const turn = last(id,rollout_path);
      if (turn?.status !== "inProgress" || turn.completed_at != null || !turn.turn_id) continue;
      const row = details.get(id);
      if (row) active.set(id, {...row, name:row.name || row.title, turnId:turn.turn_id, startedAtMs:turn.started_at * 1000});
    }
    return active;
  } catch {
    return null; // A busy or incompatible DB is not evidence of task completion.
  } finally {
    history?.close();
    state?.close();
  }
}

function readBytes(file, offset, length) {
  const fd = fs.openSync(file, "r");
  try {
    const buffer = Buffer.alloc(length);
    const n = fs.readSync(fd, buffer, 0, length, offset);
    return buffer.subarray(0, n);
  } finally {
    fs.closeSync(fd);
  }
}

// Keep an incomplete last line until its newline arrives, including when
// a multibyte UTF-8 character is split between two writes.
export function readRolloutWindow(file, previous, live = true, limit = 12 * 1024 * 1024) {
  const {size, ino, mtimeMs} = fs.statSync(file);
  const append = previous?.file === file && previous.ino === ino && size >= previous.size &&
    (size > previous.size || mtimeMs === previous.mtimeMs) && size - previous.offset <= limit;
  const from = append ? previous.offset : Math.max(0, size - limit);
  if (append && from === size) return {append,cursor:previous,text:""};
  const bytes = readBytes(file, from, size - from);
  const first = from && !append ? bytes.indexOf(10) + 1 : 0;
  const end = live ? bytes.lastIndexOf(10) + 1 : bytes.length;
  const cursor = {file, ino, size, mtimeMs, offset:from + end};
  return {append, cursor, text:bytes.toString("utf8", first, end)};
}

function latestPhase(file, size, startedAtMs) {
  const start = Math.max(0, size - 96 * 1024);
  const lines = readBytes(file, start, size - start).toString("utf8").split("\n");
  for (let i = lines.length - 1; i >= 0; --i) {
    if (!lines[i].trim()) continue;
    let item;
    try { item = JSON.parse(lines[i]); } catch { continue; }
    if (Date.parse(item.timestamp) < startedAtMs) break;
    const p = item.payload || {};
    if (item.type === "response_item") {
      if (["function_call","custom_tool_call","local_shell_call"].includes(p.type)) return "tool";
      if (p.type === "message" && p.role === "assistant") return "reply";
      if (["custom_tool_call_output","function_call_output","reasoning"].includes(p.type)) return "working";
    }
    if (item.type === "event_msg") {
      if (p.type === "exec_command_begin") return "tool";
      if (p.type === "agent_message") return "reply";
      if (["exec_command_end","task_started","user_message"].includes(p.type)) return "working";
    }
  }
}

// No prompt, command, model output or filename is sent in progress signals.
export function activityFor(file, turnId, startedAtMs, last, sequence = 0) {
  const same = last?.turnId === turnId;
  let phase = same ? last.phase : "working";
  let stamp = "", ts = 0;
  if (file) {
    try {
      const stat = fs.statSync(file);
      ts = Math.floor(stat.mtimeMs);
      stamp = stat.size + "-" + ts;
      if (same && last.revision === stamp + "-" + sequence) return last;
      phase = latestPhase(file, stat.size, startedAtMs) || phase;
    } catch { /* The first persisted event may not exist yet. */ }
  }
  const revision = stamp + "-" + sequence;
  if (same && last.revision === revision) return last;
  return {turnId, startedAtMs:startedAtMs || (same && last.startedAtMs) || Date.now(),
    updatedAtMs: Math.max(ts, startedAtMs || 0), phase, revision};
}
