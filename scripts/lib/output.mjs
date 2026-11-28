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

/** Format token usage totals as a single line. */
export function formatUsage(usage) {
  if (!usage || !usage.totalTokens) return null;
  const parts = [`${usage.input} in`, `${usage.output} out`];
  if (usage.cacheRead) parts.push(`${usage.cacheRead} cached`);
  if (usage.reasoning) parts.push(`${usage.reasoning} reasoning`);
  return `${usage.totalTokens} tokens (${parts.join(", ")})`;
}

/** Print a warning line to stderr. */
export function warn(message) {
  process.stderr.write(`[pi-runner] ${message}\n`);
}
