#!/usr/bin/env node
// pi-runner.mjs — the Pi companion runtime for the Antigravity plugin.
//
// Drives the local `pi` CLI on behalf of the Antigravity agent for:
//   setup               check that pi is installed and a provider is ready
//   review              read-only review of local git changes
//   adversarial-review  steerable review that challenges the design
//   task                delegate a coding / research task to pi
//   status | result | cancel | log | prune   manage background jobs
//
// Long runs can be detached with `--background`; the job then survives this
// process and is tracked on disk (see lib/jobs.mjs).

import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  buildPiArgs,
  effectiveUsage,
  isHighSignalEvent,
  killTreeWithEscalation,
  killTreeAndWait,
  probeSetup,
  runPi,
  runPiRpc,
} from "./lib/proc.mjs";
import { attachStdinControl, sendControl, startControlServer } from "./lib/control.mjs";
import { buildReviewPrompt, isGitRepo, readUntracked, resolveReviewTarget } from "./lib/git.mjs";
import {
  TERMINAL_STATES,
  assessStall,
  createJob,
  defaultStallWarnMs,
  hasActiveControl,
  jobsRoot,
  isSafeJobId,
  liveStats,
  listJobs,
  newJobId,
  newestJob,
  paths,
  publicMeta,
  pruneJobs,
  readArgv,
  readMeta,
  readOutput,
  readPrompt,
  readRawLog,
  reconcile,
  removeControlFile,
  resolveJobId,
  tailLog,
  updateMeta,
  writeArgv,
  writePrompt,
} from "./lib/jobs.mjs";
import { materializePrompt, prunePromptFiles, promptsRoot } from "./lib/prompt.mjs";
import {
  elapsedOf,
  formatAge,
  formatDuration,
  formatLogSummary,
  formatPhase,
  formatUsage,
  oneLine,
  shortJobId,
  table,
  warn,
} from "./lib/output.mjs";

const SELF = fileURLToPath(import.meta.url);
const ROOT_DIR = path.resolve(path.dirname(SELF), "..");

const VALUE_FLAGS = new Set([
  "model",
  "thinking",
  "timeout",
  "stall-warn",
  "mode",
  "job",
  "tools",
  "base",
  "focus",
  "cwd",
  "session-id",
  "output",
  "tail",
  "days",
]);
const BOOLEAN_FLAGS = new Set([
  "json",
  "background",
  "write",
  "shell",
  "resume-last",
  "lean",
  "no-project-trust",
  "all",
  "quiet",
  "summary",
  "bash",
  "keep-queue",
  "stdin",
  "help",
  "version",
]);

const ADVERSARIAL_PREAMBLE = [
  "Perform an adversarial design review of the changes below.",
  "Challenge the underlying architecture and assumptions, not just local defects:",
  "- Is this the right abstraction and boundary? What unstated assumptions could fail?",
  "- How does it behave under concurrency, partial failure, rollback, data loss, auth failures, or scale?",
  "- Is there a simpler or safer alternative? State the trade-offs directly.",
  "Cite `file:line` locations and conclude with a concise verdict on whether the direction is sound.",
].join("\n");

/** Read package version from package.json. */
export function runnerVersion() {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, "package.json"), "utf8"));
    return typeof pkg.version === "string" ? pkg.version : "0.0.0";
  } catch {
    return "0.0.0";
  }
}

// ---------------------------------------------------------------------------
// argument parsing
// ---------------------------------------------------------------------------

/**
 * Split argv into a leading command, flags, positionals, unknown flags, and
 * value flags that were missing a value.
 * @param {string[]} argv
 * @returns {{
 *   command: string,
 *   flags: Record<string, string | boolean>,
 *   rest: string[],
 *   unknown: string[],
 *   missingValue: string[],
 * }}
 */
export function parseArgv(argv) {
  const flags = {};
  const rest = [];
  const unknown = [];
  const missingValue = [];
  let command = "help";
  let index = 0;

  if (argv[0] && !argv[0].startsWith("-")) {
    command = argv[0];
    index = 1;
  }

  for (; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === "--") {
      rest.push(...argv.slice(index + 1));
      break;
    }
    if (token === "-h") {
      flags.help = true;
      continue;
    }
    if (token === "-v" || token === "-V") {
      flags.version = true;
      continue;
    }
    if (!token.startsWith("--")) {
      // Reject unknown short flags (e.g. -w, -x) instead of silently absorbing
      // them into positional prompt text; negative numbers and bare `-` stay positional.
      if (/^-[A-Za-z]/.test(token)) {
        unknown.push(token);
      } else {
        rest.push(token);
      }
      continue;
    }

    const eq = token.indexOf("=");
    const name = eq === -1 ? token.slice(2) : token.slice(2, eq);
    const inlineValue = eq === -1 ? null : token.slice(eq + 1);

    if (VALUE_FLAGS.has(name)) {
      if (inlineValue !== null) {
        if (!inlineValue.trim()) {
          missingValue.push(`--${name}`);
        } else {
          flags[name] = inlineValue;
        }
        continue;
      }
      const next = argv[index + 1];
      if (
        next === undefined ||
        next === "--" ||
        next.startsWith("--") ||
        /^-[A-Za-z]/.test(next)
      ) {
        missingValue.push(`--${name}`);
        continue;
      }
      if (!next.trim()) {
        missingValue.push(`--${name}`);
        index += 1;
        continue;
      }
      flags[name] = next;
      index += 1;
      continue;
    }

    if (BOOLEAN_FLAGS.has(name) && inlineValue === null) {
      flags[name] = true;
      continue;
    }

    // Unknown flags are reported, never forwarded: a typo such as --writ would
    // otherwise silently downgrade the run to the read-only preset.
    unknown.push(token);
  }

  return { command, flags, rest, unknown, missingValue };
}

function flagString(flags, name, fallback = null) {
  const value = flags[name];
  return typeof value === "string" && value.trim() ? value.trim() : fallback;
}

function flagBool(flags, name) {
  return flags[name] === true;
}

// ---------------------------------------------------------------------------
// shared run plumbing
// ---------------------------------------------------------------------------

/** Tools preset implied by the orthogonal `--write` and `--shell` flags. */
function presetFromFlags(flags) {
  const write = flagBool(flags, "write");
  const shell = flagBool(flags, "shell");
  if (write && shell) return "full";
  if (shell) return "shell";
  if (write) return "edit";
  return "readonly";
}

/** Explicit `--tools a,b,c` wins over the preset. */
function toolsFromFlags(flags) {
  const raw = flagString(flags, "tools");
  if (!raw) return null;
  const list = raw
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
  return list.length ? list : null;
}

/** Session id for `--resume-last`, taken from the newest non-active job with a session in this cwd. */
function resumeSessionId(cwd) {
  const job = listJobs({ cwd }).find(
    (item) => item.sessionId && item.status !== "running" && item.status !== "starting",
  );
  return job ? job.sessionId : null;
}

/** Resolve execution mode: `--mode` flag > `PI_SUBAGENT_MODE` > default `rpc`. */
function resolveRunMode(flags) {
  const raw = (flagString(flags, "mode") || (process.env.PI_SUBAGENT_MODE || "").trim() || "rpc").toLowerCase();
  if (raw === "rpc" || raw === "json") return { mode: raw, error: null };
  return { mode: null, error: `invalid --mode "${raw}" (expected "rpc" or "json")` };
}

/** Resolve stall-warning threshold in ms (0 disables). */
function resolveStallWarnMs(flags) {
  const raw = flagString(flags, "stall-warn");
  if (raw === null) return defaultStallWarnMs();
  const seconds = Number(raw);
  if (!Number.isFinite(seconds) || seconds < 0) return defaultStallWarnMs();
  return seconds === 0 ? 0 : Math.floor(seconds * 1000);
}

