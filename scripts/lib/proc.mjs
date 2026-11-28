// Resolve and invoke the Pi coding agent CLI.
//
// Host-agnostic on purpose: this module knows nothing about Antigravity. It
// only needs to find a `pi` binary and stream its `--mode json` event output,
// so the same runtime works from `agy`, from a plain terminal, or from CI.

import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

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

/** Tool presets. `edit` writes files, `shell` also runs commands. */
export const TOOL_PRESETS = {
  readonly: ["read", "grep", "find", "ls"],
  edit: ["read", "grep", "find", "ls", "edit", "write"],
  shell: ["read", "grep", "find", "ls", "edit", "write", "bash", "powershell"],
};

const PROBE_TIMEOUT_MS = 15_000;

/**
 * Turn an allowlist of tools into `--tools` argv entries.
 * @param {{ preset?: string, tools?: string[] | null }} o
 * @returns {string[]} ["--tools", "read,grep,..."] or []
 */
export function toolArgs({ preset = "readonly", tools = null } = {}) {
  const list = tools && tools.length > 0 ? tools : TOOL_PRESETS[preset];
  if (!list || list.length === 0) return [];
  return ["--tools", list.join(",")];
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
 * Escape a single argument for `cmd.exe /d /s /c` so shell metacharacters
 * (`& | < > ^ ( ) % ! "`) are passed literally instead of executed.
 * @param {string} arg
 * @returns {string}
 */
export function quoteCmdArg(arg) {
  // cmd.exe treats CR/LF as command separators; flatten newlines so the fallback
  // batch path can never split a multi-line argument into a second command.
  const str = String(arg ?? "").replace(/\r?\n/g, " ");
  // Escape double quotes for Windows CRT argv parsing, then wrap in quotes
  // and caret-escape cmd.exe metacharacters outside/inside safely.
  const crtQuoted = `"${str.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, "$1$1")}"`;
  return crtQuoted.replace(/[()%!^"<>&|]/g, "^$&");
}

/**
 * Build the final `{ cmd, args, windowsVerbatimArguments }` tuple for spawn/spawnSync.
 * @param {ReturnType<typeof resolvePi>} resolved
 * @param {string[]} args
 */
function buildSpawnSpec(resolved, args) {
  const fullArgs = [...resolved.prefix, ...args];
  if (resolved.cmdShim) {
    const comspec = process.env.ComSpec || "cmd.exe";
    const line = [resolved.cmd, ...fullArgs].map(quoteCmdArg).join(" ");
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
 * The prompt always goes last after `--` so a prompt that starts with a dash
 * is never parsed as a flag.
 *
 * @param {object} o
 * @param {string} o.prompt
 * @param {string} [o.model]
 * @param {string} [o.thinking]
 * @param {string} [o.preset]
 * @param {string[] | null} [o.tools]
 * @param {string | null} [o.sessionId]
 * @param {boolean} [o.lean] drop extensions/MCP/skills discovery
 * @param {boolean} [o.projectTrust] pass --approve (true) or --no-approve (false)
 * @returns {string[]}
 */
export function buildPiArgs(o) {
  const args = ["--mode", "json", "-p"];

  args.push(...toolArgs({ preset: o.preset, tools: o.tools }));

  if (o.model) args.push("--model", o.model);
  if (o.thinking) args.push("--thinking", o.thinking);
  if (o.sessionId) args.push("--session-id", o.sessionId);
  if (o.lean) args.push("--no-extensions", "--no-mcp", "--no-skills", "--no-prompt-templates");
  if (o.projectTrust === true) args.push("--approve");
  if (o.projectTrust === false) args.push("--no-approve");

  args.push("--", o.prompt);
  return args;
}

/**
 * Parse one NDJSON line from `pi --mode json`.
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

/** Mutable per-run accumulator fed by the event stream. */
export function createRunState() {
  return {
    sessionId: null,
    text: "",
    toolCalls: 0,
    lastTool: null,
    errors: [],
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, totalTokens: 0, cost: 0 },
  };
}

/**
 * Fold one event into the run state. Returns a progress line when the event is
 * worth surfacing to the caller, otherwise null.
 * @param {ReturnType<typeof createRunState>} state
 * @param {object} event
 * @returns {string | null}
 */
export function applyEvent(state, event) {
  switch (event.type) {
    case "session":
      if (typeof event.id === "string") state.sessionId = event.id;
      return null;

    case "tool_execution_start": {
      state.toolCalls += 1;
      const summary = summarizeToolCall(event.toolName, event.args);
      state.lastTool = summary;
      return `\u2192 ${summary}`;
    }

    case "tool_execution_end": {
      if (event.isError) state.errors.push(`${event.toolName || "tool"} failed`);
      return null;
    }

    case "turn_end": {
      const message = event.message;
      if (message?.role === "assistant") {
        const text = textOf(message);
        if (text.trim()) state.text = text;
        if (message.usage) {
          for (const key of ["input", "output", "cacheRead", "cacheWrite", "reasoning", "totalTokens"]) {
            state.usage[key] += Number(message.usage[key] || 0);
          }
          const cost = message.usage.cost;
          const total = typeof cost === "number" ? cost : Number(cost?.total || 0);
          state.usage.cost += Number.isFinite(total) ? total : 0;
        }
      }
      return null;
    }

    case "agent_end": {
      const messages = Array.isArray(event.messages) ? event.messages : [];
      for (let i = messages.length - 1; i >= 0; i -= 1) {
        if (messages[i]?.role === "assistant") {
          const text = textOf(messages[i]);
          if (text.trim()) state.text = text;
          break;
        }
      }
      return null;
    }

    case "error":
      state.errors.push(String(event.message || event.error || "unknown error"));
      return null;

    default:
      return null;
  }
}

/**
 * Run `pi` once, streaming events.
 *
 * @param {object} o
 * @param {string[]} o.args argv (already built by buildPiArgs)
 * @param {string} o.cwd
 * @param {number} [o.timeoutMs] 0 disables the timeout
 * @param {NodeJS.WritableStream} [o.progressStream] receives one line per tool call
 * @param {NodeJS.WritableStream} [o.rawStream] receives every raw stdout line
 * @param {(child: import("node:child_process").ChildProcess) => void} [o.onSpawn] optional hook with child handle
 * @returns {Promise<{ code: number, state: ReturnType<typeof createRunState>, stdout: string, stderr: string, timedOut: boolean, signal?: string | null }>}
 */
export function runPi({
  args,
  cwd,
  timeoutMs = 30 * 60 * 1000,
  progressStream = null,
  rawStream = null,
  onSpawn = null,
}) {
  const resolved = resolvePi();
  const spec = buildSpawnSpec(resolved, args);
  const state = createRunState();

  return new Promise((resolve) => {
    let settled = false;
    const finish = (payload) => {
      if (settled) return;
      settled = true;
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

    const onParentSignal = () => {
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
      if (rawStream) rawStream.write(`${clean}\n`);
      const event = parseEvent(clean);
      if (!event) {
        rawAll += `${clean}\n`;
        return;
      }
      const progress = applyEvent(state, event);
      if (progress && progressStream) progressStream.write(`${progress}\n`);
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
        signal: null,
      });
    });

    child.on("close", (code, signal) => {
      if (timer) clearTimeout(timer);
      cleanupSignals();
      if (buffer.trim()) handleLine(buffer);
      const exitCode = code ?? (timedOut ? 124 : 1);
      // Older Pi versions (or a failed JSON mode) fall back to plain stdout.
      if (!state.text && rawAll.trim()) state.text = rawAll.trim();
      finish({
        code: timedOut && exitCode === 0 ? 124 : exitCode,
        state,
        stdout: rawAll,
        stderr: stderr.trim(),
        timedOut,
        signal: signal || null,
      });
    });
  });
}

/** Helper for bounded synchronous probe invocations. */
function runProbeSync(resolved, args) {
  const spec = buildSpawnSpec(resolved, args);
  return spawnSync(spec.cmd, spec.args, {
    encoding: "utf8",
    windowsHide: true,
    windowsVerbatimArguments: spec.windowsVerbatimArguments,
    timeout: PROBE_TIMEOUT_MS,
  });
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

  const { provider, modelRef } = resolveDefaultModel();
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
    if (pidAlive(pid)) killTree(pid, "SIGKILL");
  }, graceMs);
  if (typeof timer.unref === "function") timer.unref();
  return () => clearTimeout(timer);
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
