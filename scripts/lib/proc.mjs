// Resolve and invoke the Pi coding agent CLI.
//
// Host-agnostic on purpose: this module knows nothing about Antigravity. It
// only needs to find a `pi` binary and drive its `--mode rpc` / `--mode json`
// JSONL streams, so the same runtime works from `agy`, a plain terminal, or CI.

import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { formatDuration, oneLine } from "./output.mjs";

/**
 * Conservative ceiling for a single argv entry.
 *
 * A prompt is passed to `pi` as one command-line argument, and both platforms
 * cap that hard: Windows limits the entire command line to 32767 characters,
 * POSIX limits one argument to MAX_ARG_STRLEN (128 KiB on Linux). Anything
 * larger has to be handed over as a file instead — see lib/prompt.mjs.
 */
export const MAX_ARG_BYTES = (() => {
  const override = Number(process.env.PI_SUBAGENT_MAX_ARG_BYTES);
  if (Number.isFinite(override) && override > 0) return override;
  return process.platform === "win32" ? 24_000 : 100_000;
})();

/** Strict tool allowlists used with `--lean`, `review`, or `adversarial-review`. */
export const TOOL_PRESETS = {
  readonly: ["read", "grep", "find", "ls"],
  edit: ["read", "grep", "find", "ls", "edit", "write"],
  shell: ["read", "grep", "find", "ls", "bash", "powershell"],
  full: ["read", "grep", "find", "ls", "edit", "write", "bash", "powershell"],
};

/** Built-in tools excluded per preset when preserving user extensions and MCP tools. */
export const TOOL_EXCLUDES = {
  readonly: ["edit", "write", "bash", "powershell"],
  edit: ["bash", "powershell"],
  shell: ["edit", "write"],
  full: [],
};

const PROBE_TIMEOUT_MS = 15_000;

/**
 * Turn a tool preset or explicit allowlist into Pi CLI tool flags.
 *
 * - Explicit `--tools` always wins.
 * - `strict` (used by `review`/`adversarial-review`) and `lean` emit a strict
 *   `--tools` allowlist so extensions, MCP adapters, and `codemode` cannot be
 *   activated against untrusted diffs.
 * - Normal `task` runs emit incremental `--tools +<preset-tools>` plus
 *   `--exclude-tools` so user-configured extensions, MCP adapters, `tool_search`,
 *   and `codemode` remain available even if a user's `settings.json` alters
 *   built-in defaults. Unknown presets fail closed to `readonly`.
 *
 * @param {{ preset?: string, tools?: string[] | null, lean?: boolean, strict?: boolean }} o
 * @returns {string[]}
 */
export function toolArgs({ preset = "readonly", tools = null, lean = false, strict = false } = {}) {
  if (tools && tools.length > 0) {
    return ["--tools", tools.join(",")];
  }
  const safePreset = Object.hasOwn(TOOL_PRESETS, preset) ? preset : "readonly";
  const allow = TOOL_PRESETS[safePreset];
  if (lean || strict) {
    return ["--tools", allow.join(",")];
  }
  const excludes = TOOL_EXCLUDES[safePreset];
  const args = ["--tools", allow.map((name) => `+${name}`).join(",")];
  if (excludes.length > 0) {
    args.push("--exclude-tools", excludes.join(","));
  }
  return args;
}

/**
 * Resolve how to spawn `pi` on this machine.
 *
 * Node cannot execute the Windows shims directly (`pi` -> ENOENT,
 * `pi.cmd` -> EINVAL, `pi.ps1` -> EFTYPE), and passing arbitrary prompts
 * through `shell: true` lets `cmd.exe` interpret `& | ^ %` as shell syntax.
 * We therefore prefer the real JS entry point (managed install or npm global
 * shim) and invoke it directly with `process.execPath`.
 *
 * @returns {{ cmd: string, prefix: string[], via: string, bin: string, cmdShim?: boolean }}
 */
export function resolvePi() {
  const envBin = (process.env.PI_BIN || "").trim();
  if (envBin) {
    return wrapBinary(envBin, "PI_BIN");
  }

  if (process.platform === "win32") {
    const found = findOnPathWindows(["pi.cmd", "pi.exe", "pi.bat", "pi.ps1", "pi"]);
    if (found) {
      const binDir = path.dirname(found);
      const launcher = path.join(binDir, "pi-launcher.js");
      if (fs.existsSync(launcher)) {
        const cli = resolveManagedCli(binDir);
        if (cli) return { cmd: process.execPath, prefix: [cli], via: "managed-install", bin: found };
        return { cmd: process.execPath, prefix: [launcher], via: "managed-launcher", bin: found };
      }
      return wrapBinary(found, "PATH");
    }
  } else {
    const found = findOnPathPosix("pi");
    if (found) {
      return { cmd: found, prefix: [], via: "PATH", bin: found };
    }
  }

  return { cmd: "pi", prefix: [], via: "PATH (unresolved)", bin: "pi" };
}

/**
 * Given a Windows `.cmd`/`.bat` shim path (e.g. `%APPDATA%\npm\pi.cmd`), try to
 * resolve the underlying Node JS entry point so we can execute it directly
 * without `cmd.exe` (avoiding argument splitting and metacharacter injection).
 *
 * @param {string} shimPath
 * @returns {string | null}
 */
export function resolveNpmShimCli(shimPath) {
  const binDir = path.dirname(shimPath);

  // 1. Parse npm-generated .cmd shim target (e.g. "%dp0%\node_modules\...\cli.js").
  try {
    const content = fs.readFileSync(shimPath, "utf8");
    const match = /["']?(?:%dp0%|%~dp0)[\\/]+([^"'\r\n]+?\.(?:js|mjs|cjs))["']?/i.exec(content);
    if (match) {
      const rel = match[1].replace(/\\/g, path.sep);
      const candidate = path.resolve(binDir, rel);
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        return candidate;
      }
    }
  } catch {
    /* fall through to package lookup */
  }

  // 2. Fallback: standard global npm layout beside the shim.
  try {
    const packageDir = path.join(binDir, "node_modules", "@earendil-works", "pi-coding-agent");
    const pkg = JSON.parse(fs.readFileSync(path.join(packageDir, "package.json"), "utf8"));
    const binField = typeof pkg.bin === "string" ? pkg.bin : pkg.bin?.pi;
    if (!binField) return null;
    const cli = path.resolve(packageDir, binField);
    return fs.existsSync(cli) && fs.statSync(cli).isFile() ? cli : null;
  } catch {
    return null;
  }
}

/**
 * Escape a single argument for `cmd.exe /d /s /c` invoking a `.cmd` / `.bat` shim
 * so shell metacharacters (`& | < > ^ ( ) % ! "`) survive both the outer `/c`
 * parse and the inner batch `%*` expansion literally instead of executing.
 * @param {string} arg
 * @returns {string}
 */