/**
 * Assemble the pi argv plus the metadata the caller wants to report.
 * @param {object} o
 * @returns {{ mode: "rpc" | "json", args: string[], prompt: string, model: string | null, preset: string, sessionId: string | null, promptFile: string | null, error?: string }}
 */
function buildInvocation({ prompt, flags, cwd, requireSession = false, forcePreset = null }) {
  const { mode, error } = resolveRunMode(flags);
  if (error) return { mode: "rpc", args: [], prompt, model: null, preset: "readonly", sessionId: null, promptFile: null, error };

  // Only pass `--model` when explicitly requested via flag or PI_SUBAGENT_MODEL.
  // Otherwise let `pi` resolve its own default model and provider credentials.
  const model = flagString(flags, "model") || (process.env.PI_SUBAGENT_MODEL || "").trim() || null;
  const sessionId = flagString(flags, "session-id") || (flagBool(flags, "resume-last") ? resumeSessionId(cwd) : null);

  if (requireSession && flagBool(flags, "resume-last") && !sessionId) {
    warn("no earlier pi session in this directory to resume — starting a fresh one");
  }

  const requestedPreset = presetFromFlags(flags);
  let tools = toolsFromFlags(flags);
  const preset = forcePreset || requestedPreset;
  if (forcePreset) {
    // Reviews are read-only by contract; never let a flag widen them.
    if (tools || requestedPreset !== forcePreset) {
      warn(`${forcePreset === "readonly" ? "reviews are" : "this command is"} read-only — ignoring --write/--shell/--tools`);
    }
    tools = null;
  }

  let effectivePrompt = prompt;
  let promptFile = null;

  // In `json` mode, prompts travel on argv which is size-limited by the OS;
  // oversized prompts travel as a temp file. In `rpc` mode, prompts travel over
  // stdin JSONL with no OS argv ceiling.
  if (mode === "json") {
    const materialized = materializePrompt(prompt, { label: "prompt" });
    effectivePrompt = materialized.prompt;
    promptFile = materialized.file;
    if (materialized.file) {
      warn(
        `prompt is ${materialized.bytes} bytes (over the ${materialized.limit}-byte argv limit) — pi will read it from ${materialized.file}`,
      );
      if (tools) {
        const isModifierList = tools.every((entry) => entry.startsWith("+") || entry.startsWith("-"));
        const hadExcludeRead = tools.includes("-read");
        const cleaned = hadExcludeRead ? tools.filter((entry) => entry !== "-read") : tools;
        if (isModifierList) {
          if (!cleaned.includes("+read") || hadExcludeRead) {
            tools = cleaned.includes("+read") ? cleaned : ["+read", ...cleaned];
            warn('oversized prompt requires file reading — adding "+read" to --tools');
          }
        } else if (!cleaned.includes("read") || hadExcludeRead) {
          tools = cleaned.includes("read") ? cleaned : ["read", ...cleaned];
          warn('oversized prompt requires file reading — adding "read" to --tools');
        }
      }
    }
  }

  const strict = Boolean(forcePreset);
  const args = buildPiArgs({
    mode,
    prompt: effectivePrompt,
    model,
    thinking: flagString(flags, "thinking"),
    preset,
    tools,
    sessionId,
    lean: flagBool(flags, "lean"),
    strict,
    projectTrust: strict || flagBool(flags, "no-project-trust") ? false : true,
  });

  return { mode, args, prompt: effectivePrompt, model, preset, sessionId, promptFile };
}

/** 0 disables the timeout; the default differs per command. */
function timeoutMs(flags, defaultMs) {
  const raw = flagString(flags, "timeout");
  if (raw === null) return defaultMs;
  const seconds = Number(raw);
  if (!Number.isFinite(seconds) || seconds < 0) return defaultMs;
  return seconds === 0 ? 0 : seconds * 1000;
}

/**
 * Throttled live snapshot writer that keeps `meta.json` fresh during a run
 * without rewriting the file on every streaming delta token.
 */
function createSnapshotUpdater(jobId, { throttleMs = 1000 } = {}) {
  let lastWriteMs = 0;

  return (state, event, { force = false } = {}) => {
    if (!jobId) return;
    const now = Date.now();
    const highSignal = force || isHighSignalEvent(event) || event?.type === "runner_control";
    if (!highSignal && now - lastWriteMs < throttleMs) return;

    try {
      const current = readMeta(jobId);
      if (!current || TERMINAL_STATES.includes(current.status)) return;
      lastWriteMs = now;
      updateMeta(
        jobId,
        {
          phase: state.phase || current.phase,
          phaseDetail: state.phaseDetail ?? null,
          toolCalls: state.toolCalls,
          turns: state.turns,
          lastTool: state.lastTool,
          activeTool: state.activeTool,
          sessionId: state.sessionId || current.sessionId || null,
          usage: effectiveUsage(state),
          lastEventAt: state.lastEventAt,
          lastEventType: state.lastEventType,
          retry: state.retry,
          pendingSteersCount: state.pendingSteers.length,
          pendingFollowUpsCount: state.pendingFollowUps.length,
          steersSent: state.steersSent,
          followUpsSent: state.followUpsSent,
          ...(state.contextUsage ? { contextUsage: state.contextUsage } : {}),
        },
        { onlyIfNonTerminal: true },
      );
    } catch {
      /* best effort: never break a run if the job store becomes unwritable */
    }
  };
}

/** Map a finished run result to its terminal status and phase description. */
function terminalOutcome(result) {
  if (result.timedOut) return { status: "timed_out", phase: "timed out" };
  if (result.terminatedBySignal) return { status: "cancelled", phase: "stopped by user" };
  if (result.aborted) return { status: "cancelled", phase: "aborted by user" };
  if (result.code === 0) return { status: "finished", phase: "completed" };
  if (result.state?.lastAssistantStopReason === "error") return { status: "failed", phase: "provider error" };
  return { status: "failed", phase: "pi exited non-zero" };
}

/**
 * Race-free lifecycle wrapper for a per-job RPC control server.
 *
 * Ensures that even if Pi exits before `startControlServer()` finishes binding
 * its loopback socket, `close()` awaits the in-flight promise, immediately
 * shuts the server down, prevents stale `controllable: true` writes, and
 * removes `control.json`.
 */
function createControlLifecycle(jobId) {
  let startPromise = null;
  let closing = false;
  let closed = false;

  return {
    start(controller) {
      if (!jobId || closing || startPromise) return;
      startPromise = startControlServer(jobId, controller)
        .then((srv) => {
          if (closing) {
            return srv.close().then(() => null);
          }
          try {
            updateMeta(jobId, { controllable: true }, { onlyIfNonTerminal: true });
          } catch {
            /* best effort */
          }
          return srv;
        })
        .catch(() => null);
    },

    async close() {
      closing = true;
      if (closed) return;
      closed = true;
      const srv = startPromise ? await startPromise : null;
      if (srv) {
        await srv.close();
      } else if (jobId) {
        removeControlFile(jobId);
      }
    },
  };
}

/**
 * Run in the foreground: progress on stderr, model text (or JSON) on stdout.
 * Registers a live job entry at start (best-effort) so `status`, `log`,
 * `steer`, `follow-up`, `abort`, and `--resume-last` work seamlessly on
 * foreground runs as well as `--background` runs.
 * @param {object} o
 */
