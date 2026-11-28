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
  killTree,
  killTreeWithEscalation,
  probeSetup,
  runPi,
} from "./lib/proc.mjs";
import { buildReviewPrompt, isGitRepo, readUntracked, resolveReviewTarget } from "./lib/git.mjs";
import {
  TERMINAL_STATES,
  createJob,
  jobsRoot,
  liveStats,
  listJobs,
  newJobId,
  newestJob,
  paths,
  publicMeta,
  pruneJobs,
  readArgv,
  readMeta,
  reconcile,
  resolveJobId,
  readOutput,
  tailLog,
  updateMeta,
  writeArgv,
} from "./lib/jobs.mjs";
import { materializePrompt, prunePromptFiles, promptsRoot } from "./lib/prompt.mjs";
import { elapsedOf, formatDuration, formatUsage, oneLine, shortJobId, table, warn } from "./lib/output.mjs";

const SELF = fileURLToPath(import.meta.url);
const ROOT_DIR = path.resolve(path.dirname(SELF), "..");

const VALUE_FLAGS = new Set([
  "model",
  "thinking",
  "timeout",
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

/** Tools preset implied by the delegation flags. */
function presetFromFlags(flags) {
  if (flagBool(flags, "shell")) return "shell";
  if (flagBool(flags, "write")) return "edit";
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

/**
 * Assemble the pi argv plus the metadata the caller wants to report.
 * @param {object} o
 * @returns {{ args: string[], model: string | null, preset: string, sessionId: string | null, promptFile: string | null }}
 */
function buildInvocation({ prompt, flags, cwd, requireSession = false, forcePreset = null }) {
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

  // argv is size-limited by the OS; oversized prompts travel as a temp file.
  const materialized = materializePrompt(prompt, { label: "prompt" });
  if (materialized.file) {
    warn(`prompt is ${materialized.bytes} bytes (over the ${materialized.limit}-byte argv limit) — pi will read it from ${materialized.file}`);
    if (tools && !tools.includes("read")) {
      tools = ["read", ...tools];
      warn('oversized prompt requires file reading — adding "read" to --tools');
    }
  }

  const args = buildPiArgs({
    prompt: materialized.prompt,
    model,
    thinking: flagString(flags, "thinking"),
    preset,
    tools,
    sessionId,
    lean: flagBool(flags, "lean"),
    projectTrust: flagBool(flags, "no-project-trust") ? false : true,
  });

  return { args, model, preset, sessionId, promptFile: materialized.file };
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
 * Run in the foreground: progress on stderr, model text (or JSON) on stdout.
 * Records a lightweight job entry on completion so `--resume-last`, `status`,
 * and `result` work consistently across foreground and background runs.
 * @param {object} o
 */
async function runForeground({ kind, prompt, invocation, flags, cwd, captureOutput }) {
  const started = Date.now();
  const startedAt = new Date(started).toISOString();
  const result = await runPi({
    args: invocation.args,
    cwd,
    timeoutMs: timeoutMs(flags, 30 * 60 * 1000),
    progressStream: flagBool(flags, "quiet") ? null : process.stderr,
  });

  const durationMs = Date.now() - started;
  const finishedAt = new Date().toISOString();
  const text = result.state.text || "";
  const asJson = flagBool(flags, "json");

  const outputFile = flagString(flags, "output");
  const resolvedOutputFile = outputFile ? path.resolve(cwd, outputFile) : null;
  if (resolvedOutputFile && text.trim()) {
    fs.mkdirSync(path.dirname(resolvedOutputFile), { recursive: true });
    fs.writeFileSync(resolvedOutputFile, text);
    warn(`output written to ${resolvedOutputFile}`);
  }

  // Best-effort record so `--resume-last`, `status`, and `result` see foreground runs too.
  try {
    const id = newJobId(kind);
    createJob({
      id,
      kind,
      mode: "foreground",
      cwd,
      prompt: oneLine(prompt || "", 400),
      model: invocation.model,
      preset: invocation.preset,
      promptFile: invocation.promptFile,
      outputFile: resolvedOutputFile,
      status: result.code === 0 ? "finished" : result.timedOut ? "timed_out" : "failed",
      phase: result.timedOut ? "timed out" : result.code === 0 ? "completed" : "pi exited non-zero",
      exitCode: result.code,
      sessionId: result.state.sessionId,
      toolCalls: result.state.toolCalls,
      usage: result.state.usage,
      createdAt: startedAt,
      startedAt,
      finishedAt,
      stderr: result.stderr ? result.stderr.slice(-4000) : null,
      jobsRoot: jobsRoot(),
    });
    if (text) fs.writeFileSync(paths(id).output, text);
  } catch {
    /* never fail a foreground run if the job store is unwritable */
  }

  if (asJson) {
    process.stdout.write(
      `${JSON.stringify(
        {
          ok: result.code === 0,
          kind,
          exitCode: result.code,
          timedOut: result.timedOut,
          durationMs,
          sessionId: result.state.sessionId,
          model: invocation.model,
          tools: invocation.preset,
          toolCalls: result.state.toolCalls,
          usage: result.state.usage,
          errors: result.state.errors,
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
    } else if (captureOutput) {
      warn("pi returned no text");
    }

    const usage = formatUsage(result.state.usage);
    const footer = [
      result.timedOut ? "timed out" : result.code === 0 ? "done" : `pi exited ${result.code}`,
      formatDuration(durationMs),
      `${result.state.toolCalls} tool call${result.state.toolCalls === 1 ? "" : "s"}`,
      usage,
      result.state.sessionId ? `session ${result.state.sessionId.slice(0, 8)}` : null,
    ]
      .filter(Boolean)
      .join(" \u00b7 ");
    warn(footer);
    if (result.stderr) warn(result.stderr.split("\n").slice(-5).join("\n"));
    else if (result.state.errors.length) warn(result.state.errors.slice(-3).join("\n"));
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

  createJob({
    id,
    kind,
    cwd,
    prompt: oneLine(prompt, 400),
    model: invocation.model,
    preset: invocation.preset,
    promptFile: invocation.promptFile,
    outputFile,
    timeoutMs: timeoutMs(flags, 60 * 60 * 1000),
    jobsRoot: jobsRoot(),
  });
  // The argv is big (it carries the prompt), so it stays out of meta.json.
  writeArgv(id, invocation.args);

  const child = spawn(process.execPath, [SELF, "__run", id], {
    cwd,
    detached: true,
    stdio: "ignore",
    windowsHide: true,
    env: { ...process.env },
  });
  child.unref();

  // Only transition starting -> running if the detached child has not already
  // updated (or finished) the job, preventing a fast-exit race from reverting terminal status.
  const current = readMeta(id);
  if (current?.status === "starting") {
    updateMeta(id, {
      pid: child.pid ?? null,
      status: child.pid ? "running" : "failed",
      phase: child.pid ? "launched" : "failed to spawn background worker",
      startedAt: new Date().toISOString(),
      ...(child.pid ? {} : { finishedAt: new Date().toISOString(), exitCode: 1 }),
    });
  }

  const finalMeta = readMeta(id);
  const failedToLaunch = !child.pid && finalMeta?.status === "failed";

  if (flagBool(flags, "json")) {
    process.stdout.write(
      `${JSON.stringify({ jobId: id, status: finalMeta?.status ?? "failed", meta: publicMeta(finalMeta) }, null, 2)}\n`,
    );
  } else if (failedToLaunch) {
    warn(`failed to start pi ${kind} job ${id}`);
  } else {
    process.stdout.write(`Started pi ${kind} job ${id}\n`);
    process.stdout.write(`  status:  node "${SELF}" status ${id}\n`);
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
  const payload = { kind, prompt, invocation, flags, cwd, captureOutput: true };

  return flagBool(flags, "background") ? launchBackground(payload) : runForeground(payload);
}

function cmdTask(rest, flags, cwd) {
  const prompt = rest.join(" ").trim();
  if (!prompt) {
    process.stdout.write('No task text. Usage: task [--write] [--shell] [--background] "what to do"\n');
    return 1;
  }

  const invocation = buildInvocation({ prompt, flags, cwd, requireSession: true });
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

function cmdStatus(rest, flags, cwd) {
  const all = flagBool(flags, "all");
  const { id, error } = resolveReference(rest[0]);
  if (error) {
    warn(error);
    return 1;
  }

  if (id) {
    const rawMeta = readMeta(id);
    if (!rawMeta) {
      warn(`job ${id} disappeared`);
      return 1;
    }
    const meta = reconcile(rawMeta);
    const live = meta.status === "running" || meta.status === "starting" ? liveStats(id) : null;
    const progress = live?.lastTool || null;
    if (flagBool(flags, "json")) {
      process.stdout.write(
        `${JSON.stringify({ ...publicMeta(meta), lastTool: progress, logPath: paths(id).log }, null, 2)}\n`,
      );
      return 0;
    }
    const lines = [
      `job:      ${meta.id}`,
      `kind:     ${meta.kind}`,
      `status:   ${meta.status}${meta.phase ? ` (${meta.phase})` : ""}`,
      `cwd:      ${meta.cwd}`,
      `model:    ${meta.model || "default"} \u00b7 tools: ${meta.preset || "default"}`,
      `elapsed:  ${elapsedOf(meta)}`,
      `calls:    ${live ? live.toolCalls : meta.toolCalls ?? 0}`,
    ];
    if (progress) lines.push(`last:     ${progress}`);
    if (meta.sessionId) lines.push(`session:  ${meta.sessionId}`);
    if (meta.exitCode !== null && meta.exitCode !== undefined) lines.push(`exit:     ${meta.exitCode}`);
    const usage = formatUsage(meta.usage);
    if (usage) lines.push(`usage:    ${usage}`);
    if (meta.outputFile) lines.push(`output:   ${meta.outputFile}`);
    lines.push(`log:      ${paths(meta.id).log}`);
    process.stdout.write(`${lines.join("\n")}\n`);
    return 0;
  }

  const jobs = listJobs({ cwd, all });
  if (flagBool(flags, "json")) {
    process.stdout.write(`${JSON.stringify(jobs.map(publicMeta), null, 2)}\n`);
    return 0;
  }
  if (jobs.length === 0) {
    process.stdout.write(all ? "No pi jobs recorded yet.\n" : "No pi jobs for this directory. Use --all to see every job.\n");
    return 0;
  }

  const rows = jobs.map((job) => {
    const running = job.status === "running" || job.status === "starting";
    const live = running ? liveStats(job.id) : null;
    return [
      shortJobId(job.id),
      job.kind,
      job.status,
      elapsedOf(job),
      String(live ? live.toolCalls : job.toolCalls ?? 0),
      live?.lastTool || "-",
      oneLine(job.prompt || "", 48),
    ];
  });
  process.stdout.write(
    `${table(["job", "kind", "status", "elapsed", "tools", "last", "prompt"], rows)}\n`,
  );
  return 0;
}

function cmdResult(rest, flags, cwd) {
  const { id, error } = resolveReference(rest[0]);
  if (error) {
    warn(error);
    return 1;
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
  return meta.status === "finished" ? 0 : 1;
}

function cmdCancel(rest, cwd) {
  const { id, error } = resolveReference(rest[0]);
  if (error) {
    warn(`${error} — nothing cancelled`);
    return 1;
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
  killTree(meta.pid);
  if (meta.childPid && meta.childPid !== meta.pid) {
    killTree(meta.childPid);
  }
  updateMeta(meta.id, {
    status: "cancelled",
    phase: "stopped by user",
    toolCalls: live.toolCalls,
    finishedAt: new Date().toISOString(),
  });
  process.stdout.write(`Cancelled ${meta.id}\n`);
  return 0;
}

function cmdLog(rest, flags, cwd) {
  const { id: resolved, error } = resolveReference(rest[0]);
  if (error) {
    warn(error);
    return 1;
  }
  const id = resolved || newestJob({ cwd })?.id;
  if (!id) {
    process.stdout.write("No pi job for this directory.\n");
    return 1;
  }
  const tail = Number(flagString(flags, "tail") || 40);
  const content = tailLog(id, Number.isFinite(tail) && tail > 0 ? tail : 40);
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
  updateMeta(id, { status: "running", phase: "running", pid: process.pid, startedAt: new Date().toISOString() });

  // `args` lives in argv.json (older jobs still carry it inside meta).
  const args = readArgv(id) ?? meta.args ?? [];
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

  try {
    const result = await runPi({
      args,
      cwd: meta.cwd,
      timeoutMs: meta.timeoutMs ?? 0,
      rawStream: logStream,
      onSpawn: (child) => {
        childPid = child.pid ?? null;
        if (childPid) updateMeta(id, { childPid });
      },
    });
    if (cancelEscalation) {
      cancelEscalation();
      cancelEscalation = null;
    }

    await closeStream(logStream);
    const text = result.state.text || "";
    fs.writeFileSync(target.output, text);
    if (meta.outputFile && text.trim()) {
      fs.mkdirSync(path.dirname(meta.outputFile), { recursive: true });
      fs.writeFileSync(meta.outputFile, text);
    }

    // Re-read before writing terminal status so an external `cancel` is never overwritten.
    const current = readMeta(id);
    if (TERMINAL_STATES.includes(current?.status)) {
      return result.code;
    }
    if (terminatedBySignal) {
      updateMeta(id, {
        status: "cancelled",
        phase: "stopped by user",
        exitCode: result.code,
        sessionId: result.state.sessionId,
        toolCalls: result.state.toolCalls,
        usage: result.state.usage,
        finishedAt: new Date().toISOString(),
      });
      return result.code;
    }

    updateMeta(id, {
      status: result.code === 0 ? "finished" : result.timedOut ? "timed_out" : "failed",
      phase: result.timedOut ? "timed out" : result.code === 0 ? "completed" : "pi exited non-zero",
      exitCode: result.code,
      sessionId: result.state.sessionId,
      toolCalls: result.state.toolCalls,
      usage: result.state.usage,
      finishedAt: new Date().toISOString(),
      stderr: result.stderr ? result.stderr.slice(-4000) : null,
    });

    return result.code;
  } catch (error) {
    await closeStream(logStream);
    const current = readMeta(id);
    if (!TERMINAL_STATES.includes(current?.status)) {
      updateMeta(id, {
        status: "failed",
        phase: "runner error",
        exitCode: 1,
        finishedAt: new Date().toISOString(),
        stderr: String(error?.stack || error?.message || error).slice(-4000),
      });
    }
    return 1;
  } finally {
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
  setup [--json]                     Check pi install, auth, git and job storage
  review [focus] [--base <ref>]      Read-only review of git changes
  adversarial-review [focus]         Same, but challenges the design itself
  task "<prompt>"                    Delegate a coding/research task to pi
  status [job-id] [--all] [--json]   List jobs or show one job in detail
  result [job-id] [--json]           Print a finished job's output
  cancel [job-id]                    Kill a running job
  log [job-id] [--tail <n>]          Tail a job's raw event log
  prune [--days <n>]                 Delete old finished jobs and temp prompts
  help                               Show this help text

Options:
  --write            Let pi edit files (tools: read,grep,find,ls,edit,write)
  --shell            Also allow command execution (adds bash,powershell)
  --tools <list>     Explicit tool allowlist, overrides --write/--shell
  --background       Detach as a background job and return its id
  --base <ref>       Review everything the worktree has beyond <ref>
  --focus <text>     Extra review focus (same as a trailing focus argument)
  --resume-last      Continue the newest pi session in this directory
  --session-id <id>  Continue a specific pi session
  --cwd <dir>        Run against another directory (default: current one)
  --model <id>       Model for this run (default: pi's configured default)
  --thinking <lvl>   Thinking level (off|minimal|low|medium|high|xhigh|max)
  --timeout <sec>    Kill the run after n seconds (0 disables; default 1800 foreground, 3600 background)
  --lean             Skip extensions, MCP servers, skills and prompt templates
  --no-project-trust Ignore project-local files (pi's --no-approve)
  --output <file>    Also write the result text to a file (works with --background)
  --json             Machine-readable output (setup, status, result, review, task)
  --quiet            Suppress per-tool progress on stderr
  -h, --help         Show this help text
  -v, --version      Print runner version

  Both \`--flag value\` and \`--flag=value\` forms are accepted.
  Reviews are always read-only: --write, --shell and --tools are ignored there.
  Unknown options are rejected instead of being forwarded to pi.

Environment:
  PI_BIN                     Path to the pi binary if it is not on PATH
  PI_SUBAGENT_MODEL          Default model for delegated runs
  PI_SUBAGENT_JOBS           Override the job store directory
  PI_SUBAGENT_PROMPTS        Override where oversized prompts are materialised
  PI_SUBAGENT_MAX_ARG_BYTES  Override the argv byte budget for prompt materialisation
  PI_CODING_AGENT_DIR        Pi config dir (default: ~/.pi/agent)

Examples:
  node pi-runner.mjs setup
  node pi-runner.mjs review --base main
  node pi-runner.mjs task "fix the failing test in tests/auth.test.js" --write
  node pi-runner.mjs task "refactor the parser" --write --shell --background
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
    case "status":
      return cmdStatus(rest, flags, cwd);
    case "result":
      return cmdResult(rest, flags, cwd);
    case "cancel":
      return cmdCancel(rest, cwd);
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
