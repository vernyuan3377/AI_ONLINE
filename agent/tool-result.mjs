// Folded history keeps bounded tails even when a command produced megabytes of text.
export function outputTail(text) {
  return text.length > 6000 ? "…（仅显示末尾）\n" + text.slice(-6000) : text;
}

export function mergeResult(tool, result) {
  const raw = result.aggregatedOutput ?? result.aggregated_output ?? result.output ??
    result.result ?? result.content ?? ([result.stdout, result.stderr].filter(Boolean).join("\n"));
  let text = Array.isArray(raw) ? raw.filter(x => x?.text).map(x => x.text).join("\n")
    : typeof raw === "string" ? raw : JSON.stringify(raw ?? "");
  let code = result.exitCode ?? result.exit_code;
  let ms = result.durationMs ?? result.duration_ms;
  if (result.duration?.secs != null) ms = result.duration.secs * 1000 + (result.duration.nanos || 0) / 1e6;
  if (text.startsWith("{")) {
    try {
      const data = JSON.parse(text);
      if (data.metadata?.exit_code != null) {
        code ??= data.metadata.exit_code;
        ms ??= data.metadata.duration_seconds * 1000;
        text = String(data.output ?? text);
      }
    } catch {}
  }
  // Read only the envelope. The command's own stdout may contain another exit code.
  const envelope = text.split(/^Output:\s*$/m, 1)[0].slice(0, 512);
  const exit = envelope.match(/^(?:Process exited with code|Exit code:)\s*(-?\d+)\s*$/mi);
  const elapsed = envelope.match(/^Wall time:\s*([\d.]+)\s*(?:s|seconds?)\b/mi);
  if (exit) code ??= Number(exit[1]);
  if (elapsed) ms ??= Number(elapsed[1]) * 1000;
  if (Number.isFinite(ms)) tool.durationMs = Math.round(ms);
  if (code != null && Number.isFinite(Number(code))) tool.exitCode = Number(code);
  if (text) tool.output = outputTail(text);
  if (result.error || result.success === false || /^(failed|error|declined|interrupted|cancelled)$/i.test(result.status) ||
      (tool.exitCode != null && tool.exitCode !== 0)) {
    tool.status = "failed";
    if (!text && result.error) tool.output = outputTail(String(result.error.message || result.error));
  } else if (tool.exitCode === 0 || result.success === true || /^(done|completed|success|succeeded)$/i.test(result.status)) {
    tool.status = "completed";
  } else if (/^(running|inProgress)$/i.test(result.status) || /^Process running with session ID /m.test(envelope)) {
    tool.status = "running";
  } else if (!tool.status || (tool.status === "running" && text)) {
    tool.status = "unknown";
  }
  return tool;
}

export function commandItem(item, ts) {
  return mergeResult({ kind: "tool", callId: item.id ?? item.call_id, ts,
    title: "终端命令", args: String(item.command || "").slice(0, 4000) }, item);
}