async function runForeground({ kind, prompt, invocation, flags, cwd, captureOutput }) {
  const started = Date.now();
  const startedAt = new Date(started).toISOString();
  const asJson = flagBool(flags, "json");
  const quiet = flagBool(flags, "quiet");
  const stallWarnMs = resolveStallWarnMs(flags);

  const outputFile = flagString(flags, "output");
  const resolvedOutputFile = outputFile ? path.resolve(cwd, outputFile) : null;

  // Register the foreground job at start (best-effort) so live status & RPC steering work.
  let jobId = null;
  let logStream = null;
  try {
    const id = newJobId(kind);
    createJob({
      id,
      kind,
      mode: "foreground",
      runMode: invocation.mode,
      cwd,
      prompt: oneLine(prompt || "", 400),
      model: invocation.model,
      preset: invocation.preset,
      promptFile: invocation.promptFile,
      outputFile: resolvedOutputFile,
      status: "running",
      phase: "starting",
      pid: process.pid,
      childPid: null,
      controllable: false,
      stallWarnMs,
      toolCalls: 0,
      turns: 0,
      createdAt: startedAt,
      startedAt,
      jobsRoot: jobsRoot(),
    });
    jobId = id;
    logStream = fs.createWriteStream(paths(id).log, { flags: "a" });
    logStream.on("error", () => {
      /* best effort log stream */
    });
  } catch {
    jobId = null;
    logStream = null;
  }

  if (jobId && !asJson) {
    warn(`job ${shortJobId(jobId)} (${invocation.mode})`);
  }

  const updateSnapshot = createSnapshotUpdater(jobId);
  const progressStream = quiet ? null : process.stderr;
  const control = createControlLifecycle(jobId);
  let detachStdin = () => {};

  const runOptions = {
    args: invocation.args,
    cwd,
    timeoutMs: timeoutMs(flags, 30 * 60 * 1000),
    stallWarnMs,
    progressStream,
    rawStream: logStream,
    onSpawn: (child) => {
      if (jobId && child.pid) {
        try {
          updateMeta(jobId, { childPid: child.pid }, { onlyIfNonTerminal: true });
        } catch {
          /* best effort */
        }
      }
    },
    onEvent: (state, event) => {
      updateSnapshot(state, event);
    },
    onStall: quiet && !asJson ? ({ warning }) => warn(`warning: possible stall (${warning})`) : null,
  };

  let result;
  try {
    if (invocation.mode === "rpc") {
      result = await runPiRpc({
        ...runOptions,
        prompt: invocation.prompt,
        onControlReady: (controller) => {
          detachStdin = attachStdinControl(controller);
          control.start(controller);
        },
      });
    } else {
      result = await runPi(runOptions);
    }
  } finally {
    detachStdin();
    await control.close();
    await closeStream(logStream);
  }

  const durationMs = Date.now() - started;
  const finishedAt = new Date().toISOString();
  const text = result.state.text || "";
  const outcome = terminalOutcome(result);

  let outputFileError = null;
  if (resolvedOutputFile && text.trim()) {
    try {
      fs.mkdirSync(path.dirname(resolvedOutputFile), { recursive: true });
      fs.writeFileSync(resolvedOutputFile, text);
      warn(`output written to ${resolvedOutputFile}`);
    } catch (error) {
      // Never let an unwritable --output path skip the terminal job-state update below.
      outputFileError = `could not write --output file ${resolvedOutputFile}: ${error.message}`;
      warn(outputFileError);
    }
  }

  const finalUsage = effectiveUsage(result.state);

  // Record terminal job state (best-effort).
  if (jobId) {
    try {
      updateMeta(
        jobId,
        {
          status: outcome.status,
          phase: outcome.phase,
          phaseDetail: null,
          activeTool: null,
          controllable: false,
          aborted: Boolean(result.aborted),
          exitCode: result.code,
          sessionId: result.state.sessionId,
          toolCalls: result.state.toolCalls,
          turns: result.state.turns,
          lastTool: result.state.lastTool,
          lastEventAt: result.state.lastEventAt,
          steersSent: result.state.steersSent,
          followUpsSent: result.state.followUpsSent,
          usage: finalUsage,
          ...(result.state.contextUsage ? { contextUsage: result.state.contextUsage } : {}),
          ...(result.state.errors.length ? { errors: result.state.errors.slice(-5) } : {}),
          ...(outputFileError ? { outputFileError } : {}),
          finishedAt,
          stderr: result.stderr ? result.stderr.slice(-4000) : null,
        },
        { onlyIfNonTerminal: true },
      );
      if (text) fs.writeFileSync(paths(jobId).output, text);
    } catch {
      /* never fail a foreground run if the job store is unwritable */
    }
  }

  if (asJson) {
    process.stdout.write(
      `${JSON.stringify(
        {
          ok: result.code === 0,
          jobId,
          kind,
          runMode: invocation.mode,
          exitCode: result.code,
          timedOut: result.timedOut,
          aborted: Boolean(result.aborted),
          durationMs,
          sessionId: result.state.sessionId,
          model: invocation.model,
          tools: invocation.preset,
          turns: result.state.turns,
          toolCalls: result.state.toolCalls,
          steersSent: result.state.steersSent,
          followUpsSent: result.state.followUpsSent,
          usage: finalUsage,
          ...(result.state.contextUsage ? { contextUsage: result.state.contextUsage } : {}),
          errors: result.state.errors,
          toolErrors: result.state.toolErrors,
          ...(outputFileError ? { outputFileError } : {}),
          text,
          stderr: result.stderr || null,
        },
        null,
        2,
      )}\n`,
    );
  } else {
    if (captureOutput && text.trim()) {
      process.stdout.write(text.endsWith("\n") ? text : `${text}\n`);
    } else if (captureOutput && !result.aborted && !result.terminatedBySignal) {
      warn("pi returned no text");
    }

    const usage = formatUsage(finalUsage);
    const label = result.timedOut
      ? "timed out"
      : result.terminatedBySignal
        ? "cancelled"
        : result.aborted
          ? "aborted"
          : result.code === 0
            ? "done"
            : `pi exited ${result.code}`;
    const footer = [
      label,
      formatDuration(durationMs),
      `${result.state.toolCalls} tool call${result.state.toolCalls === 1 ? "" : "s"}`,
      result.state.steersSent ? `${result.state.steersSent} steer${result.state.steersSent === 1 ? "" : "s"}` : null,
      usage,
      result.state.sessionId ? `session ${result.state.sessionId.slice(0, 8)}` : null,
    ]
      .filter(Boolean)
      .join(" \u00b7 ");
    warn(footer);
    if (result.stderr) warn(result.stderr.split("\n").slice(-5).join("\n"));
    else if (result.state.errors.length) warn(result.state.errors.slice(-3).join("\n"));
    else if (result.code !== 0 && result.state.toolErrors.length) {
      warn(result.state.toolErrors.slice(-3).join("\n"));
    }
  }

  return result.code;
}

/**
 * Detach a background job and return its id immediately.
 * @param {object} o
 */
function launchBackground({ kind, prompt, invocation, flags, cwd }) {
  const id = newJobId(kind);
  const rawOutput = flagString(flags, "output");
  const outputFile = rawOutput ? path.resolve(cwd, rawOutput) : null;
  const stallWarnMs = resolveStallWarnMs(flags);

  createJob({
    id,
    kind,
    mode: "background",
    runMode: invocation.mode,
    cwd,
    prompt: oneLine(prompt, 400),
    model: invocation.model,
    preset: invocation.preset,
    promptFile: invocation.promptFile,
    outputFile,
    timeoutMs: timeoutMs(flags, 60 * 60 * 1000),
    stallWarnMs,
    controllable: false,
    jobsRoot: jobsRoot(),
  });
  // Keep bulky argv and full RPC prompt outside meta.json.
  writeArgv(id, invocation.args);
  if (invocation.mode === "rpc") {
    writePrompt(id, invocation.prompt);
  }

  const child = spawn(process.execPath, [SELF, "__run", id], {
    cwd,
    detached: true,
    stdio: "ignore",
    windowsHide: true,
    env: { ...process.env },
  });
  child.unref();

  // Atomically transition starting -> running only if the detached child has
  // not already updated (or finished) the job, preventing a fast-exit TOCTOU race.
  const finalMeta = updateMeta(
    id,
    {
      pid: child.pid ?? null,
      status: child.pid ? "running" : "failed",
      phase: child.pid ? "launched" : "failed to spawn background worker",
      startedAt: new Date().toISOString(),
      ...(child.pid ? {} : { finishedAt: new Date().toISOString(), exitCode: 1 }),
    },
    { onlyIfStatus: ["starting"] },
  );
  const failedToLaunch = !child.pid && finalMeta?.status === "failed";

  if (flagBool(flags, "json")) {
    process.stdout.write(
      `${JSON.stringify({ jobId: id, status: finalMeta?.status ?? "failed", meta: publicMeta(finalMeta) }, null, 2)}\n`,
    );
  } else if (failedToLaunch) {
    warn(`failed to start pi ${kind} job ${id}`);
  } else {
    process.stdout.write(`Started pi ${kind} job ${id} (${invocation.mode})\n`);
    process.stdout.write(`  status:  node "${SELF}" status ${id}\n`);
    if (invocation.mode === "rpc") {
      process.stdout.write(`  steer:   node "${SELF}" steer --job ${id} -- "<instruction>"\n`);
      process.stdout.write(`  abort:   node "${SELF}" abort ${id}\n`);
    }
    process.stdout.write(`  result:  node "${SELF}" result ${id}\n`);
    process.stdout.write(`  cancel:  node "${SELF}" cancel ${id}\n`);
  }

  return failedToLaunch ? 1 : 0;
}