export function quoteCmdArg(arg) {
  // cmd.exe treats CR and LF (including bare `\r`) as command separators; flatten
  // them so the fallback batch path can never split an argument into a second command.
  const str = String(arg ?? "").replace(/\r\n|[\r\n]/g, " ");
  // Escape double quotes for Windows CRT argv parsing, then wrap in quotes.
  const crtQuoted = `"${str.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, "$1$1")}"`;
  // Escape metacharacters twice: once for the outer `cmd.exe /d /s /c` pass and
  // once for the inner `.cmd` shim's `%*` re-parse (where `\"` would otherwise
  // close a quote and expose `& | < >` as live shell operators).
  const escapeCmd = (text) => text.replace(/[()%!^"<>&|]/g, "^$&");
  return escapeCmd(escapeCmd(crtQuoted));
}

/**
 * Build the inner command line for `cmd.exe /d /s /c "<line>"`.
 *
 * The executable path is wrapped in plain double quotes (a Windows path cannot
 * contain `"`), because a caret-escaped quote (`^"`) does NOT delimit a path
 * for cmd.exe and would truncate it at the first space. Arguments go through
 * `quoteCmdArg` so metacharacters stay literal.
 * @param {string} cmd
 * @param {string[]} args
 * @returns {string}
 */
export function buildCmdShimCommandLine(cmd, args) {
  const exe = `"${String(cmd ?? "").replace(/[\r\n"]/g, "")}"`;
  return [exe, ...args.map(quoteCmdArg)].join(" ");
}

/**
 * Build the final `{ cmd, args, windowsVerbatimArguments }` tuple for spawn/spawnSync.
 * @param {ReturnType<typeof resolvePi>} resolved
 * @param {string[]} args
 */
export function buildSpawnSpec(resolved, args) {
  const fullArgs = [...resolved.prefix, ...args];
  if (resolved.cmdShim) {
    const comspec = process.env.ComSpec || "cmd.exe";
    const line = buildCmdShimCommandLine(resolved.cmd, fullArgs);
    return {
      cmd: comspec,
      args: ["/d", "/s", "/c", `"${line}"`],
      windowsVerbatimArguments: true,
    };
  }
  return { cmd: resolved.cmd, args: fullArgs, windowsVerbatimArguments: false };
}

/**
 * Wrap an explicit binary path into a spawnable command.
 * @param {string} bin
 * @param {string} via
 */
function wrapBinary(bin, via) {
  const ext = path.extname(bin).toLowerCase();
  if (ext === ".js" || ext === ".mjs" || ext === ".cjs") {
    return { cmd: process.execPath, prefix: [bin], via, bin };
  }
  if (ext === ".ps1") {
    return {
      cmd: "powershell.exe",
      prefix: ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", bin],
      via,
      bin,
    };
  }
  if (ext === ".cmd" || ext === ".bat") {
    const cli = resolveNpmShimCli(bin);
    if (cli) {
      return { cmd: process.execPath, prefix: [cli], via: `${via} (js-entry)`, bin };
    }
    return { cmd: bin, prefix: [], via, bin, cmdShim: true };
  }
  return { cmd: bin, prefix: [], via, bin };
}

/**
 * Read the managed install (shim dir -> agent dir -> install/current-version)
 * and return the CLI JS entry point, or null when the layout differs.
 * @param {string} binDir e.g. ~/.pi/agent/bin
 * @returns {string | null}
 */
function resolveManagedCli(binDir) {
  try {
    const agentDir = path.dirname(binDir);
    const versionFile = path.join(agentDir, "install", "current-version");
    const version = fs.readFileSync(versionFile, "utf8").trim();
    if (!version || !/^[0-9A-Za-z._+-]+$/.test(version)) return null;
    const packageDir = path.join(
      agentDir,
      "install",
      "releases",
      version,
      "node_modules",
      "@earendil-works",
      "pi-coding-agent",
    );
    const pkg = JSON.parse(fs.readFileSync(path.join(packageDir, "package.json"), "utf8"));
    const binField = typeof pkg.bin === "string" ? pkg.bin : pkg.bin?.pi;
    if (!binField) return null;
    const cli = path.resolve(packageDir, binField);
    return fs.statSync(cli).isFile() ? cli : null;
  } catch {
    return null;
  }
}

/**
 * Search PATH on POSIX systems for an executable file without spawning `which`.
 * @param {string} name
 * @returns {string | null}
 */
function findOnPathPosix(name) {
  const dirs = (process.env.PATH || "").split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    const candidate = path.join(dir, name);
    try {
      if (fs.statSync(candidate).isFile()) {
        fs.accessSync(candidate, fs.constants.X_OK);
        return candidate;
      }
    } catch {
      /* keep looking */
    }
  }
  return null;
}

/**
 * Search PATH on Windows for the first existing candidate name.
 * @param {string[]} names
 * @returns {string | null}
 */
function findOnPathWindows(names) {
  const dirs = (process.env.PATH || "").split(";").filter(Boolean);
  for (const name of names) {
    for (const dir of dirs) {
      const candidate = path.join(dir, name);
      try {
        if (fs.statSync(candidate).isFile()) return candidate;
      } catch {
        /* keep looking */
      }
    }
  }
  return null;
}

/**
 * Read the configured provider/model from `PI_SUBAGENT_MODEL` or Pi's settings.
 * `source` distinguishes explicit env overrides from Pi's own `settings.json`
 * so delegated runs only pass `--model` when explicitly requested.
 * @returns {{ provider: string | null, model: string | null, modelRef: string | null, source: "env" | "settings" | null }}
 */
export function resolveDefaultModel() {
  const envModel = (process.env.PI_SUBAGENT_MODEL || "").trim();
  if (envModel) return { provider: null, model: envModel, modelRef: envModel, source: "env" };

  const agentDir = process.env.PI_CODING_AGENT_DIR || path.join(os.homedir(), ".pi", "agent");
  try {
    const settings = JSON.parse(fs.readFileSync(path.join(agentDir, "settings.json"), "utf8"));
    const provider = typeof settings.defaultProvider === "string" ? settings.defaultProvider : null;
    const model = typeof settings.defaultModel === "string" ? settings.defaultModel : null;
    if (!model) return { provider, model: null, modelRef: null, source: provider ? "settings" : null };
    const modelRef = model.includes("/") || !provider ? model : `${provider}/${model}`;
    return { provider, model, modelRef, source: "settings" };
  } catch {
    return { provider: null, model: null, modelRef: null, source: null };
  }
}

/**
 * Build the `pi` argv for one delegated run.
 *
 * In `json` mode (default), the prompt goes last after `--` so a prompt that
 * starts with a dash is never parsed as a flag. In `rpc` mode, prompts travel
 * over stdin as JSONL `prompt` commands, avoiding OS argv length limits and
 * enabling mid-run `steer` / `follow_up` / `abort`.
 *
 * @param {object} o
 * @param {string} [o.prompt]
 * @param {"json" | "rpc"} [o.mode]
 * @param {string} [o.model]
 * @param {string} [o.thinking]
 * @param {string} [o.preset]
 * @param {string[] | null} [o.tools]
 * @param {string | null} [o.sessionId]
 * @param {boolean} [o.lean] drop extensions/MCP/skills discovery and use strict allowlist
 * @param {boolean} [o.strict] force strict `--tools` allowlist and drop extensions/MCP/skills/prompt templates (read-only reviews of untrusted diffs)
 * @param {boolean} [o.projectTrust] pass --approve (true) or --no-approve (false)
 * @returns {string[]}
 */
export function buildPiArgs(o) {
  const mode = o.mode === "rpc" ? "rpc" : "json";
  const args = mode === "rpc" ? ["--mode", "rpc"] : ["--mode", "json", "-p"];

  args.push(...toolArgs({ preset: o.preset, tools: o.tools, lean: Boolean(o.lean), strict: Boolean(o.strict) }));

  if (o.model) args.push("--model", o.model);
  if (o.thinking) args.push("--thinking", o.thinking);
  if (o.sessionId) args.push("--session-id", o.sessionId);
  // `strict` (read-only reviews of untrusted diffs) must also drop every
  // repo-controlled code/config source, not just tighten the tool allowlist.
  if (o.lean || o.strict) args.push("--no-extensions", "--no-mcp", "--no-skills", "--no-prompt-templates");
  const trust = o.strict ? false : o.projectTrust;
  if (trust === true) args.push("--approve");
  if (trust === false) args.push("--no-approve");

  if (mode !== "rpc") {
    args.push("--", o.prompt);
  }
  return args;
}

/**
 * Parse one JSONL event/response line from `pi --mode rpc` or `pi --mode json`.
 * @param {string} line
 * @returns {object | null}
 */
export function parseEvent(line) {
  const trimmed = line.trim();
  if (!trimmed.startsWith("{")) return null;
  try {
    const value = JSON.parse(trimmed);
    return value && typeof value === "object" && typeof value.type === "string" ? value : null;
  } catch {
    return null;
  }
}

/** Extract the plain-text parts of an assistant message. */
function textOf(message) {
  if (!message || !Array.isArray(message.content)) return "";
  return message.content
    .filter((part) => part && part.type === "text" && typeof part.text === "string")
    .map((part) => part.text)
    .join("");
}

/** One-line summary of a tool call for progress output. */
export function summarizeToolCall(toolName, args) {
  if (!args || typeof args !== "object") return toolName || "tool";
  const keys = ["path", "file_path", "pattern", "query", "command", "url", "prompt", "description"];
  for (const key of keys) {
    const value = args[key];
    if (typeof value === "string" && value.trim()) {
      const flat = value.replace(/\s+/g, " ").trim();
      return `${toolName}(${flat.length > 72 ? flat.slice(0, 69) + "..." : flat})`;
    }
  }
  const first = Object.values(args).find((v) => typeof v === "string" || typeof v === "number");
  if (first === undefined) return toolName || "tool";
  const flat = String(first).replace(/\s+/g, " ").trim();
  return `${toolName}(${flat.length > 72 ? flat.slice(0, 69) + "..." : flat})`;
}

/** Usage object shape shared across state snapshots and persisted job records. */
function emptyUsage() {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, totalTokens: 0, cost: 0 };
}

