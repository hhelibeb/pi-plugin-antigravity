// Small formatting helpers shared by the CLI commands.

/** Human-readable elapsed time: `42s`, `3m07s`, `2h11m`. */
export function formatDuration(ms) {
  if (!Number.isFinite(ms)) return "0s";
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m${String(seconds % 60).padStart(2, "0")}s`;
  const hours = Math.floor(minutes / 60);
  return `${hours}h${String(minutes % 60).padStart(2, "0")}m`;
}

/** Elapsed time between a job's start and finish (or now). */
export function elapsedOf(meta) {
  if (!meta) return "0s";
  const start = Date.parse(meta.startedAt || meta.createdAt);
  if (!Number.isFinite(start)) return "0s";
  const end = meta.finishedAt ? Date.parse(meta.finishedAt) : Date.now();
  return formatDuration(Number.isFinite(end) ? end - start : 0);
}

/** Collapse whitespace and clip to `max` characters. */
export function oneLine(text, max = 80) {
  const flat = String(text || "")
    .replace(/\s+/g, " ")
    .trim();
  if (max <= 0) return "";
  if (flat.length <= max) return flat;
  if (max <= 3) return flat.slice(0, max);
  return `${flat.slice(0, max - 3)}...`;
}

/** Short display id: the kind plus the random suffix, e.g. `task\u2026abc123`. */
export function shortJobId(id) {
  const value = String(id);
  const match = /^(.*)-\d{4}-\d{2}-\d{2}T[0-9A-Za-z-]+-([0-9a-f]{6})$/.exec(value);
  return match ? `${match[1]}\u2026${match[2]}` : value;
}

/**
 * Render rows as a padded table. Column widths come from the content.
 * @param {string[]} headers
 * @param {string[][]} rows
 */
export function table(headers, rows) {
  if (rows.length === 0) return "";
  const widths = headers.map((header, index) =>
    Math.max(header.length, ...rows.map((row) => String(row[index] ?? "").length)),
  );
  const pad = (value, index) => String(value ?? "").padEnd(widths[index]);
  const line = (cells) => cells.map(pad).join("  ").trimEnd();
  return [line(headers), line(widths.map((w) => "-".repeat(w))), ...rows.map(line)].join("\n");
}

/** Format an estimated USD cost cleanly, or null when zero/absent. */
export function formatCost(cost) {
  const num = Number(cost);
  if (!Number.isFinite(num) || num <= 0) return null;
  if (num < 0.0001) return "<$0.0001";
  if (num < 0.01) return `$${num.toFixed(4)}`;
  return `$${num.toFixed(4).replace(/(\.\d{2,}?)0+$/, "$1")}`;
}

/** Format token usage totals as a single line (including cost when present). */
export function formatUsage(usage) {
  if (!usage) return null;
  const cost = formatCost(usage.cost);
  if (!usage.totalTokens) return cost ? `cost ${cost}` : null;
  const parts = [`${usage.input} in`, `${usage.output} out`];
  if (usage.cacheRead) parts.push(`${usage.cacheRead} cached`);
  if (usage.reasoning) parts.push(`${usage.reasoning} reasoning`);
  if (cost) parts.push(cost);
  return `${usage.totalTokens} tokens (${parts.join(", ")})`;
}

/** Format elapsed time since an ISO timestamp, e.g. `12s ago`, or null. */
export function formatAge(isoTimestamp, nowMs = Date.now()) {
  if (!isoTimestamp) return null;
  const stamp = Date.parse(isoTimestamp);
  if (!Number.isFinite(stamp)) return null;
  return `${formatDuration(Math.max(0, nowMs - stamp))} ago`;
}

/** Format a job's current phase with active-tool duration or retry detail. */
export function formatPhase(meta, nowMs = Date.now()) {
  if (!meta) return "";
  const phase = meta.phase || "";
  if (meta.status === "running" && meta.activeTool?.summary) {
    const started = Date.parse(meta.activeTool.startedAt);
    const dur = Number.isFinite(started) ? ` (${formatDuration(Math.max(0, nowMs - started))})` : "";
    return `tool: ${meta.activeTool.summary}${dur}`;
  }
  if (meta.phaseDetail && phase && !phase.includes(meta.phaseDetail)) {
    return `${phase}: ${meta.phaseDetail}`;
  }
  return phase;
}

/**
 * Render a compact, human-readable summary timeline from a raw NDJSON `pi.log`.
 * Filters out high-frequency streaming deltas (`text_delta`, `thinking_delta`, etc.)
 * and keeps turns, tool executions, retries, compactions, steer/follow-up injections,
 * and errors.
 *
 * @param {string} content raw NDJSON log text
 * @param {number} [limit] max lines to return (tail)
 * @returns {string}
 */
export function formatLogSummary(content, limit = 40) {
  if (!content) return "";
  const lines = [];
  let turn = 0;

  for (const raw of content.split("\n")) {
    const trimmed = raw.trim();
    if (!trimmed.startsWith("{")) continue;
    let event;
    try {
      event = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!event || typeof event.type !== "string") continue;

    switch (event.type) {
      case "session":
        if (event.id) lines.push(`[session] ${event.id}`);
        break;
      case "turn_start":
        turn += 1;
        lines.push(`[turn ${turn}] started`);
        break;
      case "tool_execution_start": {
        const name = event.toolName || "tool";
        const detail = summarizeArgsForLog(event.args);
        lines.push(`  \u2192 ${name}${detail ? `(${detail})` : ""}`);
        break;
      }
      case "tool_execution_end": {
        const name = event.toolName || "tool";
        const dur = Number.isFinite(event.durationMs) ? ` (${formatDuration(event.durationMs)})` : "";
        if (event.isError) {
          lines.push(`  \u2717 ${name} failed${dur}`);
        } else if (Number.isFinite(event.durationMs) && event.durationMs >= 5000) {
          lines.push(`  \u2713 ${name} done${dur}`);
        }
        break;
      }
      case "turn_end": {
        const msg = event.message;
        if (msg?.role === "assistant") {
          if (msg.stopReason === "error") {
            lines.push(
              `[turn ${Math.max(1, turn)}] error: ${oneLine(msg.errorMessage || "assistant request failed", 120)}`,
            );
            break;
          }
          const usage = msg.usage
            ? formatUsage({
                input: Number(msg.usage.input || 0),
                output: Number(msg.usage.output || 0),
                cacheRead: Number(msg.usage.cacheRead || 0),
                reasoning: Number(msg.usage.reasoning || 0),
                totalTokens: Number(msg.usage.totalTokens || 0),
                cost: typeof msg.usage.cost === "number" ? msg.usage.cost : Number(msg.usage.cost?.total || 0),
              })
            : null;
          lines.push(`[turn ${Math.max(1, turn)}] end${usage ? ` \u00b7 ${usage}` : ""}`);
        }
        break;
      }
      case "compaction_start":
        lines.push(`[compaction] started${event.reason ? ` (${event.reason})` : ""}`);
        break;
      case "compaction_end":
        if (event.aborted) lines.push("[compaction] aborted");
        else if (event.errorMessage) lines.push(`[compaction] failed: ${oneLine(event.errorMessage, 80)}`);
        else lines.push("[compaction] completed");
        break;
      case "auto_retry_start": {
        const attempt = event.attempt || 1;
        const max = event.maxAttempts ? `/${event.maxAttempts}` : "";
        const err = event.errorMessage ? `: ${oneLine(event.errorMessage, 80)}` : "";
        lines.push(`[retry] attempt ${attempt}${max}${err}`);
        break;
      }
      case "auto_retry_end":
        if (event.success === false) {
          lines.push(`[retry] failed${event.finalError ? `: ${oneLine(event.finalError, 80)}` : ""}`);
        } else {
          lines.push(`[retry] succeeded (attempt ${event.attempt || 1})`);
        }
        break;
      case "runner_control": {
        const msg = event.message ? `: ${oneLine(event.message, 100)}` : "";
        lines.push(`[control] ${event.action || "command"}${msg}`);
        break;
      }
      case "agent_settled":
        lines.push(`[settled] ${event.aborted ? "aborted" : "completed"}`);
        break;
      case "error":
        lines.push(`[error] ${oneLine(event.message || event.error || "unknown error", 120)}`);
        break;
      default:
        break;
    }
  }

  const count = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : 40;
  return lines.slice(-count).join("\n");
}

function summarizeArgsForLog(args) {
  if (!args || typeof args !== "object") return "";
  const keys = ["path", "file_path", "pattern", "query", "command", "url", "prompt", "description"];
  for (const key of keys) {
    const val = args[key];
    if (typeof val === "string" && val.trim()) return oneLine(val, 72);
  }
  const first = Object.values(args).find((v) => typeof v === "string" || typeof v === "number");
  return first === undefined ? "" : oneLine(String(first), 72);
}

/** Print a warning line to stderr. */
export function warn(message) {
  process.stderr.write(`[pi-runner] ${message}\n`);
}