// ---------------------------------------------------------------------------
// commands
// ---------------------------------------------------------------------------

function cmdSetup(flags, cwd = process.cwd()) {
  const report = probeSetup();
  const gitAvailable = isGitRepo(cwd);
  const ready = report.available && report.auth.state === "ready";

  if (flagBool(flags, "json")) {
    process.stdout.write(
      `${JSON.stringify(
        { ...report, gitAvailable, jobsRoot: jobsRoot(), promptsRoot: promptsRoot(), ready },
        null,
        2,
      )}\n`,
    );
    return ready ? 0 : 1;
  }

  const lines = ["## Pi for Antigravity — setup check", ""];
  lines.push(`- Pi CLI: ${report.available ? `\u2705 installed (${report.version})` : "\u274c not found"}`);
  lines.push(`- Resolution: ${report.via}`);
  if (report.available) {
    const authIcon = report.auth.state === "ready" ? "\u2705" : "\u26a0\ufe0f";
    lines.push(`- Auth: ${authIcon} ${report.auth.state}${report.modelRef ? ` (${report.modelRef})` : ""}`);
    if (report.auth.state !== "ready") lines.push(`  \`${oneLine(report.auth.detail, 200)}\``);
    lines.push(`- Git repo: ${gitAvailable ? "yes" : "no (review needs one)"}`);
    lines.push(`- Jobs: ${jobsRoot()}`);
  }
  lines.push("");

  if (!report.available) {
    lines.push("**Next step:** install Pi (`npm install -g --ignore-scripts @earendil-works/pi-coding-agent`), then rerun setup.");
  } else if (report.auth.state === "unconfigured") {
    lines.push(
      "**Next step:** give Pi a default model — run `pi` and pick one with `/model`, or set `PI_SUBAGENT_MODEL`.",
    );
  } else if (report.auth.state !== "ready") {
    lines.push("**Next step:** authenticate Pi by running `pi` once and using `/login`, or run `pi auth login <provider>`.");
  } else {
    lines.push("Ready — review and task delegation are good to go.");
  }

  process.stdout.write(`${lines.join("\n")}\n`);
  return ready ? 0 : 1;
}

function cmdReview(kind, rest, flags, cwd) {
  const focus = flagString(flags, "focus") || rest.join(" ").trim();
  const base = flagString(flags, "base");

  if (!isGitRepo(cwd)) {
    process.stdout.write("Not inside a git repository — nothing for pi to review.\n");
    return 1;
  }

  const target = resolveReviewTarget(cwd, { base });
  if (target.error) {
    warn(target.error);
    return 1;
  }
  if (target.empty) {
    process.stdout.write(`No changes to review (${target.scope}: ${target.summary}).\n`);
    return 0;
  }

  // Untracked files never appear in `git diff`; embed the small ones.
  const untrackedContent = target.untracked.length ? readUntracked(cwd, target.untracked) : "";

  const prompt = buildReviewPrompt({
    cwd,
    target,
    focus,
    preamble: kind === "adversarial-review" ? ADVERSARIAL_PREAMBLE : "",
    untrackedContent,
  });

  const invocation = buildInvocation({ prompt, flags, cwd, forcePreset: "readonly" });
  if (invocation.error) {
    warn(invocation.error);
    return 2;
  }
  const payload = { kind, prompt, invocation, flags, cwd, captureOutput: true };

  return flagBool(flags, "background") ? launchBackground(payload) : runForeground(payload);
}

async function cmdTask(rest, flags, cwd) {
  let prompt = "";
  if (flagBool(flags, "stdin")) {
    if (rest.length > 0) {
      warn("cannot combine --stdin with positional task text");
      return 2;
    }
    const stdinResult = await readStdinText();
    if (stdinResult.error) {
      warn(stdinResult.error);
      return 1;
    }
    prompt = stdinResult.text.trim();
  } else {
    prompt = rest.join(" ").trim();
  }
  if (!prompt) {
    process.stdout.write('No task text. Usage: task [--write] [--shell] [--background] [--stdin | -- "what to do"]\n');
    return 1;
  }

  const invocation = buildInvocation({ prompt, flags, cwd, requireSession: true });
  if (invocation.error) {
    warn(invocation.error);
    return 2;
  }
  const payload = { kind: "task", prompt, invocation, flags, cwd, captureOutput: true };

  return flagBool(flags, "background") ? launchBackground(payload) : runForeground(payload);
}

/**
 * Resolve an optional job reference, refusing to guess.
 *
 * A reference that matches nothing must be an error: falling back to "the
 * newest job" here would let `cancel <typo>` kill an unrelated running job.
 * @param {string | undefined} reference
 * @returns {{ id: string | null, error: string | null }}
 */
function resolveReference(reference) {
  const value = String(reference || "").trim();
  if (!value) return { id: null, error: null };
  const id = resolveJobId(value);
  if (!id) return { id: null, error: `no job matches "${value}" (try \`status --all\`)` };
  return { id, error: null };
}

/**
 * Resolve a job reference from either `--job <id>` or a positional `rest[0]`.
 * Rejects empty positionals, extra positionals, and conflicting values instead
 * of silently falling back to the newest job.
 * @param {string[]} rest
 * @param {Record<string, string | boolean>} flags
 * @returns {{ id: string | null, error: string | null, code: number }}
 */
function resolveJobReference(rest, flags) {
  if (rest.length > 1) {
    return {
      id: null,
      error: `unexpected extra argument${rest.length > 2 ? "s" : ""}: ${rest.slice(1).join(" ")}`,
      code: 2,
    };
  }
  const explicitJob = flagString(flags, "job");
  const hasPositional = rest.length === 1;
  const positional = hasPositional ? String(rest[0] ?? "").trim() : "";
  if (hasPositional && !positional) {
    return {
      id: null,
      error: "job reference cannot be empty",
      code: 2,
    };
  }
  if (explicitJob && positional && explicitJob !== positional) {
    return {
      id: null,
      error: `conflicting job references: --job "${explicitJob}" and "${positional}"`,
      code: 2,
    };
  }
  const resolved = resolveReference(explicitJob || positional);
  return { ...resolved, code: resolved.error ? 1 : 0 };
}

function formatContextUsage(ctx) {
  if (!ctx || !Number.isFinite(ctx.contextWindow) || ctx.contextWindow <= 0) return null;
  const winK = Math.round(ctx.contextWindow / 1000);
  if (Number.isFinite(ctx.percent)) {
    const used = Number.isFinite(ctx.tokens) ? `${ctx.tokens} / ` : "";
    return `${used}${winK}k (${Math.round(ctx.percent)}%)`;
  }
  return `${winK}k window`;
}