/** Normalize a provider usage payload into our 7-field numeric shape. */
function parseUsageRecord(raw) {
  if (!raw || typeof raw !== "object") return null;
  const cost = raw.cost;
  const totalCost = typeof cost === "number" ? cost : Number(cost?.total || 0);
  return {
    input: Number(raw.input || 0),
    output: Number(raw.output || 0),
    cacheRead: Number(raw.cacheRead || 0),
    cacheWrite: Number(raw.cacheWrite || 0),
    reasoning: Number(raw.reasoning || 0),
    totalTokens: Number(raw.totalTokens || 0),
    cost: Number.isFinite(totalCost) ? totalCost : 0,
  };
}

/** Add a normalized usage record into a mutable accumulator. */
function addUsage(target, raw) {
  const parsed = parseUsageRecord(raw);
  if (!parsed) return;
  for (const key of ["input", "output", "cacheRead", "cacheWrite", "reasoning", "totalTokens", "cost"]) {
    target[key] += parsed[key];
  }
}

/** Return committed usage plus any in-flight streaming turn usage (falling back to session stats only when events reported none). */
export function effectiveUsage(state) {
  const base = { ...(state?.usage || emptyUsage()) };
  if (state?.currentTurnUsage) {
    addUsage(base, state.currentTurnUsage);
  }
  const fallback = state?.sessionStatsUsage;
  if (base.totalTokens === 0 && base.cost === 0 && fallback && (fallback.totalTokens > 0 || fallback.cost > 0)) {
    return { ...fallback };
  }
  return base;
}

/** Mutable per-run accumulator fed by the event stream. */
export function createRunState() {
  return {
    sessionId: null,
    text: "",
    toolCalls: 0,
    turns: 0,
    phase: "starting",
    phaseDetail: null,
    activeTool: null,
    activeTools: [],
    lastTool: null,
    lastEventAt: null,
    lastEventType: null,
    retry: null,
    pendingSteers: [],
    pendingFollowUps: [],
    steersSent: 0,
    followUpsSent: 0,
    aborted: false,
    settled: false,
    contextUsage: null,
    errors: [],
    toolErrors: [],
    lastAssistantStopReason: null,
    lastAssistantError: null,
    usage: emptyUsage(),
    currentTurnUsage: null,
    sessionStatsUsage: null,
  };
}

const HIGH_SIGNAL_EVENTS = new Set([
  "session",
  "agent_start",
  "turn_start",
  "tool_execution_start",
  "tool_execution_end",
  "turn_end",
  "compaction_start",
  "compaction_end",
  "auto_retry_start",
  "auto_retry_end",
  "queue_update",
  "agent_end",
  "agent_settled",
  "error",
]);

/** Whether an event represents an immediate state transition worth flushing now. */
export function isHighSignalEvent(event) {
  return Boolean(event && HIGH_SIGNAL_EVENTS.has(event.type));
}

/**
 * Fold one event into the run state. Returns a progress line when the event is
 * worth surfacing to the caller, otherwise null.
 * @param {ReturnType<typeof createRunState>} state
 * @param {object} event
 * @param {number} [nowMs]
 * @returns {string | null}
 */
export function applyEvent(state, event, nowMs = Date.now()) {
  if (!event || typeof event.type !== "string") return null;

  // Extension status ticks are UI noise, not model/tool progress.
  if (event.type !== "extension_ui_request") {
    state.lastEventAt = new Date(nowMs).toISOString();
    state.lastEventType = event.type;
  }

  switch (event.type) {
    case "session":
      if (typeof event.id === "string") state.sessionId = event.id;
      return null;

    case "agent_start":
      state.settled = false;
      state.phase = "thinking";
      state.phaseDetail = null;
      return null;

    case "turn_start":
      state.turns += 1;
      state.phase = "thinking";
      state.phaseDetail = null;
      state.activeTools = [];
      state.activeTool = null;
      state.currentTurnUsage = null;
      return null;

    case "message_start":
      if (event.message?.role === "assistant" && !(state.activeTools?.length) && state.phase !== "tool") {
        state.phase = "thinking";
      }
      return null;

    case "message_update": {
      if (event.usage) {
        const parsed = parseUsageRecord(event.usage);
        if (parsed && (parsed.totalTokens > 0 || parsed.cost > 0)) {
          state.currentTurnUsage = parsed;
        }
      }
      const subType = event.assistantMessageEvent?.type;
      if (!(state.activeTools?.length)) {
        if (subType === "thinking_start" || subType === "thinking_delta") {
          state.phase = "thinking";
          state.phaseDetail = null;
        } else if (subType === "text_start" || subType === "text_delta") {
          state.phase = "streaming";
          state.phaseDetail = null;
        } else if (subType === "toolcall_start") {
          state.phase = "tool";
          state.phaseDetail = event.assistantMessageEvent.toolName || null;
        }
      }
      return null;
    }

    case "tool_execution_start": {
      state.toolCalls += 1;
      const summary = summarizeToolCall(event.toolName, event.args);
      state.lastTool = summary;
      const entry = {
        id: typeof event.toolCallId === "string" && event.toolCallId ? event.toolCallId : null,
        name: typeof event.toolName === "string" && event.toolName ? event.toolName : "tool",
        summary,
        startedAt: new Date(nowMs).toISOString(),
      };
      if (!Array.isArray(state.activeTools)) state.activeTools = [];
      const existingIdx = entry.id ? state.activeTools.findIndex((t) => t.id === entry.id) : -1;
      if (existingIdx !== -1) state.activeTools[existingIdx] = entry;
      else state.activeTools.push(entry);
      state.activeTool = state.activeTools[0] ?? null;
      state.phase = "tool";
      state.phaseDetail = state.activeTool ? state.activeTool.summary : summary;
      return `\u2192 ${summary}`;
    }

    case "tool_execution_update":
      state.phase = "tool";
      return null;

    case "tool_execution_end": {
      if (event.isError) state.toolErrors.push(`${event.toolName || "tool"} failed`);
      if (!Array.isArray(state.activeTools)) state.activeTools = [];
      let removeIdx = -1;
      if (typeof event.toolCallId === "string" && event.toolCallId) {
        removeIdx = state.activeTools.findIndex((t) => t.id === event.toolCallId);
      }
      if (removeIdx === -1 && typeof event.toolName === "string" && event.toolName) {
        // Fallback for events lacking toolCallId (or mismatched ids): remove the oldest matching tool.
        removeIdx = state.activeTools.findIndex(
          (t) => (!t.id || !event.toolCallId) && t.name === event.toolName,
        );
      }
      if (removeIdx === -1 && !event.toolCallId && state.activeTools.length > 0) {
        removeIdx = state.activeTools.length - 1;
      }
      if (removeIdx !== -1) {
        state.activeTools.splice(removeIdx, 1);
      }
      state.activeTool = state.activeTools[0] ?? null;
      if (state.activeTool) {
        state.phase = "tool";
        state.phaseDetail = state.activeTool.summary;
      } else if (state.phase === "tool") {
        state.phase = "thinking";
        state.phaseDetail = null;
      }
      return null;
    }

    case "turn_end": {
      const message = event.message;
      const streamingUsage = state.currentTurnUsage;
      state.activeTools = [];
      state.activeTool = null;
      state.currentTurnUsage = null;
      if (message?.role === "assistant") {
        const text = textOf(message);
        if (text.trim()) state.text = text;
        if (typeof message.stopReason === "string") {
          state.lastAssistantStopReason = message.stopReason;
          if (message.stopReason === "error") {
            state.lastAssistantError = String(message.errorMessage || "assistant request failed");
          } else {
            state.lastAssistantError = null;
          }
        }
        if (message.usage) addUsage(state.usage, message.usage);
        else if (streamingUsage) addUsage(state.usage, streamingUsage);
      } else if (streamingUsage) {
        addUsage(state.usage, streamingUsage);
      }
      if (state.phase === "tool" || state.phase === "streaming") {
        state.phase = "thinking";
        state.phaseDetail = null;
      }
      return null;
    }

    case "compaction_start": {
      state.phase = "compacting";
      state.phaseDetail = typeof event.reason === "string" ? event.reason : null;
      return `\u27f3 compacting context${state.phaseDetail ? ` (${state.phaseDetail})` : ""}`;
    }

    case "compaction_end": {
      if (event.result?.usage) addUsage(state.usage, event.result.usage);
      if (event.errorMessage) state.errors.push(`compaction failed: ${event.errorMessage}`);
      state.phase = "thinking";
      state.phaseDetail = null;
      return null;
    }

    case "auto_retry_start": {
      const attempt = Number(event.attempt || 1);
      const maxAttempts = Number.isFinite(Number(event.maxAttempts)) ? Number(event.maxAttempts) : null;
      const delayMs = Number.isFinite(Number(event.delayMs)) ? Number(event.delayMs) : null;
      const error = typeof event.errorMessage === "string" ? event.errorMessage : null;
      state.retry = { attempt, maxAttempts, delayMs, error };
      state.phase = "retrying";
      const ratio = `${attempt}${maxAttempts ? `/${maxAttempts}` : ""}`;
      state.phaseDetail = error ? `attempt ${ratio}: ${oneLine(error, 60)}` : `attempt ${ratio}`;
      return `\u27f3 retry ${state.phaseDetail}`;
    }

    case "auto_retry_end": {
      state.retry = null;
      if (event.success === false && event.finalError) {
        state.errors.push(String(event.finalError));
      }
      state.phase = event.success === false ? "idle" : "thinking";
      state.phaseDetail = null;
      return null;
    }

    case "queue_update":
      state.pendingSteers = Array.isArray(event.steering) ? event.steering.map(String) : [];
      state.pendingFollowUps = Array.isArray(event.followUp) ? event.followUp.map(String) : [];
      return null;

    case "agent_end": {
      state.activeTools = [];
      state.activeTool = null;
      const messages = Array.isArray(event.messages) ? event.messages : [];
      for (let i = messages.length - 1; i >= 0; i -= 1) {
        if (messages[i]?.role === "assistant") {
          const text = textOf(messages[i]);
          if (text.trim()) state.text = text;
          if (typeof messages[i].stopReason === "string") {
            state.lastAssistantStopReason = messages[i].stopReason;
            if (messages[i].stopReason === "error") {
              state.lastAssistantError = String(messages[i].errorMessage || "assistant request failed");
            } else {
              state.lastAssistantError = null;
            }
          }
          break;
        }
      }
      return null;
    }

    case "agent_settled":
      state.settled = true;
      state.aborted = Boolean(event.aborted);
      state.activeTools = [];
      state.activeTool = null;
      state.phase = event.aborted ? "aborted" : "completed";
      state.phaseDetail = null;
      return null;

    case "error":
      state.errors.push(String(event.message || event.error || "unknown error"));
      return null;

    default:
      return null;
  }
}

