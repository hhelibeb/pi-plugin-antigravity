// On-disk job store (shared by foreground and background runs).
//
// Every job is a directory:
//   <root>/<job-id>/meta.json     metadata and live status snapshot
//   <root>/<job-id>/argv.json     exact pi argv for background runs (kept out of meta.json)
//   <root>/<job-id>/prompt.txt    full prompt for background RPC runs
//   <root>/<job-id>/control.json  ephemeral loopback RPC control endpoint (removed on exit)
//   <root>/<job-id>/pi.log        raw JSONL event stream from `pi --mode rpc` or `--mode json`
//   <root>/<job-id>/output.txt    final assistant text
//
// The store lives outside the workspace so `status` / `steer` / `abort` /
// `result` / `cancel` work across processes, terminal restarts, and sessions.

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { evaluateStall, pidAlive } from "./proc.mjs";

const SAFE_JOB_ID_RE = /^[A-Za-z0-9._-]+$/;
const WINDOWS_RESERVED_NAME_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;

/** Grace window before a non-terminal job with no pid is reconciled as failed. */
export const STALE_NO_PID_MS = 60 * 1000;

/** Default silence window before surfacing a stall warning (5 minutes). */
export const DEFAULT_STALL_WARN_MS = 5 * 60 * 1000;

/** Resolve the stall-warning threshold in ms (0 disables). */
export function defaultStallWarnMs() {
  const raw = (process.env.PI_SUBAGENT_STALL_SEC ?? "").trim();
  if (!raw) return DEFAULT_STALL_WARN_MS;
  const sec = Number(raw);
  if (!Number.isFinite(sec) || sec < 0) return DEFAULT_STALL_WARN_MS;
  return sec === 0 ? 0 : Math.floor(sec * 1000);
}

/**
 * Validate that a job id is a safe single path segment (prevents path traversal).
 * @param {string} id
 * @returns {boolean}
 */
export function isSafeJobId(id) {
  return (
    typeof id === "string" &&
    id.length > 0 &&
    id !== "." &&
    id !== ".." &&
    !id.endsWith(".") &&
    SAFE_JOB_ID_RE.test(id) &&
    !WINDOWS_RESERVED_NAME_RE.test(id)
  );
}

/** Directory holding every job, one subdirectory per job id. */
export function jobsRoot() {
  const override = (process.env.PI_SUBAGENT_JOBS || "").trim();
  if (override) return override;
  const agentDir = process.env.PI_CODING_AGENT_DIR || path.join(os.homedir(), ".pi", "agent");
  return path.join(agentDir, "antigravity-plugin", "jobs");
}

/** Files belonging to one job. */
export function paths(id) {
  if (!isSafeJobId(id)) {
    throw new Error(`invalid job id: ${String(id)}`);
  }
  const dir = path.join(jobsRoot(), id);
  return {
    dir,
    meta: path.join(dir, "meta.json"),
    log: path.join(dir, "pi.log"),
    output: path.join(dir, "output.txt"),
    argv: path.join(dir, "argv.json"),
    prompt: path.join(dir, "prompt.txt"),
    control: path.join(dir, "control.json"),
  };
}

/** Store the full prompt for a background RPC job beside meta.json. */
export function writePrompt(id, prompt) {
  const target = paths(id);
  fs.mkdirSync(target.dir, { recursive: true });
  fs.writeFileSync(target.prompt, String(prompt ?? ""));
  return target.prompt;
}

/** Read a background RPC job's full prompt, or null. */
export function readPrompt(id) {
  if (!isSafeJobId(id)) return null;
  try {
    return fs.readFileSync(paths(id).prompt, "utf8");
  } catch {
    return null;
  }
}

/** Check whether a job has an active local RPC control endpoint. */
export function hasActiveControl(id) {
  if (!isSafeJobId(id)) return false;
  try {
    const data = JSON.parse(fs.readFileSync(paths(id).control, "utf8"));
    return Boolean(data && Number.isInteger(data.port) && data.port > 0 && typeof data.token === "string" && pidAlive(data.pid));
  } catch {
    return false;
  }
}

/** Best-effort removal of a job's control endpoint file. */
export function removeControlFile(id) {
  if (!isSafeJobId(id)) return;
  try {
    fs.rmSync(paths(id).control, { force: true });
  } catch {
    /* already removed */
  }
}