function cmdStatus(rest, flags, cwd) {
  const all = flagBool(flags, "all");
  const { id, error, code } = resolveJobReference(rest, flags);
  if (error) {
    warn(error);
    return code;
  }
  const nowMs = Date.now();
  const explicitStallMs = flagString(flags, "stall-warn") !== null ? resolveStallWarnMs(flags) : undefined;

  if (id) {
    const rawMeta = readMeta(id);
    if (!rawMeta) {
      warn(`job ${id} disappeared`);
      return 1;
    }
    const meta = reconcile(rawMeta);
    const running = meta.status === "running" || meta.status === "starting";
    const live = running && !meta.lastEventAt ? liveStats(id) : null;
    const progress = meta.lastTool || live?.lastTool || null;
    const toolCalls = Math.max(Number(meta.toolCalls || 0), Number(live?.toolCalls || 0));
    const controllable = running && hasActiveControl(id);
    const stall = assessStall(meta, { nowMs, thresholdMs: explicitStallMs });
    const phaseLabel = formatPhase(meta, nowMs);

    if (flagBool(flags, "json")) {
      process.stdout.write(
        `${JSON.stringify(
          {
            ...publicMeta(meta),
            toolCalls,
            lastTool: progress,
            controllable,
            silentMs: stall.silentMs,
            activeToolMs: stall.activeToolMs,
            stalled: stall.stalled,
            stallWarning: stall.warning,
            logPath: paths(id).log,
          },
          null,
          2,
        )}\n`,
      );
      return 0;
    }
    const lines = [
      `job:      ${meta.id}`,
      `kind:     ${meta.kind}${meta.mode ? ` (${meta.mode}${meta.runMode ? ` \u00b7 ${meta.runMode}` : ""})` : ""}`,
      `status:   ${meta.status}${phaseLabel ? ` (${phaseLabel})` : ""}`,
      `cwd:      ${meta.cwd}`,
      `model:    ${meta.model || "default"} \u00b7 tools: ${meta.preset || "default"}`,
      `elapsed:  ${elapsedOf(meta)}`,
      `calls:    ${toolCalls}${meta.turns ? ` \u00b7 turns: ${meta.turns}` : ""}`,
    ];
    if (running) {
      const age = formatAge(meta.lastEventAt || meta.startedAt || meta.createdAt, nowMs);
      if (age) lines.push(`activity: last event ${age}${meta.lastEventType ? ` (${meta.lastEventType})` : ""}`);
      if (controllable) lines.push("control:  RPC active (steer / follow-up / abort available)");
    }
    if (meta.steersSent || meta.followUpsSent) {
      const parts = [];
      if (meta.steersSent) parts.push(`${meta.steersSent} steer${meta.steersSent === 1 ? "" : "s"}`);
      if (meta.followUpsSent) parts.push(`${meta.followUpsSent} follow-up${meta.followUpsSent === 1 ? "" : "s"}`);
      lines.push(`interven: ${parts.join(", ")}`);
    }
    if (stall.stalled && stall.warning) {
      lines.push(`warning:  POSSIBLE STALL \u2014 ${stall.warning}`);
    }
    if (progress) lines.push(`last:     ${progress}`);
    if (meta.sessionId) lines.push(`session:  ${meta.sessionId}`);
    if (meta.exitCode !== null && meta.exitCode !== undefined) lines.push(`exit:     ${meta.exitCode}`);
    const usage = formatUsage(meta.usage);
    if (usage) lines.push(`usage:    ${usage}`);
    const ctx = formatContextUsage(meta.contextUsage);
    if (ctx) lines.push(`context:  ${ctx}`);
    if (meta.outputFile) lines.push(`output:   ${meta.outputFile}`);
    if (meta.outputFileError) lines.push(`warning:  ${meta.outputFileError}`);
    lines.push(`log:      ${paths(meta.id).log}`);
    process.stdout.write(`${lines.join("\n")}\n`);
    return 0;
  }

  const jobs = listJobs({ cwd, all });
  if (flagBool(flags, "json")) {
    const enriched = jobs.map((job) => {
      const running = job.status === "running" || job.status === "starting";
      const stall = assessStall(job, { nowMs, thresholdMs: explicitStallMs });
      return {
        ...publicMeta(job),
        controllable: running && hasActiveControl(job.id),
        silentMs: stall.silentMs,
        stalled: stall.stalled,
        stallWarning: stall.warning,
      };
    });
    process.stdout.write(`${JSON.stringify(enriched, null, 2)}\n`);
    return 0;
  }
  if (jobs.length === 0) {
    process.stdout.write(all ? "No pi jobs recorded yet.\n" : "No pi jobs for this directory. Use --all to see every job.\n");
    return 0;
  }

  const rows = jobs.map((job) => {
    const running = job.status === "running" || job.status === "starting";
    const live = running && !job.lastEventAt ? liveStats(job.id) : null;
    const stall = assessStall(job, { nowMs, thresholdMs: explicitStallMs });
    const toolCalls = Math.max(Number(job.toolCalls || 0), Number(live?.toolCalls || 0));
    const statusCell = running && stall.stalled ? "running (stalled?)" : job.status;
    const activityCell = running
      ? oneLine(formatPhase(job, nowMs) || live?.lastTool || "-", 36)
      : oneLine(job.lastTool || "-", 36);
    return [
      shortJobId(job.id),
      job.kind,
      statusCell,
      elapsedOf(job),
      String(toolCalls),
      activityCell,
      oneLine(job.prompt || "", 44),
    ];
  });
  process.stdout.write(
    `${table(["job", "kind", "status", "elapsed", "tools", "phase/last", "prompt"], rows)}\n`,
  );
  return 0;
}

function cmdResult(rest, flags, cwd) {
  const { id, error, code } = resolveJobReference(rest, flags);
  if (error) {
    warn(error);
    return code;
  }

  const rawMeta = id ? readMeta(id) : newestJob({ cwd, status: TERMINAL_STATES });
  const meta = rawMeta ? reconcile(rawMeta) : null;
  if (!meta) {
    process.stdout.write(id ? `Job ${id} has no record.\n` : "No finished pi job to show.\n");
    return 1;
  }

  const text = readOutput(meta.id);
  if (flagBool(flags, "json")) {
    process.stdout.write(`${JSON.stringify({ ...publicMeta(meta), text }, null, 2)}\n`);
    return meta.status === "finished" ? 0 : 1;
  }

  if (!text.trim()) {
    process.stdout.write(`Job ${meta.id} (${meta.status}) produced no output.\n`);
    if (Array.isArray(meta.errors) && meta.errors.length) {
      process.stdout.write(`\nErrors:\n${meta.errors.join("\n")}\n`);
    }
    const tail = tailLog(meta.id, 10);
    if (tail) process.stdout.write(`\nLast log lines:\n${tail}\n`);
    // A run that died before pi started (bad argv, missing binary) leaves no
    // log at all — its only evidence is the captured stderr.
    else if (meta.stderr) process.stdout.write(`\npi stderr:\n${meta.stderr}\n`);
    else if (meta.phase === "process exited without reporting completion") {
      process.stdout.write(
        "\nHint: the background worker exited before writing any log. On Windows or in managed tool shells (such as Antigravity run_command), closing the parent shell can terminate detached child processes. Run without --background and let the host manage async execution instead.\n",
      );
    }
    return 1;
  }

  process.stdout.write(text.endsWith("\n") ? text : `${text}\n`);
  const usage = formatUsage(meta.usage);
  warn(
    [
      `job ${shortJobId(meta.id)}`,
      meta.status,
      elapsedOf(meta),
      `${meta.toolCalls ?? 0} tool calls`,
      usage,
    ]
      .filter(Boolean)
      .join(" \u00b7 "),
  );
  if (meta.status !== "finished" && Array.isArray(meta.errors) && meta.errors.length) {
    warn(`errors: ${meta.errors.join("; ")}`);
  }
  if (meta.outputFileError) warn(meta.outputFileError);
  return meta.status === "finished" ? 0 : 1;
}