const RETRY_STALL_GRACE_MS = 30_000;

/**
 * Pure, deterministic stall evaluation shared by both the live monitor
 * (`startStallMonitor`) and on-disk `status` checks (`assessStall`).
 *
 * @param {object | null} snapshot
 * @param {{ nowMs?: number, thresholdMs?: number, fallbackAnchorMs?: number }} [o]
 * @returns {{ silentMs: number | null, activeToolMs: number | null, stalled: boolean, thresholdMs: number, warning: string | null }}
 */
export function evaluateStall(snapshot, { nowMs = Date.now(), thresholdMs = 0, fallbackAnchorMs } = {}) {
  const baseThreshold = Number.isFinite(thresholdMs) && thresholdMs > 0 ? thresholdMs : 0;
  if (!snapshot) {
    return { silentMs: null, activeToolMs: null, stalled: false, thresholdMs: baseThreshold, warning: null };
  }
  if (snapshot.status && snapshot.status !== "running" && snapshot.status !== "starting") {
    return { silentMs: null, activeToolMs: null, stalled: false, thresholdMs: baseThreshold, warning: null };
  }

  const anchorIso = snapshot.lastEventAt || snapshot.startedAt || snapshot.createdAt;
  const parsedAnchor = anchorIso ? Date.parse(anchorIso) : Number.NaN;
  const anchorMs = Number.isFinite(parsedAnchor)
    ? parsedAnchor
    : Number.isFinite(fallbackAnchorMs)
      ? fallbackAnchorMs
      : nowMs;
  const silentMs = Math.max(0, nowMs - anchorMs);

  let activeToolMs = null;
  if (snapshot.activeTool?.startedAt) {
    const toolStart = Date.parse(snapshot.activeTool.startedAt);
    if (Number.isFinite(toolStart)) activeToolMs = Math.max(0, nowMs - toolStart);
  }

  // Respect retry backoff windows so transient rate-limit waits are not misreported as stalls.
  let effectiveThreshold = baseThreshold;
  if (effectiveThreshold > 0 && snapshot.phase === "retrying" && Number.isFinite(snapshot.retry?.delayMs)) {
    effectiveThreshold = Math.max(effectiveThreshold, snapshot.retry.delayMs + RETRY_STALL_GRACE_MS);
  }

  const stalled = effectiveThreshold > 0 && silentMs >= effectiveThreshold;
  let warning = null;
  if (stalled) {
    const parts = [`no events for ${formatDuration(silentMs)}`];
    if (snapshot.activeTool?.summary) {
      const toolDur = activeToolMs !== null ? ` for ${formatDuration(activeToolMs)}` : "";
      parts.push(`active: ${snapshot.activeTool.summary}${toolDur}`);
    } else if (snapshot.phase) {
      parts.push(`phase: ${snapshot.phase}`);
    }
    warning = parts.join(" \u00b7 ");
  }

  return { silentMs, activeToolMs, stalled, thresholdMs: effectiveThreshold, warning };
}

/**
 * Periodic silence watchdog that surfaces stall warnings on `progressStream`
 * without terminating the child process.
 */
function startStallMonitor({ state, stallWarnMs, startedMs, progressStream, onStall }) {
  if (!stallWarnMs || stallWarnMs <= 0) return () => {};
  const intervalMs = Math.max(250, Math.min(30_000, Math.floor(stallWarnMs / 2)));
  let lastWarnedAnchor = null;
  let lastWarnedAt = 0;

  const timer = setInterval(() => {
    const now = Date.now();
    const assessment = evaluateStall(state, { nowMs: now, thresholdMs: stallWarnMs, fallbackAnchorMs: startedMs });
    if (!assessment.stalled || !assessment.warning) return;

    const anchorKey = state.lastEventAt || startedMs;
    if (lastWarnedAnchor === anchorKey && now - lastWarnedAt < assessment.thresholdMs) return;

    lastWarnedAnchor = anchorKey;
    lastWarnedAt = now;

    if (progressStream) progressStream.write(`[pi-runner] warning: possible stall (${assessment.warning})\n`);
    if (typeof onStall === "function") onStall({ silentMs: assessment.silentMs, warning: assessment.warning });
  }, intervalMs);
  if (typeof timer.unref === "function") timer.unref();
  return () => clearInterval(timer);
}