/**
 * Store the pi argv beside the job instead of inside meta.json.
 *
 * A review argv carries the whole prompt (diff included), so keeping it in
 * meta made `status --json` dump hundreds of kilobytes into the caller.
 * @param {string} id
 * @param {string[]} args
 */
export function writeArgv(id, args) {
  const target = paths(id);
  fs.mkdirSync(target.dir, { recursive: true });
  fs.writeFileSync(target.argv, JSON.stringify(args));
  return args;
}

/** Read a job's pi argv, or null. */
export function readArgv(id) {
  if (!isSafeJobId(id)) return null;
  try {
    const value = JSON.parse(fs.readFileSync(paths(id).argv, "utf8"));
    return Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

/**
 * Meta as shown to callers: bulky internal fields removed.
 * @param {object | null} meta
 */
export function publicMeta(meta) {
  if (!meta) return meta;
  const { args, ...rest } = meta;
  return rest;
}

/**
 * Create a job id such as `task-2026-11-28T00-10-38-abc123`.
 * @param {string} kind
 */
export function newJobId(kind) {
  const safeKind = String(kind || "job").replace(/[^A-Za-z0-9._-]+/g, "-");
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const rand = crypto.randomBytes(3).toString("hex");
  return `${safeKind}-${stamp}-${rand}`;
}

/**
 * Write a fresh job record and return it.
 * @param {object} meta must include id and kind
 */
export function createJob(meta) {
  const target = paths(meta.id);
  fs.mkdirSync(target.dir, { recursive: true });
  const now = new Date().toISOString();
  const record = { status: "starting", phase: "queued", createdAt: now, updatedAt: now, pid: null, exitCode: null, ...meta };
  writeMeta(record);
  return record;
}

/** Read a job record, or null. */
export function readMeta(id) {
  if (!isSafeJobId(id)) return null;
  try {
    return JSON.parse(fs.readFileSync(paths(id).meta, "utf8"));
  } catch {
    return null;
  }
}

const META_LOCK_STALE_MS = 5_000;
const META_LOCK_WAIT_MS = 300;
const WIN_RENAME_RETRIES = 5;
const SLEEP_CELL = new Int32Array(new SharedArrayBuffer(4));

function sleepSync(ms) {
  Atomics.wait(SLEEP_CELL, 0, 0, ms);
}

function renameSyncAtomic(src, dst) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      fs.renameSync(src, dst);
      return;
    } catch (error) {
      const retryable =
        process.platform === "win32" &&
        (error?.code === "EPERM" || error?.code === "EACCES" || error?.code === "EBUSY");
      if (!retryable || attempt >= WIN_RENAME_RETRIES) throw error;
      sleepSync(5 * 2 ** attempt);
    }
  }
}

/**
 * Serialize read-modify-write transitions on a single job's `meta.json` using a
 * short-lived exclusive lock file in the job directory.
 * @template T
 * @param {string} id
 * @param {() => T} fn
 * @returns {T}
 */
function withMetaLock(id, fn) {
  const target = paths(id);
  fs.mkdirSync(target.dir, { recursive: true });
  const lockPath = path.join(target.dir, "meta.lock");
  const deadline = Date.now() + META_LOCK_WAIT_MS;
  let acquired = false;
  let delay = 2;

  while (!acquired) {
    try {
      fs.writeFileSync(lockPath, `${process.pid}\n`, { flag: "wx" });
      acquired = true;
    } catch (error) {
      if (error?.code !== "EEXIST") {
        // Filesystem error (e.g. unwritable directory): let fn() surface or handle it.
        break;
      }
      try {
        const stat = fs.statSync(lockPath);
        const ageMs = Date.now() - stat.mtimeMs;
        let stale = ageMs > META_LOCK_STALE_MS;
        if (!stale) {
          // Reclaim immediately when the lock holder process is already dead (e.g. SIGKILL),
          // avoiding a 5-second unlocked fallback window.
          const raw = fs.readFileSync(lockPath, "utf8");
          const match = /^(\d+)\r?\n$/.exec(raw);
          if (match) {
            const ownerPid = Number(match[1]);
            if (ownerPid > 0 && ownerPid !== process.pid && !pidAlive(ownerPid)) {
              stale = true;
            }
          }
        }
        if (stale) {
          fs.rmSync(lockPath, { force: true });
          continue;
        }
      } catch {
        // Lock disappeared between EEXIST and stat/read; retry immediately.
        continue;
      }
      if (Date.now() >= deadline) break;
      sleepSync(delay);
      delay = Math.min(delay * 2, 20);
    }
  }

  try {
    return fn();
  } finally {
    if (acquired) {
      try {
        fs.rmSync(lockPath, { force: true });
      } catch {
        /* best effort cleanup */
      }
    }
  }
}