async function cmdCancel(rest, flags, cwd) {
  const { id, error, code } = resolveJobReference(rest, flags);
  if (error) {
    warn(`${error} — nothing cancelled`);
    return code;
  }

  const rawMeta = id ? readMeta(id) : newestJob({ cwd, status: ["running", "starting"] });
  const meta = rawMeta ? reconcile(rawMeta) : null;
  if (!meta) {
    process.stdout.write("No running pi job to cancel.\n");
    return 0;
  }
  if (meta.status !== "running" && meta.status !== "starting") {
    process.stdout.write(`Job ${meta.id} is already ${meta.status}.\n`);
    return 0;
  }

  const live = liveStats(meta.id);
  // Atomically claim the terminal `cancelled` state BEFORE sending signals so a
  // foreground runner or background worker cannot race ahead and record `failed`
  // when its child exits on SIGTERM. If the job finished just before this call,
  // `onlyIfNonTerminal` preserves that terminal state and avoids signalling a
  // finished (or recycled) PID.
  const updated = updateMeta(
    meta.id,
    {
      status: "cancelled",
      phase: "stopped by user",
      phaseDetail: null,
      activeTool: null,
      controllable: false,
      toolCalls: Math.max(Number(meta.toolCalls || 0), live.toolCalls),
      finishedAt: new Date().toISOString(),
    },
    { onlyIfNonTerminal: true },
  );
  if (!updated) {
    process.stdout.write(`Job ${meta.id} no longer exists.\n`);
    return 0;
  }
  if (updated.status !== "cancelled") {
    process.stdout.write(`Job ${meta.id} is already ${updated.status}.\n`);
    return 0;
  }

  removeControlFile(meta.id);
  // SIGTERM first, SIGKILL after a grace period on POSIX, so a Pi (or child)
  // that ignores SIGTERM cannot keep running orphaned in the background.
  const targetPid = updated.pid ?? meta.pid;
  const targetChildPid = updated.childPid ?? meta.childPid;
  await Promise.all([
    killTreeAndWait(targetPid),
    targetChildPid && targetChildPid !== targetPid ? killTreeAndWait(targetChildPid) : Promise.resolve(),
  ]);
  // Re-check in case a child was spawned right before the runner exited, and
  // remove any control.json written while the runner was tearing down.
  const latestChildPid = readMeta(meta.id)?.childPid;
  if (latestChildPid && latestChildPid !== targetPid && latestChildPid !== targetChildPid) {
    await killTreeAndWait(latestChildPid);
  }
  removeControlFile(meta.id);
  process.stdout.write(`Cancelled ${meta.id}\n`);
  return 0;
}

const MAX_STDIN_CONTROL_BYTES = 1024 * 1024; // 1 MiB

/**
 * Read UTF-8 text from piped stdin (used by `--stdin` on `task` / `steer` / `follow-up`).
 * Fails fast on an interactive TTY instead of hanging waiting for EOF.
 */
function readStdinText() {
  if (process.stdin.isTTY) {
    return Promise.resolve({
      text: "",
      error: "--stdin requires piped or redirected input (stdin is an interactive TTY)",
    });
  }
  return new Promise((resolve) => {
    const chunks = [];
    let totalBytes = 0;
    let settled = false;
    const done = (result) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    process.stdin.on("data", (chunk) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), "utf8");
      totalBytes += buf.length;
      if (totalBytes > MAX_STDIN_CONTROL_BYTES) {
        process.stdin.pause();
        done({ text: "", error: `stdin message exceeds ${MAX_STDIN_CONTROL_BYTES}-byte limit` });
        return;
      }
      chunks.push(buf);
    });
    process.stdin.on("end", () => done({ text: Buffer.concat(chunks).toString("utf8"), error: null }));
    process.stdin.on("error", (err) => done({ text: "", error: `failed to read stdin: ${err.message}` }));
  });
}

const JOB_ID_PREFIX_RE = /^(?:task|review|adversarial-review)(?:-\d{4}-|\u2026|\.\.\.)/;
const BARE_JOB_SUFFIX_RE = /^[0-9a-f]{6}$/i;

/**
 * Resolve target running job and optional message for `steer`, `follow-up`, and `abort`.
 */
async function resolveControlTarget(rest, flags, cwd, { needsMessage = false } = {}) {
  const explicitJob = flagString(flags, "job");
  let id = null;
  let messageTokens = rest;

  if (!needsMessage || flagBool(flags, "stdin")) {
    const resolved = resolveJobReference(rest, flags);
    if (resolved.error) return { error: resolved.error, code: resolved.code };
    id = resolved.id;
    messageTokens = [];
  } else if (explicitJob) {
    const resolved = resolveReference(explicitJob);
    if (resolved.error) return { error: resolved.error, code: 1 };
    id = resolved.id;
  } else if (rest.length >= 2) {
    // Only treat the first word as a job reference when it LOOKS like one;
    // otherwise `steer review the auth flow` would swallow "review".
    const first = rest[0];
    if (isSafeJobId(first) && readMeta(first)) {
      id = first;
      messageTokens = rest.slice(1);
    } else if (JOB_ID_PREFIX_RE.test(first)) {
      const matched = resolveJobId(first);
      if (!matched) return { error: `no job matches "${first}" (try \`status --all\`)` };
      id = matched;
      messageTokens = rest.slice(1);
    } else if (BARE_JOB_SUFFIX_RE.test(first)) {
      // A bare 6-hex suffix could also be an ordinary word ("decade"); accept it
      // only when it identifies exactly one *live* job (reconciled so a dead
      // zombie job on disk never swallows the message).
      const matched = resolveJobId(first);
      const rawCandidate = matched ? readMeta(matched) : null;
      const candidate = rawCandidate ? reconcile(rawCandidate) : null;
      if (candidate && (candidate.status === "running" || candidate.status === "starting")) {
        id = matched;
        messageTokens = rest.slice(1);
      }
    }
  }

  let message = "";
  if (needsMessage) {
    if (flagBool(flags, "stdin")) {
      const stdinResult = await readStdinText();
      if (stdinResult.error) return { error: stdinResult.error };
      message = stdinResult.text.trim();
    } else {
      message = messageTokens.join(" ").trim();
    }
    if (!message) {
      return { error: "message cannot be empty (pass text as argument or via --stdin)" };
    }
  }

  const rawMeta = id ? readMeta(id) : newestJob({ cwd, status: ["running", "starting"] });
  const meta = rawMeta ? reconcile(rawMeta) : null;
  if (!meta) {
    return { error: id ? `job ${id} not found` : "no running pi job in this directory (pass a job id or --job <id>)" };
  }
  if (meta.status !== "running" && meta.status !== "starting") {
    return { error: `job ${meta.id} is already ${meta.status} and cannot receive live control commands` };
  }

  return { meta, message, error: null };
}

async function cmdControlMessage(action, rest, flags, cwd) {
  const label = action === "follow_up" ? "follow-up" : action;
  const target = await resolveControlTarget(rest, flags, cwd, { needsMessage: true });
  if (target.error) {
    warn(target.error);
    return target.code ?? 1;
  }

  const res = await sendControl(target.meta.id, { action, message: target.message });
  if (flagBool(flags, "json")) {
    process.stdout.write(`${JSON.stringify({ jobId: target.meta.id, action, ...res }, null, 2)}\n`);
    return res.ok ? 0 : 1;
  }
  if (!res.ok) {
    warn(`${label} failed for ${target.meta.id}: ${res.error || "unknown error"}`);
    return 1;
  }
  const disposition = res.data?.disposition ? ` (${res.data.disposition})` : "";
  process.stdout.write(`Sent ${label} to ${shortJobId(target.meta.id)}${disposition}\n`);
  return 0;
}