/**
 * Run `pi` once in `--mode json`, streaming events.
 *
 * @param {object} o
 * @param {string[]} o.args argv (already built by buildPiArgs)
 * @param {string} o.cwd
 * @param {number} [o.timeoutMs] 0 disables the timeout
 * @param {number} [o.stallWarnMs] 0 disables periodic stall warnings
 * @param {NodeJS.WritableStream} [o.progressStream] receives one line per tool call
 * @param {NodeJS.WritableStream} [o.rawStream] receives every raw stdout line
 * @param {(child: import("node:child_process").ChildProcess) => void} [o.onSpawn] optional hook with child handle
 * @param {(state: ReturnType<typeof createRunState>, event: object) => void} [o.onEvent] optional hook after each event
 * @param {(info: { silentMs: number, warning: string }) => void} [o.onStall] optional hook on stall warning
 * @returns {Promise<{ code: number, state: ReturnType<typeof createRunState>, stdout: string, stderr: string, timedOut: boolean, aborted: boolean, signal?: string | null }>}
 */
export function runPi({
  args,
  cwd,
  timeoutMs = 30 * 60 * 1000,
  stallWarnMs = 0,
  progressStream = null,
  rawStream = null,
  onSpawn = null,
  onEvent = null,
  onStall = null,
}) {
  const resolved = resolvePi();
  const spec = buildSpawnSpec(resolved, args);
  const state = createRunState();
  const startedMs = Date.now();

  return new Promise((resolve) => {
    let settled = false;
    let stopStall = () => {};
    const finish = (payload) => {
      if (settled) return;
      settled = true;
      stopStall();
      resolve(payload);
    };

    let child;
    try {
      // On POSIX, place pi in its own process group so killTree(-pid) terminates
      // both pi and any grandchild shell commands on timeout or cancellation.
      child = spawn(spec.cmd, spec.args, {
        cwd,
        detached: process.platform !== "win32",
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
        windowsVerbatimArguments: spec.windowsVerbatimArguments,
        env: { ...process.env, NO_COLOR: "1", FORCE_COLOR: "0" },
      });
    } catch (error) {
      state.errors.push(`failed to spawn pi: ${error.message}`);
      finish({
        code: 127,
        state,
        stdout: "",
        stderr: `failed to spawn pi: ${error.message}`,
        timedOut: false,
        aborted: false,
        terminatedBySignal: null,
        signal: null,
      });
      return;
    }

    if (typeof onSpawn === "function") onSpawn(child);

    let cancelEscalation = null;
    const terminateChild = () => {
      if (!child.pid) return;
      if (cancelEscalation) cancelEscalation();
      cancelEscalation = killTreeWithEscalation(child.pid);
    };

    let parentSignal = null;
    const onParentSignal = (sig) => {
      parentSignal = sig;
      terminateChild();
    };
    const cleanupSignals = () => {
      if (cancelEscalation) {
        cancelEscalation();
        cancelEscalation = null;
      }
      if (process.platform !== "win32") {
        process.removeListener("SIGINT", onParentSignal);
        process.removeListener("SIGTERM", onParentSignal);
      }
    };
    if (process.platform !== "win32") {
      process.once("SIGINT", onParentSignal);
      process.once("SIGTERM", onParentSignal);
    }

    let buffer = "";
    let stderr = "";
    let rawAll = "";
    let timedOut = false;

    const timer =
      timeoutMs > 0
        ? setTimeout(() => {
            timedOut = true;
            terminateChild();
          }, timeoutMs)
        : null;

    stopStall = startStallMonitor({ state, stallWarnMs, startedMs, progressStream, onStall });

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      buffer += chunk;
      let index = buffer.indexOf("\n");
      while (index !== -1) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 1);
        handleLine(line);
        index = buffer.indexOf("\n");
      }
    });

    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
      if (stderr.length > 200_000) stderr = stderr.slice(-100_000);
    });

    function handleLine(line) {
      const clean = line.endsWith("\r") ? line.slice(0, -1) : line;
      if (!clean.trim()) return;
      const event = parseEvent(clean);
      if (rawStream && shouldWriteRawLog(event)) rawStream.write(`${clean}\n`);
      if (!event) {
        rawAll += `${clean}\n`;
        return;
      }
      const progress = applyEvent(state, event);
      if (progress && progressStream) progressStream.write(`${progress}\n`);
      if (typeof onEvent === "function") onEvent(state, event);
    }

    child.on("error", (error) => {
      if (timer) clearTimeout(timer);
      cleanupSignals();
      state.errors.push(`spawn error: ${error.message}`);
      finish({
        code: 127,
        state,
        stdout: rawAll,
        stderr: `${stderr}\nspawn error: ${error.message}`.trim(),
        timedOut,
        aborted: false,
        terminatedBySignal: parentSignal,
        signal: null,
      });
    });

    child.on("close", (code, signal) => {
      if (timer) clearTimeout(timer);
      cleanupSignals();
      if (buffer.trim()) handleLine(buffer);
      // Fold any in-flight turn usage so aborted/timed-out runs never drop usage.
      state.usage = effectiveUsage(state);
      state.currentTurnUsage = null;
      const signalExitCode = parentSignal === "SIGINT" ? 130 : parentSignal === "SIGTERM" ? 143 : 1;
      const exitCode = parentSignal ? signalExitCode : (code ?? (timedOut ? 124 : 1));
      const assistantFailed = finalizeAssistantError(state, { wasAborted: state.aborted, timedOut, parentSignal });
      // Older Pi versions (or a failed JSON mode) fall back to plain stdout.
      if (!state.text && rawAll.trim()) state.text = rawAll.trim();
      let finalCode = timedOut && exitCode === 0 ? 124 : exitCode;
      if (assistantFailed && finalCode === 0) finalCode = 1;
      finish({
        code: finalCode,
        state,
        stdout: rawAll,
        stderr: stderr.trim(),
        timedOut,
        aborted: state.aborted,
        terminatedBySignal: parentSignal,
        signal: signal || null,
      });
    });
  });
}

const BLOCKING_EXTENSION_UI_METHODS = new Set(["select", "confirm", "input", "editor"]);
const NOISY_EXTENSION_UI_METHODS = new Set([
  "setStatus",
  "setWidget",
  "setTitle",
  "setFooter",
  "setHeader",
  "setWorkingMessage",
]);
const RPC_SHUTDOWN_GRACE_MS = 5_000;

/**
 * Filter high-frequency headless TUI decoration events (e.g. per-token `setStatus`
 * ticks) out of `pi.log` so long runs do not bloat logs to tens of megabytes.
 * Set `PI_SUBAGENT_LOG_UI=1` to preserve every raw UI event for debugging.
 *
 * @param {object | null} event
 * @returns {boolean}
 */
export function shouldWriteRawLog(event) {
  if (!event) return true;
  if (process.env.PI_SUBAGENT_LOG_UI === "1") return true;
  if (event.type === "extension_ui_request" && NOISY_EXTENSION_UI_METHODS.has(event.method)) {
    return false;
  }
  return true;
}

/**
 * Run `pi` in `--mode rpc`, sending the initial prompt over stdin and exposing
 * a live controller for mid-run `steer`, `follow_up`, `abort`, and state queries.
 *
 * @param {object} o
 * @param {string[]} o.args argv built by `buildPiArgs({ mode: "rpc", ... })`
 * @param {string} o.prompt initial prompt sent via RPC `prompt` command
 * @param {string} o.cwd
 * @param {number} [o.timeoutMs] 0 disables the timeout
 * @param {number} [o.stallWarnMs] 0 disables periodic stall warnings
 * @param {NodeJS.WritableStream} [o.progressStream] receives human progress lines
 * @param {NodeJS.WritableStream} [o.rawStream] receives every raw stdout/control JSONL line
 * @param {(child: import("node:child_process").ChildProcess) => void} [o.onSpawn]
 * @param {(state: ReturnType<typeof createRunState>, event: object) => void} [o.onEvent]
 * @param {(info: { silentMs: number, warning: string }) => void} [o.onStall]
 * @param {(controller: object) => void} [o.onControlReady]
 * @returns {Promise<{ code: number, state: ReturnType<typeof createRunState>, stdout: string, stderr: string, timedOut: boolean, aborted: boolean, signal?: string | null }>}
 */