/**
 * Atomically overwrite a job record, bumping updatedAt.
 * Uses a sibling temp file + rename so concurrent readers never observe
 * half-written JSON.
 */
export function writeMeta(meta) {
  meta.updatedAt = new Date().toISOString();
  const target = paths(meta.id);
  fs.mkdirSync(target.dir, { recursive: true });
  const tmp = path.join(target.dir, `meta.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`);
  try {
    fs.writeFileSync(tmp, JSON.stringify(meta, null, 2));
    renameSyncAtomic(tmp, target.meta);
  } catch (error) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      /* best effort cleanup */
    }
    throw error;
  }
  return meta;
}

/**
 * Patch a job record in place under a per-job lock; returns null when the job is gone.
 *
 * Enforces terminal-state monotonicity by default: once `meta.status` is in
 * `TERMINAL_STATES`, transitions to another status (or back to `controllable: true`)
 * are refused and the on-disk terminal record is returned unchanged.
 *
 * @param {string} id
 * @param {object} patch
 * @param {{ onlyIfNonTerminal?: boolean, onlyIfStatus?: string[], allowTerminalTransition?: boolean }} [options]
 */
export function updateMeta(id, patch, options = {}) {
  if (!isSafeJobId(id)) return null;
  if (!fs.existsSync(paths(id).meta)) return null;
  return withMetaLock(id, () => {
    const meta = readMeta(id);
    if (!meta) return null;
    const isTerminal = TERMINAL_STATES.includes(meta.status);
    if (options.onlyIfNonTerminal && isTerminal) return meta;
    if (Array.isArray(options.onlyIfStatus) && !options.onlyIfStatus.includes(meta.status)) {
      return meta;
    }
    if (isTerminal && !options.allowTerminalTransition) {
      if ((patch.status !== undefined && patch.status !== meta.status) || patch.controllable === true) {
        return meta;
      }
    }
    Object.assign(meta, patch);
    return writeMeta(meta);
  });
}