async function cmdAbort(rest, flags, cwd) {
  const target = await resolveControlTarget(rest, flags, cwd, { needsMessage: false });
  if (target.error) {
    warn(target.error);
    return target.code ?? 1;
  }

  const bashOnly = flagBool(flags, "bash");
  const clearQueue = !flagBool(flags, "keep-queue");
  const res = await sendControl(target.meta.id, { action: "abort", bashOnly, clearQueue });

  if (flagBool(flags, "json")) {
    process.stdout.write(`${JSON.stringify({ jobId: target.meta.id, action: bashOnly ? "abort_bash" : "abort", ...res }, null, 2)}\n`);
    return res.ok ? 0 : 1;
  }
  if (!res.ok) {
    warn(`abort failed for ${target.meta.id}: ${res.error || "unknown error"}`);
    return 1;
  }
  if (bashOnly) {
    process.stdout.write(`Aborted active bash command in ${shortJobId(target.meta.id)}\n`);
  } else {
    process.stdout.write(`Aborted ${shortJobId(target.meta.id)} (session preserved)\n`);
  }
  return 0;
}

function cmdLog(rest, flags, cwd) {
  const { id: resolved, error, code } = resolveJobReference(rest, flags);
  if (error) {
    warn(error);
    return code;
  }
  const id = resolved || newestJob({ cwd })?.id;
  if (!id) {
    process.stdout.write("No pi job for this directory.\n");
    return 1;
  }
  const tail = Number(flagString(flags, "tail") || 40);
  const count = Number.isFinite(tail) && tail > 0 ? tail : 40;
  const content = flagBool(flags, "summary") ? formatLogSummary(readRawLog(id), count) : tailLog(id, count);
  process.stdout.write(content ? `${content}\n` : `Job ${id} has no log yet.\n`);
  return 0;
}

function cmdPrune(flags) {
  const days = Number(flagString(flags, "days") || 14);
  const window = Number.isFinite(days) && days >= 0 ? days : 14;
  const removed = pruneJobs(window);
  const files = prunePromptFiles(window);
  process.stdout.write(`Pruned ${removed} finished job${removed === 1 ? "" : "s"} older than ${window} days.\n`);
  if (files) process.stdout.write(`Pruned ${files} materialised prompt file${files === 1 ? "" : "s"}.\n`);
  return 0;
}

/** Flush and close a writable stream cleanly. */
function closeStream(stream) {
  return new Promise((resolve) => {
    if (!stream || stream.writableEnded) {
      resolve();
      return;
    }
    stream.end(() => resolve());
  });
}

/**
 * Internal: body of a detached background job.
 * @param {string} id
 */
async function runJob(id) {
  const meta = readMeta(id);
  if (!meta) {
    warn(`job ${id} disappeared`);
    return 1;
  }

  const target = paths(id);
  const logStream = fs.createWriteStream(target.log, { flags: "a" });
  logStream.on("error", () => {
    /* best effort log stream (disk full / directory removed must not crash the worker) */
  });
  const startedMeta = updateMeta(
    id,
    { status: "running", phase: "starting", pid: process.pid, startedAt: new Date().toISOString() },
    { onlyIfNonTerminal: true },
  );
  if (!startedMeta || TERMINAL_STATES.includes(startedMeta.status)) {
    await closeStream(logStream);
    return 0;
  }

  // `args` lives in argv.json (older jobs still carry it inside meta).
  const args = readArgv(id) ?? meta.args ?? [];
  const runMode = meta.runMode === "rpc" ? "rpc" : "json";
  let rpcPrompt = null;
  if (runMode === "rpc") {
    rpcPrompt = readPrompt(id);
    if (rpcPrompt === null) {
      await closeStream(logStream);
      removeControlFile(id);
      updateMeta(id, {
        status: "failed",
        phase: "prompt file missing",
        phaseDetail: null,
        activeTool: null,
        controllable: false,
        exitCode: 1,
        finishedAt: new Date().toISOString(),
        stderr: `missing prompt.txt for RPC job ${id}; refusing to run with truncated metadata summary`,
      });
      return 1;
    }
  }
  const updateSnapshot = createSnapshotUpdater(id);
  const control = createControlLifecycle(id);
  let childPid = null;
  let cancelEscalation = null;
  let terminatedBySignal = false;

  const onSignal = () => {
    terminatedBySignal = true;
    if (childPid) {
      if (cancelEscalation) cancelEscalation();
      cancelEscalation = killTreeWithEscalation(childPid);
    }
  };
  process.once("SIGTERM", onSignal);
  process.once("SIGINT", onSignal);

  const runOptions = {
    args,
    cwd: meta.cwd,
    timeoutMs: meta.timeoutMs ?? 0,
    stallWarnMs: Number.isFinite(meta.stallWarnMs) ? meta.stallWarnMs : defaultStallWarnMs(),
    rawStream: logStream,
    onSpawn: (child) => {
      childPid = child.pid ?? null;
      if (childPid) updateMeta(id, { childPid }, { onlyIfNonTerminal: true });
    },
    onEvent: (state, event) => {
      updateSnapshot(state, event);
    },
  };

  try {
    const result =
      runMode === "rpc"
        ? await runPiRpc({
            ...runOptions,
            prompt: rpcPrompt,
            onControlReady: (controller) => {
              control.start(controller);
            },
          })
        : await runPi(runOptions);

    if (cancelEscalation) {
      cancelEscalation();
      cancelEscalation = null;
    }
    await control.close();

    await closeStream(logStream);
    const text = result.state.text || "";
    fs.writeFileSync(target.output, text);
    if (meta.outputFile && text.trim()) {
      try {
        fs.mkdirSync(path.dirname(meta.outputFile), { recursive: true });
        fs.writeFileSync(meta.outputFile, text);
      } catch (error) {
        // An unwritable --output path must not turn a completed run into "failed".
        updateMeta(id, { outputFileError: `could not write --output file ${meta.outputFile}: ${error.message}` });
      }
    }

    const finalUsage = effectiveUsage(result.state);
    if (terminatedBySignal || result.terminatedBySignal) {
      updateMeta(
        id,
        {
          status: "cancelled",
          phase: "stopped by user",
          phaseDetail: null,
          activeTool: null,
          controllable: false,
          exitCode: result.code,
          sessionId: result.state.sessionId,
          toolCalls: result.state.toolCalls,
          turns: result.state.turns,
          lastTool: result.state.lastTool,
          lastEventAt: result.state.lastEventAt,
          steersSent: result.state.steersSent,
          followUpsSent: result.state.followUpsSent,
          usage: finalUsage,
          ...(result.state.contextUsage ? { contextUsage: result.state.contextUsage } : {}),
          finishedAt: new Date().toISOString(),
        },
        { onlyIfNonTerminal: true },
      );
      return result.code;
    }

    const outcome = terminalOutcome(result);
    updateMeta(
      id,
      {
        status: outcome.status,
        phase: outcome.phase,
        phaseDetail: null,
        activeTool: null,
        controllable: false,
        aborted: Boolean(result.aborted),
        exitCode: result.code,
        sessionId: result.state.sessionId,
        toolCalls: result.state.toolCalls,
        turns: result.state.turns,
        lastTool: result.state.lastTool,
        lastEventAt: result.state.lastEventAt,
        steersSent: result.state.steersSent,
        followUpsSent: result.state.followUpsSent,
        usage: finalUsage,
        ...(result.state.contextUsage ? { contextUsage: result.state.contextUsage } : {}),
        ...(result.state.errors.length ? { errors: result.state.errors.slice(-5) } : {}),
        finishedAt: new Date().toISOString(),
        stderr: result.stderr ? result.stderr.slice(-4000) : null,
      },
      { onlyIfNonTerminal: true },
    );

    return result.code;
  } catch (error) {
    await closeStream(logStream);
    updateMeta(
      id,
      {
        status: "failed",
        phase: "runner error",
        phaseDetail: null,
        activeTool: null,
        controllable: false,
        exitCode: 1,
        finishedAt: new Date().toISOString(),
        stderr: String(error?.stack || error?.message || error).slice(-4000),
      },
      { onlyIfNonTerminal: true },
    );
    return 1;
  } finally {
    await control.close();
    if (cancelEscalation) {
      cancelEscalation();
      cancelEscalation = null;
    }
    process.removeListener("SIGTERM", onSignal);
    process.removeListener("SIGINT", onSignal);
  }
}