export function runPiRpc({
  args,
  prompt,
  cwd,
  timeoutMs = 30 * 60 * 1000,
  stallWarnMs = 0,
  progressStream = null,
  rawStream = null,
  onSpawn = null,
  onEvent = null,
  onStall = null,
  onControlReady = null,
}) {
  const resolved = resolvePi();
  const spec = buildSpawnSpec(resolved, args);
  const state = createRunState();
  const startedMs = Date.now();

  return new Promise((resolve) => {
    let finished = false;
    let stopStall = () => {};
    let shutdownGraceTimer = null;

    const finish = (payload) => {
      if (finished) return;
      finished = true;
      stopStall();
      if (shutdownGraceTimer) {
        clearTimeout(shutdownGraceTimer);
        shutdownGraceTimer = null;
      }
      resolve(payload);
    };

    let child;
    try {
      child = spawn(spec.cmd, spec.args, {
        cwd,
        detached: process.platform !== "win32",
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
        windowsVerbatimArguments: spec.windowsVerbatimArguments,
        env: { ...process.env, NO_COLOR: "1", FORCE_COLOR: "0" },
      });
    } catch (error) {
      state.errors.push(`failed to spawn pi: ${error.message}`);
      finish({
        code: 127,
        state,
        stdout: "",
        stderr: `failed to spawn pi: ${error.message}`,
        timedOut: false,
        aborted: false,
        terminatedBySignal: null,
        signal: null,
      });
      return;
    }

    child.stdin.on("error", () => {
      /* ignore EPIPE if pi exits while a command is being written */
    });

    if (typeof onSpawn === "function") onSpawn(child);

    let cancelEscalation = null;
    const terminateChild = () => {
      if (!child.pid) return;
      if (cancelEscalation) cancelEscalation();
      cancelEscalation = killTreeWithEscalation(child.pid);
    };

    let parentSignal = null;
    const onParentSignal = (sig) => {
      parentSignal = sig;
      terminateChild();
    };
    const cleanupSignals = () => {
      if (cancelEscalation) {
        cancelEscalation();
        cancelEscalation = null;
      }
      if (process.platform !== "win32") {
        process.removeListener("SIGINT", onParentSignal);
        process.removeListener("SIGTERM", onParentSignal);
      }
    };
    if (process.platform !== "win32") {
      process.once("SIGINT", onParentSignal);
      process.once("SIGTERM", onParentSignal);
    }

    let closed = false;
    let shuttingDown = false;
    let promptFailed = false;
    let timedOut = false;
    let abortAccepted = false;
    let pendingAborts = 0;
    let inFlightControls = 0;
    let pendingShutdownCheck = false;
    let seq = 0;
    const pending = new Map();

    let buffer = "";
    let stderr = "";
    let rawAll = "";

    const writeRecord = (record) => {
      if (closed || !child.stdin || child.stdin.writableEnded || child.stdin.destroyed) {
        return false;
      }
      try {
        child.stdin.write(`${JSON.stringify(record)}\n`);
        return true;
      } catch {
        return false;
      }
    };

    const sendCommand = (command, { commandTimeoutMs = 15_000 } = {}) =>
      new Promise((res, rej) => {
        if (closed || !child.stdin || child.stdin.writableEnded || child.stdin.destroyed) {
          rej(new Error("pi RPC stdin is closed"));
          return;
        }
        const id = `rpc-${++seq}`;
        const cmdTimer =
          commandTimeoutMs > 0
            ? setTimeout(() => {
                pending.delete(id);
                rej(new Error(`RPC command "${command.type}" timed out after ${commandTimeoutMs}ms`));
              }, commandTimeoutMs)
            : null;
        if (cmdTimer && typeof cmdTimer.unref === "function") cmdTimer.unref();
        pending.set(id, { resolve: res, reject: rej, timer: cmdTimer });
        if (!writeRecord({ id, ...command })) {
          pending.delete(id);
          if (cmdTimer) clearTimeout(cmdTimer);
          rej(new Error("failed to write RPC command to pi stdin"));
        }
      });

    const recordControlEvent = (action, message = null) => {
      const ev = {
        type: "runner_control",
        action,
        ...(message ? { message } : {}),
        timestamp: new Date().toISOString(),
      };
      if (rawStream) rawStream.write(`${JSON.stringify(ev)}\n`);
      if (typeof onEvent === "function") onEvent(state, ev);
    };

    const beginOrderlyShutdown = () => {
      if (shuttingDown || closed) return;
      shuttingDown = true;

      const closeStdin = () => {
        if (closed) return;
        try {
          if (child.stdin && !child.stdin.writableEnded) child.stdin.end();
        } catch {
          /* ignore */
        }
        shutdownGraceTimer = setTimeout(() => {
          if (!closed) terminateChild();
        }, RPC_SHUTDOWN_GRACE_MS);
        if (typeof shutdownGraceTimer.unref === "function") shutdownGraceTimer.unref();
      };

      // Best-effort final stats fetch (gives contextUsage and fallback token totals).
      if (!promptFailed && !closed && child.stdin && !child.stdin.writableEnded) {
        sendCommand({ type: "get_session_stats" }, { commandTimeoutMs: 1_500 })
          .catch(() => null)
          .finally(closeStdin);
      } else {
        closeStdin();
      }
    };

    const maybeFinishAfterSettle = () => {
      if (!state.settled || shuttingDown || closed) return;
      if (inFlightControls > 0) {
        pendingShutdownCheck = true;
        return;
      }
      beginOrderlyShutdown();
    };

    const controller = {
      isActive: () => !closed && !shuttingDown && !state.settled,

      async steer(message) {
        const text = String(message ?? "").trim();
        if (!text) return { ok: false, error: "steer message cannot be empty" };
        if (!this.isActive()) {
          return { ok: false, error: "job has already settled and is no longer accepting steer commands" };
        }
        inFlightControls += 1;
        try {
          const res = await sendCommand({ type: "steer", message: text });
          if (!res.success) return { ok: false, error: res.error || "steer rejected by pi" };
          state.steersSent += 1;
          if (progressStream) progressStream.write(`\u21b3 steer: ${oneLine(text, 80)}\n`);
          recordControlEvent("steer", text);
          return { ok: true, data: res.data ?? null };
        } catch (error) {
          return { ok: false, error: error.message };
        } finally {
          inFlightControls -= 1;
          if (pendingShutdownCheck && inFlightControls === 0) {
            pendingShutdownCheck = false;
            maybeFinishAfterSettle();
          }
        }
      },

      async followUp(message) {
        const text = String(message ?? "").trim();
        if (!text) return { ok: false, error: "follow-up message cannot be empty" };
        if (!this.isActive()) {
          return { ok: false, error: "job has already settled and is no longer accepting follow-up commands" };
        }
        inFlightControls += 1;
        try {
          const res = await sendCommand({ type: "follow_up", message: text });
          if (!res.success) return { ok: false, error: res.error || "follow_up rejected by pi" };
          state.followUpsSent += 1;
          if (progressStream) progressStream.write(`\u21b3 follow-up: ${oneLine(text, 80)}\n`);
          recordControlEvent("follow_up", text);
          return { ok: true, data: res.data ?? null };
        } catch (error) {
          return { ok: false, error: error.message };
        } finally {
          inFlightControls -= 1;
          if (pendingShutdownCheck && inFlightControls === 0) {
            pendingShutdownCheck = false;
            maybeFinishAfterSettle();
          }
        }
      },

      async abort({ bashOnly = false, clearQueue = true } = {}) {
        if (closed) return { ok: false, error: "pi process has already exited" };
        inFlightControls += 1;
        try {
          if (bashOnly) {
            const res = await sendCommand({ type: "abort_bash" });
            if (!res.success) return { ok: false, error: res.error || "abort_bash rejected by pi" };
            if (progressStream) progressStream.write("\u21b3 abort bash command\n");
            recordControlEvent("abort_bash");
            return { ok: true, data: res.data ?? { bashOnly: true } };
          }
          let cleared = null;
          if (clearQueue) {
            const cq = await sendCommand({ type: "clear_queue" }).catch(() => null);
            if (cq?.success) cleared = cq.data ?? null;
          }
          pendingAborts += 1;
          try {
            const res = await sendCommand({ type: "abort" }, { commandTimeoutMs: 20_000 });
            if (!res.success) return { ok: false, error: res.error || "abort rejected by pi" };
            abortAccepted = true;
            state.aborted = true;
            if (progressStream) progressStream.write("\u21b3 abort requested\n");
            recordControlEvent("abort");
            return { ok: true, data: { aborted: true, cleared } };
          } finally {
            pendingAborts -= 1;
          }
        } catch (error) {
          return { ok: false, error: error.message };
        } finally {
          inFlightControls -= 1;
          if (pendingShutdownCheck && inFlightControls === 0) {
            pendingShutdownCheck = false;
            maybeFinishAfterSettle();
          }
        }
      },

      async getState() {
        if (closed) return { ok: false, error: "pi process has already exited" };
        try {
          const res = await sendCommand({ type: "get_state" }, { commandTimeoutMs: 5_000 });
          return res.success ? { ok: true, data: res.data ?? null } : { ok: false, error: res.error || "get_state failed" };
        } catch (error) {
          return { ok: false, error: error.message };
        }
      },

      async getSessionStats() {
        if (closed) return { ok: false, error: "pi process has already exited" };
        try {
          const res = await sendCommand({ type: "get_session_stats" }, { commandTimeoutMs: 5_000 });
          return res.success
            ? { ok: true, data: res.data ?? null }
            : { ok: false, error: res.error || "get_session_stats failed" };
        } catch (error) {
          return { ok: false, error: error.message };
        }
      },
    };

    if (typeof onControlReady === "function") onControlReady(controller);

    const timer =
      timeoutMs > 0
        ? setTimeout(() => {
            timedOut = true;
            terminateChild();
          }, timeoutMs)
        : null;

    stopStall = startStallMonitor({ state, stallWarnMs, startedMs, progressStream, onStall });

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      buffer += chunk;
      let index = buffer.indexOf("\n");
      while (index !== -1) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 1);
        handleLine(line);
        index = buffer.indexOf("\n");
      }
    });

    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
      if (stderr.length > 200_000) stderr = stderr.slice(-100_000);
    });

    function handleLine(line) {
      const clean = line.endsWith("\r") ? line.slice(0, -1) : line;
      if (!clean.trim()) return;
      const event = parseEvent(clean);
      if (rawStream && shouldWriteRawLog(event)) rawStream.write(`${clean}\n`);
      if (!event) {
        rawAll += `${clean}\n`;
        return;
      }

      if (event.type === "response") {
        if (event.command === "get_state" && event.success && typeof event.data?.sessionId === "string") {
          state.sessionId = event.data.sessionId;
          if (typeof onEvent === "function") onEvent(state, { type: "session", id: state.sessionId });
        } else if (event.command === "get_session_stats" && event.success && event.data) {
          if (event.data.contextUsage) state.contextUsage = event.data.contextUsage;
          if (event.data.tokens) {
            const parsed = parseUsageRecord({
              input: event.data.tokens.input,
              output: event.data.tokens.output,
              cacheRead: event.data.tokens.cacheRead,
              cacheWrite: event.data.tokens.cacheWrite,
              totalTokens: event.data.tokens.total,
              cost: event.data.cost,
            });
            // Keep session-stats totals separate from turn_end accumulation so mid-run
            // `stats` queries never double-count when turn_end later arrives.
            if (parsed && (parsed.totalTokens > 0 || parsed.cost > 0)) {
              state.sessionStatsUsage = parsed;
            }
          }
        }
        // A successful steer/follow_up normally starts or queues another turn, so
        // an earlier `agent_settled` no longer describes the run. Apply this
        // synchronously here (before later lines in the same stdout chunk run) so
        // a fast new turn's `agent_settled` is never overwritten by a later microtask.
        // `disposition: "handled"` means an extension consumed the message without
        // starting a new turn, so any pending shutdown must still happen.
        if (
          (event.command === "steer" || event.command === "follow_up") &&
          event.success &&
          event.data?.disposition !== "handled"
        ) {
          state.settled = false;
          pendingShutdownCheck = false;
        }
        if (typeof event.id === "string" && pending.has(event.id)) {
          const entry = pending.get(event.id);
          pending.delete(event.id);
          if (entry.timer) clearTimeout(entry.timer);
          entry.resolve(event);
        }
        return;
      }

      if (event.type === "extension_ui_request") {
        // Auto-cancel blocking extension dialogs so headless runs never deadlock.
        if (BLOCKING_EXTENSION_UI_METHODS.has(event.method) && typeof event.id === "string") {
          writeRecord({ type: "extension_ui_response", id: event.id, cancelled: true });
        }
        return;
      }

      const progress = applyEvent(state, event);
      if (progress && progressStream) progressStream.write(`${progress}\n`);
      if (typeof onEvent === "function") onEvent(state, event);

      if (event.type === "agent_settled") {
        maybeFinishAfterSettle();
      }
    }

    const rejectAllPending = (reason) => {
      for (const entry of pending.values()) {
        if (entry.timer) clearTimeout(entry.timer);
        entry.reject(new Error(reason));
      }
      pending.clear();
    };

    child.on("error", (error) => {
      closed = true;
      if (timer) clearTimeout(timer);
      cleanupSignals();
      rejectAllPending(`spawn error: ${error.message}`);
      state.errors.push(`spawn error: ${error.message}`);
      finish({
        code: 127,
        state,
        stdout: rawAll,
        stderr: `${stderr}\nspawn error: ${error.message}`.trim(),
        timedOut,
        aborted: false,
        terminatedBySignal: parentSignal,
        signal: null,
      });
    });

    child.on("close", (code, signal) => {
      closed = true;
      if (timer) clearTimeout(timer);
      cleanupSignals();
      if (buffer.trim()) handleLine(buffer);
      rejectAllPending(`pi exited (code ${code ?? "null"})`);
      if (!state.text && rawAll.trim()) state.text = rawAll.trim();
      // Preserve in-flight turn or session-stats usage on abort/timeout/normal close.
      state.usage = effectiveUsage(state);
      state.currentTurnUsage = null;

      const wasAborted = state.aborted || abortAccepted || (pendingAborts > 0 && !state.settled);
      state.aborted = wasAborted;
      const assistantFailed = finalizeAssistantError(state, { wasAborted, timedOut, parentSignal });
      let exitCode = code ?? (timedOut ? 124 : 1);
      if (timedOut) exitCode = 124;
      else if (parentSignal) exitCode = parentSignal === "SIGINT" ? 130 : parentSignal === "SIGTERM" ? 143 : 1;
      else if (wasAborted) exitCode = 130;
      else if ((promptFailed || assistantFailed) && exitCode === 0) exitCode = 1;

      finish({
        code: exitCode,
        state,
        stdout: rawAll,
        stderr: stderr.trim(),
        timedOut,
        aborted: wasAborted,
        terminatedBySignal: parentSignal,
        signal: signal || null,
      });
    });

    // Initial handshake: query sessionId, then submit the prompt.
    sendCommand({ type: "get_state" }, { commandTimeoutMs: 10_000 }).catch(() => null);
    sendCommand({ type: "prompt", message: String(prompt ?? "") }, { commandTimeoutMs: 30_000 })
      .then((res) => {
        if (!res.success) {
          promptFailed = true;
          state.errors.push(res.error || "prompt rejected by pi");
          beginOrderlyShutdown();
        } else if (res.data?.disposition === "handled") {
          beginOrderlyShutdown();
        }
      })
      .catch((error) => {
        if (!closed && !shuttingDown) {
          promptFailed = true;
          state.errors.push(error.message);
          beginOrderlyShutdown();
        }
      });
  });
}

