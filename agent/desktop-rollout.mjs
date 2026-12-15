import fs from "node:fs";

// The projection can stop advancing after a rollout is compacted. Keep only
// the last lifecycle event and a complete-line cursor, never the log itself.
const cursors = new Map();
const blockSize = 512 * 1024;
const types = new Map([
  ["task_started", "inProgress"], ["task_complete", "completed"],
  ["turn_aborted", "interrupted"], ["turn_failed", "failed"],
]);

function marker(line) {
  if (!/"type"\s*:\s*"(?:task_started|task_complete|turn_aborted|turn_failed)"/.test(line)) return;
  let event;
  try { event = JSON.parse(line); } catch { return; }
  const p = event.payload;
  const status = p?.type === "task_complete" && p.error ? "failed" : types.get(p?.type);
  if (event.type !== "event_msg" || !status || typeof p.turn_id !== "string" || !p.turn_id) return;
  const time = Date.parse(event.timestamp) / 1000;
  if (!Number.isFinite(time)) return;
  return {turn_id:p.turn_id, status, rollout_ordinal:event.ordinal, started_at:p.started_at ?? time,
    completed_at:status === "inProgress" ? null : p.completed_at ?? time, time};
}

function newestMarker(id, file, stat) {
  const old = cursors.get(id);
  const same = old?.file === file && old.ino === stat.ino;
  if (same && old.size === stat.size && old.mtimeMs === stat.mtimeMs) return old.event;
  const prior = same && stat.size > old.size ? old : null;
  const floor = prior?.offset ?? 0;
  const fd = fs.openSync(file, "r");
  try {
    const buf = Buffer.allocUnsafe(blockSize);
    if (!prior) {
      const n = fs.readSync(fd,buf,0,4096,0);
      const head = buf.toString("utf8",0,n).split("\n",1)[0];
      if (!/"type"\s*:\s*"session_meta"/.test(head) || /"id"\s*:\s*"([^"]+)"/.exec(head)?.[1] !== id) return;
    }
    let pos = stat.size, offset = floor, carry = "", event;
    // Scan backwards only until the newest complete event. Discard a partial
    // final line. Its bytes will be read again on the next append.
    while (pos > floor && !event) {
      const len = Math.min(pos-floor,blockSize);
      pos -= len;
      if (fs.readSync(fd,buf,0,len,pos) !== len) return prior?.event;
      let chunk = buf.toString("latin1",0,len);
      if (offset === floor) {
        const end = chunk.lastIndexOf("\n");
        if (end < 0) continue;
        offset = pos + end + 1;
        chunk = chunk.slice(0,end);
      }
      const lines = chunk.split("\n");
      lines[lines.length-1] += carry;
      for (let i = lines.length-1; i >= (pos === floor ? 0 : 1); --i) {
        event = marker(lines[i]);
        if (event) break;
      }
      // Large embedded images or tool output can span many blocks.
      carry = lines[0].length > 4 * 1024 * 1024 ? "" : lines[0];
    }
    event ??= prior?.event;
    cursors.set(id, {file,ino:stat.ino,size:stat.size,mtimeMs:stat.mtimeMs,offset,event});
    if (cursors.size > 128) cursors.delete(cursors.keys().next().value);
    return event;
  } finally {
    fs.closeSync(fd);
  }
}

// Use the identical decision for activity, normal snapshots and queue checks.
// An indexed terminal status wins over a stale start of that same turn.
// A newer start is actionable only while the desktop still holds the writer.
export function desktopTurnLookup(history, hasWriter) {
  const last = history.prepare("SELECT turn_id, started_at, status, completed_at, rollout_ordinal FROM thread_turns WHERE thread_id=? ORDER BY rollout_ordinal DESC LIMIT 1");
  let projection;
  try {
    projection = history.prepare("SELECT next_rollout_byte_offset, next_rollout_ordinal FROM thread_history_projection_state WHERE thread_id=?");
  } catch { /* Older installations may have no projection table. */ }
  return (id,file) => {
    const indexed = last.get(id);
    if (!file) return indexed;
    const pos = projection?.get(id);
    try {
      const stat = fs.statSync(file);
      if (stat.size === pos?.next_rollout_byte_offset) return indexed;
      const locked = hasWriter(id);
      if (!locked && !cursors.has(id) && indexed?.status !== "inProgress") return indexed;
      const latest = newestMarker(id,file,stat);
      if (!latest || latest.rollout_ordinal < pos?.next_rollout_ordinal ||
          latest.rollout_ordinal < indexed?.rollout_ordinal ||
          latest.time < (indexed?.completed_at ?? indexed?.started_at ?? 0)) return indexed;
      if (latest.status === "inProgress" && (!locked || latest.turn_id === indexed?.turn_id)) return indexed;
      return latest;
    } catch {
      return indexed;
    }
  };
}