// ---------------------------------------------------------------------------
// help
// ---------------------------------------------------------------------------

function printHelp() {
  process.stdout.write(
    `pi-runner v${runnerVersion()} — delegate Antigravity work to the local Pi coding agent

Usage:
  node pi-runner.mjs <command> [options] [prompt...]

Commands:
  setup [--json]                         Check pi install, auth, git and job storage
  review [--base <ref>] [-- "<focus>"]          Read-only review of git changes
  adversarial-review [--base <ref>] [-- "<focus>"]  Same, but challenges the design itself
  task [options] -- "<prompt>"                  Delegate a coding/research task to pi
  steer [--job <id>] -- "<instruction>"         Inject a mid-run steering instruction into a running RPC job
  follow-up [--job <id>] -- "<instruction>"     Queue a follow-up instruction after the current run settles
  abort [job-id] [--bash]                Gracefully abort a running RPC job (or only its active bash tool)
  status [job-id] [--all] [--json]       List jobs or show live phase, cost, and stall warnings
  result [job-id] [--json]               Print a finished job's output
  cancel [job-id]                        Force-kill a running job and its process tree
  log [job-id] [--tail <n>] [--summary]  Tail a job's raw NDJSON log or readable summary
  prune [--days <n>]                     Delete old finished jobs and temp prompts
  help                                   Show this help text

Options:
  --write            Allow file edits (enables edit,write; keeps bash,powershell disabled)
  --shell            Allow command execution (enables bash,powershell; combine with --write for both)
  --tools <list>     Explicit tool allowlist, overrides --write/--shell
  --mode <rpc|json>  Pi protocol mode (default: rpc; json for one-shot batch mode)
  --background       Detach as a background job and return its id
  --job <id>         Explicit target job id (status / result / log / cancel / steer / follow-up / abort)
  --stdin            Read task / steer / follow-up text from stdin
  --bash             With abort: interrupt only the active bash command, keep the turn alive
  --keep-queue       With abort: keep queued steer / follow-up messages
  --summary          With log: render a compact human-readable timeline instead of raw NDJSON
  --stall-warn <sec> Warn when no new events arrive for n seconds (0 disables; default 300)
  --base <ref>       Review everything the worktree has beyond <ref>
  --focus <text>     Extra review focus (same as a trailing focus argument)
  --resume-last      Continue the newest pi session in this directory
  --session-id <id>  Continue a specific pi session
  --cwd <dir>        Run against another directory (default: current one)
  --model <id>       Model for this run (default: pi's configured default)
  --thinking <lvl>   Thinking level (off|minimal|low|medium|high|xhigh|max)
  --timeout <sec>    Kill the run after n seconds (0 disables; default 1800 foreground, 3600 background)
  --lean             Skip extensions, MCP, skills, prompt templates and enforce strict --tools allowlist
  --no-project-trust Ignore project-local files (pi's --no-approve)
  --output <file>    Also write the result text to a file (works with --background)
  --json             Machine-readable output (setup, status, result, review, task, steer, follow-up, abort)
  --quiet            Suppress per-tool progress on stderr (keeps job ID, stall warnings, and summary footer)
  -h, --help         Show this help text
  -v, --version      Print runner version

  Value options accept both \`--flag value\` and \`--flag=value\` (boolean flags do not take \`=value\`).
  Reviews are always read-only: --write, --shell and --tools are ignored there.
  Unknown options are rejected instead of being forwarded to pi.

Environment:
  PI_BIN                     Path to the pi binary if it is not on PATH
  PI_SUBAGENT_MODEL          Default model for delegated runs
  PI_SUBAGENT_MODE           Default protocol mode: rpc (default) or json
  PI_SUBAGENT_STALL_SEC      Silence threshold in seconds before stall warnings (default: 300; 0 disables)
  PI_SUBAGENT_JOBS           Override the job store directory
  PI_SUBAGENT_LOG_UI         Set to 1 to include noisy TUI setStatus events in pi.log
  PI_SUBAGENT_PROMPTS        Override where oversized prompts are materialised
  PI_SUBAGENT_MAX_ARG_BYTES  Override the argv byte budget for prompt materialisation (json mode)
  PI_CODING_AGENT_DIR        Pi config dir (default: ~/.pi/agent)

Examples:
  node pi-runner.mjs setup
  node pi-runner.mjs review --base main
  node pi-runner.mjs task --write -- "fix the failing test in tests/auth.test.js"
  node pi-runner.mjs task --write --shell --background -- "refactor the parser"
  node pi-runner.mjs steer -- "keep the public API intact and only fix the edge case"
  node pi-runner.mjs abort --bash
  node pi-runner.mjs log --summary
`,
  );
}

// ---------------------------------------------------------------------------
// entry point
// ---------------------------------------------------------------------------

async function main(argv) {
  const { command, flags, rest, unknown, missingValue } = parseArgv(argv);

  if (flagBool(flags, "version") || command === "version") {
    process.stdout.write(`${runnerVersion()}\n`);
    return 0;
  }

  if (flagBool(flags, "help")) {
    printHelp();
    return 0;
  }

  if (unknown.length) {
    warn(`unknown option${unknown.length === 1 ? "" : "s"}: ${unknown.join(", ")}`);
    process.stdout.write(`Run \`node "${SELF}" help\` to see the supported options.\n`);
    return 2;
  }

  if (missingValue.length) {
    warn(`missing value for option${missingValue.length === 1 ? "" : "s"}: ${missingValue.join(", ")}`);
    process.stdout.write(`Run \`node "${SELF}" help\` to see the supported options.\n`);
    return 2;
  }

  const cwd = path.resolve(flagString(flags, "cwd") || process.cwd());

  switch (command) {
    case "setup":
      return cmdSetup(flags, cwd);
    case "review":
      return cmdReview("review", rest, flags, cwd);
    case "adversarial-review":
      return cmdReview("adversarial-review", rest, flags, cwd);
    case "task":
      return cmdTask(rest, flags, cwd);
    case "steer":
      return cmdControlMessage("steer", rest, flags, cwd);
    case "follow-up":
      return cmdControlMessage("follow_up", rest, flags, cwd);
    case "abort":
      return cmdAbort(rest, flags, cwd);
    case "status":
      return cmdStatus(rest, flags, cwd);
    case "result":
      return cmdResult(rest, flags, cwd);
    case "cancel":
      return cmdCancel(rest, flags, cwd);
    case "log":
      return cmdLog(rest, flags, cwd);
    case "prune":
      return cmdPrune(flags);
    case "__run":
      return runJob(rest[0]);
    case "help":
      printHelp();
      return 0;
    default:
      warn(`unknown command: ${command}`);
      printHelp();
      return 1;
  }
}

function sameRealPath(a, b) {
  try {
    return fs.realpathSync(a) === fs.realpathSync(b);
  } catch {
    return path.resolve(a) === path.resolve(b);
  }
}

const invokedDirectly = Boolean(process.argv[1]) && sameRealPath(process.argv[1], SELF);

if (invokedDirectly) {
  const exitCode = await main(process.argv.slice(2));
  process.exitCode = exitCode;
}

export { main };