/**
 * Record an unrecovered assistant error (`stopReason: "error"`) onto `state.errors`.
 * Pi's JSON and RPC modes exit 0 even when the final assistant message failed,
 * so callers must inspect the stream rather than trusting exit code 0 alone.
 */
function finalizeAssistantError(state, { wasAborted = false, timedOut = false, parentSignal = null } = {}) {
  if (wasAborted || timedOut || parentSignal) return false;
  if (state.lastAssistantStopReason !== "error") return false;
  const message = state.lastAssistantError || "assistant request failed";
  if (!state.errors.includes(message)) state.errors.push(message);
  return true;
}

/** Helper for bounded synchronous probe invocations. */
function runProbeSync(resolved, args, input = undefined) {
  const spec = buildSpawnSpec(resolved, args);
  return spawnSync(spec.cmd, spec.args, {
    encoding: "utf8",
    windowsHide: true,
    windowsVerbatimArguments: spec.windowsVerbatimArguments,
    ...(input !== undefined ? { input } : {}),
    timeout: PROBE_TIMEOUT_MS,
  });
}

/**
 * Fallback probe when neither `PI_SUBAGENT_MODEL` nor `settings.defaultModel` is
 * set (e.g. Pi 1.11+ Radius auto-recommended models or env-var provider keys):
 * ask an offline, isolated RPC process what default model Pi resolves.
 * @param {ReturnType<typeof resolvePi>} resolved
 * @returns {{ provider: string | null, modelRef: string } | null}
 */