function normalizeCwd(dir) {
  if (!dir) return "";
  let resolved = path.resolve(dir);
  try {
    resolved = fs.realpathSync(resolved);
  } catch {
    /* path may not exist on disk (e.g. deleted directory or synthetic test path) */
  }
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

/**
 * List jobs newest first, filtered to one working directory unless `all`.
 * @param {{ cwd?: string, all?: boolean, kind?: string }} [o]
 */
export function listJobs(o = {}) {
  const root = jobsRoot();
  if (!fs.existsSync(root)) return [];

  const wantCwd = o.cwd ? normalizeCwd(o.cwd) : "";
  const jobs = [];
  for (const name of fs.readdirSync(root)) {
    if (!isSafeJobId(name)) continue;
    if (!fs.existsSync(path.join(root, name, "meta.json"))) continue;
    const meta = readMeta(name);
    if (!meta) continue;
    reconcile(meta);
    if (o.kind && meta.kind !== o.kind) continue;
    if (o.all || normalizeCwd(meta.cwd) === wantCwd) jobs.push(meta);
  }

  jobs.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
  return jobs;
}

/**
 * Newest job matching a filter, used by `--resume-last` and bare `status`.
 * @param {{ cwd?: string, status?: string[] }} [o]
 */
export function newestJob(o = {}) {
  return (
    listJobs({ cwd: o.cwd, all: o.cwd === undefined }).find(
      (job) => !o.status || o.status.includes(job.status),
    ) || null
  );
}

/**
 * Mark jobs whose process died (or that stayed stuck without a pid past the
 * grace window) as failed.
 */
export function reconcile(meta, { staleNoPidMs = STALE_NO_PID_MS } = {}) {
  if (meta.status !== "running" && meta.status !== "starting") return meta;

  const syncFrom = (latest) => {
    for (const key of Object.keys(meta)) delete meta[key];
    Object.assign(meta, latest);
    return meta;
  };

  /**
   * Re-read under the per-job meta lock before writing a failure transition so
   * a finishing worker's terminal state (or freshly spawned live pid) is never
   * overwritten by a stale snapshot.
   */
  const failUnderLock = (phase, checkStillDead) => {
    if (!isSafeJobId(meta.id) || !fs.existsSync(paths(meta.id).meta)) return meta;
    return withMetaLock(meta.id, () => {
      const latest = readMeta(meta.id);
      if (!latest) return meta;
      if (TERMINAL_STATES.includes(latest.status) || !checkStillDead(latest)) {
        return syncFrom(latest);
      }
      latest.status = "failed";
      latest.phase = phase;
      latest.finishedAt = latest.finishedAt || new Date().toISOString();
      latest.controllable = false;
      removeControlFile(meta.id);
      writeMeta(latest);
      return syncFrom(latest);
    });
  };

  if (meta.pid) {
    if (!pidAlive(meta.pid)) {
      return failUnderLock(
        "process exited without reporting completion",
        (latest) => Boolean(latest.pid) && !pidAlive(latest.pid),
      );
    }
    return meta;
  }

  const stamp = Date.parse(meta.updatedAt || meta.createdAt);
  if (!Number.isFinite(stamp) || Date.now() - stamp > staleNoPidMs) {
    return failUnderLock("failed before process started", (latest) => {
      if (latest.pid) return !pidAlive(latest.pid);
      const latestStamp = Date.parse(latest.updatedAt || latest.createdAt);
      return !Number.isFinite(latestStamp) || Date.now() - latestStamp > staleNoPidMs;
    });
  }
  return meta;
}

/**
 * Evaluate whether a running job has gone silent long enough to warrant a stall warning.
 *
 * Pure and deterministic so tests can pass synthetic timestamps.
 * @param {object | null} meta
 * @param {{ nowMs?: number, thresholdMs?: number }} [o]
 * @returns {{ silentMs: number | null, activeToolMs: number | null, stalled: boolean, thresholdMs: number, warning: string | null }}
 */
export function assessStall(meta, { nowMs = Date.now(), thresholdMs } = {}) {
  const effectiveBase =
    thresholdMs !== undefined
      ? thresholdMs
      : Number.isFinite(meta?.stallWarnMs)
        ? meta.stallWarnMs
        : defaultStallWarnMs();
  return evaluateStall(meta, { nowMs, thresholdMs: effectiveBase });
}

/** Read the full raw NDJSON log of a job, or empty string. */
export function readRawLog(id) {
  if (!isSafeJobId(id)) return "";
  try {
    return fs.readFileSync(paths(id).log, "utf8");
  } catch {
    return "";
  }
}

/**
 * Tail the last `lines` lines of a job log.
 * @param {string} id
 * @param {number} [lines]
 */
export function tailLog(id, lines = 20) {
  if (!isSafeJobId(id)) return "";
  try {
    const content = fs.readFileSync(paths(id).log, "utf8");
    const count = Number.isFinite(lines) && lines > 0 ? Math.floor(lines) : 20;
    return content.trimEnd().split("\n").slice(-count).join("\n");
  } catch {
    return "";
  }
}

/** Read the final output of a job, or empty string. */
export function readOutput(id) {
  if (!isSafeJobId(id)) return "";
  try {
    return fs.readFileSync(paths(id).output, "utf8");
  } catch {
    return "";
  }
}

/**
 * Live counters for a running job, derived from parsed NDJSON events so literal
 * strings inside reviewed diffs or assistant text never inflate toolCalls.
 * @param {string} id
 * @returns {{ toolCalls: number, lastTool: string | null }}
 */
export function liveStats(id) {
  if (!isSafeJobId(id)) return { toolCalls: 0, lastTool: null };
  let content = "";
  try {
    content = fs.readFileSync(paths(id).log, "utf8");
  } catch {
    return { toolCalls: 0, lastTool: null };
  }

  let toolCalls = 0;
  let lastTool = null;
  for (const line of content.split("\n")) {
    if (!line.includes("tool_execution_start")) continue;
    try {
      const event = JSON.parse(line);
      if (event?.type === "tool_execution_start") {
        toolCalls += 1;
        if (typeof event.toolName === "string" && event.toolName) {
          lastTool = event.toolName;
        }
      }
    } catch {
      // Ignore partially flushed trailing lines.
    }
  }
  return { toolCalls, lastTool };
}

/** Minimum length for a unique prefix/suffix reference (full ids and `a…b` short ids are exempt). */
const MIN_PARTIAL_JOB_ID_LENGTH = 4;

/**
 * Resolve a user-supplied job reference: a full id, a short display id
 * (`prefix\u2026suffix` or `prefix...suffix`), a unique prefix, or a unique suffix.
 * @param {string} reference
 * @returns {string | null} the full job id
 */
export function resolveJobId(reference) {
  const value = String(reference || "").trim();
  if (!value) return null;

  // Prefer an exact full-id match before interpreting ellipsis or partial references.
  if (isSafeJobId(value) && readMeta(value)) return value;

  const root = jobsRoot();
  if (!fs.existsSync(root)) return null;

  let entries;
  try {
    entries = fs.readdirSync(root);
  } catch {
    return null;
  }

  const validJobs = entries.filter((name) => isSafeJobId(name) && fs.existsSync(path.join(root, name, "meta.json")));

  const ellipsisMatch = /^([A-Za-z0-9._-]+)(?:\u2026|\.\.\.)([A-Za-z0-9._-]+)$/.exec(value);
  if (ellipsisMatch) {
    const [, prefix, suffix] = ellipsisMatch;
    if (!isSafeJobId(prefix) || !isSafeJobId(suffix)) return null;
    const prefixLower = prefix.toLowerCase();
    const suffixLower = suffix.toLowerCase();
    const prefixWithSep = prefixLower.endsWith("-") ? prefixLower : `${prefixLower}-`;
    const suffixWithSep = suffixLower.startsWith("-") ? suffixLower : `-${suffixLower}`;
    // Prefer delimiter-bounded non-overlapping matches so `task…abc123` never collides
    // with `task2-…-abc123`, then fall back to non-overlapping prefix/suffix matches.
    const strictMatches = validJobs.filter((name) => {
      const lowered = name.toLowerCase();
      return (
        lowered.length > prefixLower.length + suffixLower.length &&
        lowered.startsWith(prefixWithSep) &&
        lowered.endsWith(suffixWithSep)
      );
    });
    if (strictMatches.length > 0) {
      return strictMatches.length === 1 ? strictMatches[0] : null;
    }
    const matches = validJobs.filter((name) => {
      const lowered = name.toLowerCase();
      return (
        lowered.length > prefixLower.length + suffixLower.length &&
        lowered.startsWith(prefixLower) &&
        lowered.endsWith(suffixLower)
      );
    });
    return matches.length === 1 ? matches[0] : null;
  }

  if (!isSafeJobId(value)) return null;

  // Too-short fragments ("a", "abc") match far too many jobs by accident.
  if (value.length < MIN_PARTIAL_JOB_ID_LENGTH) return null;

  const lowercase = value.toLowerCase();
  const matches = validJobs.filter((name) => {
    const lowered = name.toLowerCase();
    return lowered.startsWith(lowercase) || lowered.endsWith(lowercase);
  });

  return matches.length === 1 ? matches[0] : null;
}

/** States in which a job will never produce more output. */
export const TERMINAL_STATES = ["finished", "failed", "cancelled", "timed_out"];

/**
 * Delete finished jobs older than `days`.
 * @param {number} days
 * @returns {number} number of removed job directories
 */
export function pruneJobs(days = 14) {
  const root = jobsRoot();
  if (!fs.existsSync(root)) return 0;
  const cutoff = Date.now() - days * 24 * 60 * 60 * 1000;
  let removed = 0;
  for (const name of fs.readdirSync(root)) {
    if (!isSafeJobId(name)) continue;
    const meta = readMeta(name);
    if (!meta) continue;
    // Capture any pre-existing finishedAt before reconcile() stamps "now" onto
    // dead zombie jobs so long-abandoned dead jobs still prune by their creation age,
    // while legitimately long-running jobs prune by when they actually finished.
    const priorFinishedAt = meta.finishedAt;
    reconcile(meta);
    if (meta.status === "running" || meta.status === "starting") continue;
    if (days > 0) {
      const ts = Date.parse(priorFinishedAt ?? meta.createdAt);
      // Fail safe: never delete records with missing or corrupt timestamps when pruning by age.
      if (!Number.isFinite(ts) || ts > cutoff) continue;
    }
    fs.rmSync(path.join(root, name), { recursive: true, force: true });
    removed += 1;
  }
  return removed;
}