function probeAutoResolvedModel(resolved) {
  const probeArgs = [
    "--mode",
    "rpc",
    "--no-session",
    "--no-extensions",
    "--no-mcp",
    "--no-skills",
    "--no-prompt-templates",
    "--no-approve",
    "--offline",
  ];
  const res = runProbeSync(resolved, probeArgs, `${JSON.stringify({ id: "probe-1", type: "get_state" })}\n`);
  if (res.error || !res.stdout) return null;
  for (const rawLine of String(res.stdout).split(/\r?\n/)) {
    const ev = parseEvent(rawLine);
    if (ev?.type === "response" && ev.command === "get_state" && ev.success) {
      const model = ev.data?.model;
      if (model && typeof model.id === "string" && model.id.trim()) {
        const provider = typeof model.provider === "string" && model.provider.trim() ? model.provider.trim() : null;
        const id = model.id.trim();
        return {
          provider,
          modelRef: id.includes("/") || !provider ? id : `${provider}/${id}`,
        };
      }
      return null;
    }
  }
  return null;
}

/**
 * Check that pi is installed and the model provider is ready.
 * @returns {{ available: boolean, version: string | null, auth: { state: string, detail: string }, modelRef: string | null, via: string }}
 */
export function probeSetup() {
  const resolved = resolvePi();
  const versionRun = runProbeSync(resolved, ["--version"]);

  const version = versionRun.status === 0 ? String(versionRun.stdout || "").trim() : null;
  const base = { available: Boolean(version), version, via: resolved.via };

  if (!version) {
    const timedOut = versionRun.error?.code === "ETIMEDOUT";
    return {
      ...base,
      modelRef: null,
      auth: {
        state: "unknown",
        detail: timedOut
          ? `pi --version timed out after ${PROBE_TIMEOUT_MS / 1000}s`
          : (versionRun.stderr || versionRun.error?.message || "pi --version failed").trim(),
      },
    };
  }

  let { provider, modelRef } = resolveDefaultModel();
  if (!modelRef && !provider) {
    const auto = probeAutoResolvedModel(resolved);
    if (auto) {
      provider = auto.provider;
      modelRef = auto.modelRef;
    }
  }
  const baseAuthArgs = ["auth", "check", "--json"];
  if (modelRef) baseAuthArgs.push("--model", modelRef);
  else if (provider) baseAuthArgs.push("--provider", provider);
  else {
    // `pi auth check` needs --provider/--model; without one it exits 2 with a
    // usage error, which must not be read as "the credentials are invalid".
    return {
      ...base,
      modelRef: null,
      auth: {
        state: "unconfigured",
        detail: "no default model or provider configured (settings.defaultModel / PI_SUBAGENT_MODEL)",
      },
    };
  }

  // Pass --no-refresh so expired OAuth tokens do not hang setup on network calls;
  // fall back gracefully if an older pi build does not recognise --no-refresh.
  let authRun = runProbeSync(resolved, [...baseAuthArgs, "--no-refresh"]);
  if (
    authRun.status === 2 &&
    /unknown (option|flag).*--no-refresh/i.test(`${authRun.stdout || ""} ${authRun.stderr || ""}`)
  ) {
    authRun = runProbeSync(resolved, baseAuthArgs);
  }

  if (authRun.error?.code === "ETIMEDOUT") {
    return {
      ...base,
      modelRef,
      auth: { state: "unknown", detail: `pi auth check timed out after ${PROBE_TIMEOUT_MS / 1000}s` },
    };
  }

  let parsed = null;
  try {
    parsed = JSON.parse(String(authRun.stdout || "").trim());
  } catch {
    parsed = null;
  }

  const rawOutput = String(authRun.stdout || "").trim();
  const rawError = String(authRun.stderr || "").trim();
  let stateName =
    authRun.status === 0 ? "ready" : authRun.status === 2 ? "invalid" : authRun.status === 1 ? "not_ready" : "unknown";
  // Exit code 2 also covers CLI usage errors, which say nothing about creds.
  if (stateName !== "ready" && !parsed && /requires?\s+--provider|unknown (option|command|argument)/i.test(`${rawOutput} ${rawError}`)) {
    stateName = "unknown";
  }
  const detail = parsed?.state || parsed?.status || rawOutput || rawError.slice(0, 400) || "no detail";

  return { ...base, modelRef, auth: { state: stateName, detail } };
}

/**
 * Kill a process and its children.
 * @param {number | null | undefined} pid
 * @param {NodeJS.Signals} [signal]
 */
export function killTree(pid, signal = "SIGTERM") {
  if (!pid) return;
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/pid", String(pid), "/t", "/f"], { windowsHide: true, stdio: "ignore" });
    return;
  }
  try {
    process.kill(-pid, signal);
  } catch {
    try {
      process.kill(pid, signal);
    } catch {
      /* already gone */
    }
  }
}

/** Check whether a pid or any process in its POSIX process group is still alive. */
function treeAlive(pid) {
  if (pidAlive(pid)) return true;
  if (process.platform === "win32") return false;
  try {
    process.kill(-pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * Send SIGTERM to a process tree and escalate to SIGKILL after `graceMs` on POSIX
 * if the process is still alive (Windows `taskkill /t /f` is already forceful).
 * Returns a cancel callback to clear the escalation timer once the child exits.
 *
 * @param {number | null | undefined} pid
 * @param {number} [graceMs]
 * @returns {() => void}
 */
export function killTreeWithEscalation(pid, graceMs = 3000) {
  if (!pid) return () => {};
  killTree(pid, "SIGTERM");
  if (process.platform === "win32" || graceMs <= 0) return () => {};

  const timer = setTimeout(() => {
    if (treeAlive(pid)) killTree(pid, "SIGKILL");
  }, graceMs);
  if (typeof timer.unref === "function") timer.unref();
  return () => clearTimeout(timer);
}

/**
 * SIGTERM a process tree, then (POSIX) poll until it exits and escalate to
 * SIGKILL after `graceMs`. Unlike `killTreeWithEscalation` this is awaitable, so
 * short-lived CLI commands (`cancel`) can finish the escalation before exiting.
 * @param {number | null | undefined} pid
 * @param {number} [graceMs]
 * @returns {Promise<void>}
 */
export async function killTreeAndWait(pid, graceMs = 3000) {
  if (!pid) return;
  killTree(pid, "SIGTERM");
  if (process.platform === "win32") return; // taskkill /t /f is already forceful
  const deadline = Date.now() + graceMs;
  while (treeAlive(pid) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  if (treeAlive(pid)) killTree(pid, "SIGKILL");
}

/** Check whether a pid is still alive. */
export function pidAlive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
