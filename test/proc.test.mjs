import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { PassThrough } from "node:stream";
import { test } from "node:test";

import { attachStdinControl } from "../scripts/lib/control.mjs";

import { parseArgv } from "../scripts/pi-runner.mjs";
import {
  TOOL_EXCLUDES,
  TOOL_PRESETS,
  applyEvent,
  buildPiArgs,
  buildSpawnSpec,
  createRunState,
  effectiveUsage,
  killTreeAndWait,
  parseEvent,
  pidAlive,
  quoteCmdArg,
  resolveNpmShimCli,
  shouldWriteRawLog,
  summarizeToolCall,
  toolArgs,
} from "../scripts/lib/proc.mjs";

test("parseArgv splits command, value flags, boolean flags and positionals", () => {
  const { command, flags, rest, unknown, missingValue } = parseArgv([
    "task",
    "--write",
    "--model",
    "anthropic/claude-sonnet",
    "fix",
    "the",
    "test",
  ]);
  assert.equal(command, "task");
  assert.equal(flags.write, true);
  assert.equal(flags.model, "anthropic/claude-sonnet");
  assert.deepEqual(rest, ["fix", "the", "test"]);
  assert.deepEqual(unknown, []);
  assert.deepEqual(missingValue, []);
});

test("parseArgv supports --flag=value, -h/--help, and -v/--version", () => {
  const inline = parseArgv(["task", "--model=openai/gpt-5", "--timeout=60", "go"]);
  assert.equal(inline.flags.model, "openai/gpt-5");
  assert.equal(inline.flags.timeout, "60");
  assert.deepEqual(inline.rest, ["go"]);
  assert.deepEqual(inline.unknown, []);
  assert.deepEqual(inline.missingValue, []);

  const help = parseArgv(["--help"]);
  assert.equal(help.flags.help, true);
  assert.deepEqual(help.unknown, []);

  const ver = parseArgv(["-v"]);
  assert.equal(ver.flags.version, true);
  assert.deepEqual(ver.unknown, []);
});

test("parseArgv reports missing values for value flags", () => {
  const atEnd = parseArgv(["task", "hello", "--model"]);
  assert.deepEqual(atEnd.missingValue, ["--model"]);

  const beforeFlag = parseArgv(["task", "--model", "--write", "hello"]);
  assert.deepEqual(beforeFlag.missingValue, ["--model"]);
  assert.equal(beforeFlag.flags.write, true);

  const beforeUnknownFlag = parseArgv(["task", "hello", "--model", "--writ"]);
  assert.deepEqual(beforeUnknownFlag.missingValue, ["--model"]);
  assert.deepEqual(beforeUnknownFlag.unknown, ["--writ"]);
  assert.equal(beforeUnknownFlag.flags.model, undefined);

  const beforeShortFlag = parseArgv(["task", "hello", "--model", "-w"]);
  assert.deepEqual(beforeShortFlag.missingValue, ["--model"]);
  assert.deepEqual(beforeShortFlag.unknown, ["-w"]);

  const emptyInline = parseArgv(["task", "--model=", "hello"]);
  assert.deepEqual(emptyInline.missingValue, ["--model"]);
});

test("parseArgv treats -- as the end of flags", () => {
  const { flags, rest } = parseArgv(["task", "--write", "--", "--not-a-flag", "text"]);
  assert.equal(flags.write, true);
  assert.deepEqual(rest, ["--not-a-flag", "text"]);
});

test("parseArgv reports unknown flags instead of forwarding them", () => {
  const { flags, rest, unknown } = parseArgv(["review", "--writ"]);
  assert.deepEqual(unknown, ["--writ"]);
  assert.deepEqual(rest, []);
  assert.equal(flags.writ, undefined);
});

test("parseArgv keeps unknown-looking positionals after --", () => {
  const { unknown, rest } = parseArgv(["task", "--", "--definitely-text"]);
  assert.deepEqual(unknown, []);
  assert.deepEqual(rest, ["--definitely-text"]);
});

test("resolveNpmShimCli extracts JS entry point from npm .cmd shim or package.json", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-plugin-shim-"));
  try {
    const cliDir = path.join(dir, "node_modules", "@earendil-works", "pi-coding-agent", "dist");
    fs.mkdirSync(cliDir, { recursive: true });
    const cliPath = path.join(cliDir, "cli.js");
    fs.writeFileSync(cliPath, "// stub cli\n");
    fs.writeFileSync(
      path.join(dir, "node_modules", "@earendil-works", "pi-coding-agent", "package.json"),
      JSON.stringify({ name: "@earendil-works/pi-coding-agent", bin: { pi: "dist/cli.js" } }),
    );

    const shimFromContent = path.join(dir, "pi.cmd");
    fs.writeFileSync(
      shimFromContent,
      '@ECHO off\r\n"%dp0%\\node_modules\\@earendil-works\\pi-coding-agent\\dist\\cli.js" %*\r\n',
    );
    assert.equal(resolveNpmShimCli(shimFromContent), cliPath);

    const shimFallback = path.join(dir, "pi-fallback.cmd");
    fs.writeFileSync(shimFallback, "@ECHO off\r\necho custom\r\n");
    assert.equal(resolveNpmShimCli(shimFallback), cliPath);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("quoteCmdArg escapes cmd.exe metacharacters to prevent command injection", () => {
  const quoted = quoteCmdArg("refactor this & echo INJECTED | dir %PATH%");
  assert.ok(!/(?<!\^)&/.test(quoted), "unescaped & must not remain");
  assert.ok(!/(?<!\^)\|/.test(quoted), "unescaped | must not remain");
  assert.ok(!/(?<!\^)%/.test(quoted), "unescaped % must not remain");
});

test("toolArgs uses incremental --tools + --exclude-tools by default, strict allowlists with --lean/strict, and fails closed on unknown presets", () => {
  assert.deepEqual(toolArgs({ preset: "readonly" }), [
    "--tools",
    "+read,+grep,+find,+ls",
    "--exclude-tools",
    "edit,write,bash,powershell",
  ]);
  assert.deepEqual(toolArgs({ preset: "edit" }), [
    "--tools",
    "+read,+grep,+find,+ls,+edit,+write",
    "--exclude-tools",
    "bash,powershell",
  ]);
  assert.deepEqual(toolArgs({ preset: "shell" }), [
    "--tools",
    "+read,+grep,+find,+ls,+bash,+powershell",
    "--exclude-tools",
    "edit,write",
  ]);
  assert.deepEqual(toolArgs({ preset: "full" }), [
    "--tools",
    "+read,+grep,+find,+ls,+edit,+write,+bash,+powershell",
  ]);

  assert.deepEqual(toolArgs({ preset: "readonly", strict: true }), ["--tools", "read,grep,find,ls"]);
  assert.deepEqual(toolArgs({ preset: "readonly", lean: true }), ["--tools", "read,grep,find,ls"]);
  assert.deepEqual(toolArgs({ preset: "edit", lean: true }), ["--tools", "read,grep,find,ls,edit,write"]);
  assert.deepEqual(toolArgs({ preset: "shell", lean: true }), ["--tools", "read,grep,find,ls,bash,powershell"]);
  assert.deepEqual(toolArgs({ preset: "full", lean: true }), [
    "--tools",
    "read,grep,find,ls,edit,write,bash,powershell",
  ]);

  // Unknown preset must fail closed to readonly rather than returning [].
  assert.deepEqual(toolArgs({ preset: "unknown-preset" }), [
    "--tools",
    "+read,+grep,+find,+ls",
    "--exclude-tools",
    "edit,write,bash,powershell",
  ]);
  assert.deepEqual(toolArgs({ preset: "unknown-preset", strict: true }), ["--tools", "read,grep,find,ls"]);

  assert.deepEqual(toolArgs({ tools: ["read", "ls"] }), ["--tools", "read,ls"]);
  assert.deepEqual(toolArgs({ preset: "edit", tools: ["read"] }), ["--tools", "read"]);
});

test("TOOL_PRESETS and TOOL_EXCLUDES enforce orthogonal write and shell boundaries", () => {
  assert.ok(!TOOL_PRESETS.readonly.includes("bash"));
  assert.ok(!TOOL_PRESETS.edit.includes("bash"));
  assert.ok(!TOOL_PRESETS.edit.includes("powershell"));
  assert.ok(!TOOL_PRESETS.shell.includes("edit"));
  assert.ok(!TOOL_PRESETS.shell.includes("write"));
  assert.ok(TOOL_PRESETS.full.includes("edit"));
  assert.ok(TOOL_PRESETS.full.includes("bash"));

  assert.ok(TOOL_EXCLUDES.readonly.includes("edit"));
  assert.ok(TOOL_EXCLUDES.readonly.includes("bash"));
  assert.ok(TOOL_EXCLUDES.edit.includes("bash"));
  assert.ok(!TOOL_EXCLUDES.edit.includes("edit"));
  assert.ok(TOOL_EXCLUDES.shell.includes("edit"));
  assert.ok(!TOOL_EXCLUDES.shell.includes("bash"));
  assert.deepEqual(TOOL_EXCLUDES.full, []);
});

test("shouldWriteRawLog filters noisy headless UI status ticks unless PI_SUBAGENT_LOG_UI=1", () => {
  const prev = process.env.PI_SUBAGENT_LOG_UI;
  try {
    delete process.env.PI_SUBAGENT_LOG_UI;
    assert.equal(shouldWriteRawLog({ type: "extension_ui_request", method: "setStatus" }), false);
    assert.equal(shouldWriteRawLog({ type: "extension_ui_request", method: "setWidget" }), false);
    assert.equal(shouldWriteRawLog({ type: "extension_ui_request", method: "confirm" }), true);
    assert.equal(shouldWriteRawLog({ type: "tool_execution_start", toolName: "read" }), true);
    assert.equal(shouldWriteRawLog(null), true);

    process.env.PI_SUBAGENT_LOG_UI = "1";
    assert.equal(shouldWriteRawLog({ type: "extension_ui_request", method: "setStatus" }), true);
  } finally {
    if (prev === undefined) delete process.env.PI_SUBAGENT_LOG_UI;
    else process.env.PI_SUBAGENT_LOG_UI = prev;
  }
});

test("applyEvent records recoverable tool errors separately from fatal errors", () => {
  const state = createRunState();
  applyEvent(state, { type: "tool_execution_end", toolName: "powershell", isError: true });
  assert.deepEqual(state.toolErrors, ["powershell failed"]);
  assert.deepEqual(state.errors, []);

  applyEvent(state, { type: "error", message: "provider failed" });
  assert.deepEqual(state.errors, ["provider failed"]);
});

test("buildPiArgs puts the prompt last behind -- and uses json mode", () => {
  const args = buildPiArgs({ prompt: "-- suspicious prompt", preset: "readonly" });
  assert.equal(args[0], "--mode");
  assert.equal(args[1], "json");
  assert.equal(args[2], "-p");
  assert.equal(args.at(-1), "-- suspicious prompt");
  assert.equal(args.at(-2), "--");
});

test("buildPiArgs maps trust, lean and session options", () => {
  const args = buildPiArgs({
    prompt: "x",
    sessionId: "abc",
    lean: true,
    projectTrust: false,
    model: "m",
    thinking: "high",
    preset: "edit",
  });
  assert.ok(args.includes("--session-id"));
  assert.ok(args.includes("--no-extensions"));
  assert.ok(args.includes("--no-approve"));
  assert.ok(!args.includes("--approve"));
  assert.ok(args.includes("--model"));
  assert.ok(args.includes("--thinking"));
});

test("buildPiArgs strict (read-only review) drops extensions, MCP, skills, prompt templates, and project trust", () => {
  const strict = buildPiArgs({ prompt: "x", preset: "readonly", strict: true, projectTrust: true });
  for (const flag of ["--no-extensions", "--no-mcp", "--no-skills", "--no-prompt-templates", "--no-approve"]) {
    assert.ok(strict.includes(flag), `strict must pass ${flag}`);
  }
  assert.ok(!strict.includes("--approve"), "strict must never pass --approve");
  assert.deepEqual(strict.slice(strict.indexOf("--tools"), strict.indexOf("--tools") + 2), ["--tools", "read,grep,find,ls"]);

  // Plain task runs keep extensions and MCP available.
  const plain = buildPiArgs({ prompt: "x", preset: "readonly" });
  for (const flag of ["--no-extensions", "--no-mcp", "--no-skills", "--no-prompt-templates"]) {
    assert.ok(!plain.includes(flag), `plain task must not pass ${flag}`);
  }
});

test("buildSpawnSpec keeps the cmd shim path quoted so paths with spaces survive", () => {
  const spec = buildSpawnSpec({ cmd: "C:\\Users\\John Doe\\bin\\pi.cmd", prefix: [], cmdShim: true }, ["hello world", "a&b"]);
  const line = spec.args[3];
  assert.ok(line.startsWith('""C:\\Users\\John Doe\\bin\\pi.cmd" '), line);
  assert.ok(!line.includes('^"C:'), "the executable must not be caret-escaped");
  assert.ok(line.includes("^&"), "argument metacharacters stay escaped");
  assert.equal(spec.windowsVerbatimArguments, true);

  const injected = buildSpawnSpec({ cmd: "C:\\bin\\pi.cmd\r\necho PWNED", prefix: [], cmdShim: true }, ["ok"]);
  assert.ok(!/[\r\n]/.test(injected.args[3]), "newlines in shim executable path must be stripped");
});

test("cmd shim in a directory with spaces actually runs (Windows)", { skip: process.platform !== "win32" }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi plugin space "));
  try {
    const shim = path.join(dir, "echo args.cmd");
    fs.writeFileSync(shim, "@echo off\r\necho ARGS:%*\r\n");
    const spec = buildSpawnSpec({ cmd: shim, prefix: [], cmdShim: true }, ["hello world", "a&echo INJECTED"]);
    const res = spawnSync(spec.cmd, spec.args, { encoding: "utf8", windowsHide: true, windowsVerbatimArguments: true });
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /ARGS:.*hello world/);
    assert.match(res.stdout, /a&echo INJECTED/, "metacharacters must reach the shim literally");
    assert.doesNotMatch(res.stdout, /^INJECTED\s*$/m, "the injected command must not execute");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("killTreeAndWait escalates to SIGKILL when the process ignores SIGTERM (POSIX)", { skip: process.platform === "win32" }, async () => {
  const child = spawn(
    process.execPath,
    ["-e", "process.on('SIGTERM',()=>{});console.log('READY');setInterval(()=>{},1000)"],
    {
      detached: true,
      stdio: ["ignore", "pipe", "ignore"],
    },
  );
  await new Promise((resolve, reject) => {
    let out = "";
    const readyTimer = setTimeout(() => reject(new Error("child never became ready")), 5000);
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      out += chunk;
      if (out.includes("READY")) {
        clearTimeout(readyTimer);
        resolve();
      }
    });
    child.once("exit", (code, signal) => {
      clearTimeout(readyTimer);
      reject(new Error(`child exited before READY (code=${code}, signal=${signal})`));
    });
  });
  const exited = new Promise((resolve) => child.once("exit", (code, signal) => resolve({ code, signal })));
  await killTreeAndWait(child.pid, 400);
  const outcome = await Promise.race([
    exited,
    new Promise((_, reject) => setTimeout(() => reject(new Error("pi stub survived cancel")), 3000)),
  ]);
  assert.equal(outcome.signal, "SIGKILL", "must escalate to SIGKILL when SIGTERM is ignored");
  assert.equal(pidAlive(child.pid), false);
});

test("parseEvent ignores non-JSON and untyped lines", () => {
  assert.equal(parseEvent("plain text"), null);
  assert.equal(parseEvent('{"no":"type"}'), null);
  assert.deepEqual(parseEvent('{"type":"session","id":"s1"}'), { type: "session", id: "s1" });
});

test("applyEvent accumulates text, tools, usage and session id", () => {
  const state = createRunState();

  assert.equal(applyEvent(state, { type: "session", id: "sess-1" }), null);
  assert.equal(state.sessionId, "sess-1");

  const progress = applyEvent(state, {
    type: "tool_execution_start",
    toolName: "grep",
    args: { pattern: "TODO" },
  });
  assert.equal(progress, "\u2192 grep(TODO)");
  assert.equal(state.toolCalls, 1);
  assert.equal(state.lastTool, "grep(TODO)");

  applyEvent(state, {
    type: "turn_end",
    message: {
      role: "toolResult",
      content: [{ type: "text", text: "ignored" }],
    },
  });
  assert.equal(state.text, "");

  applyEvent(state, {
    type: "turn_end",
    message: {
      role: "assistant",
      content: [
        { type: "thinking", thinking: "hidden" },
        { type: "text", text: "first answer" },
      ],
      usage: { input: 10, output: 5, cacheRead: 2, totalTokens: 17, cost: { total: 0.5 } },
    },
  });
  applyEvent(state, {
    type: "turn_end",
    message: {
      role: "assistant",
      content: [{ type: "text", text: "final answer" }],
      usage: { input: 1, output: 1, totalTokens: 2, cost: 0 },
    },
  });

  assert.equal(state.text, "final answer");
  assert.deepEqual(state.usage, {
    input: 11,
    output: 6,
    cacheRead: 2,
    cacheWrite: 0,
    reasoning: 0,
    totalTokens: 19,
    cost: 0.5,
  });
});

test("applyEvent falls back to agent_end messages", () => {
  const state = createRunState();
  applyEvent(state, {
    type: "agent_end",
    messages: [
      { role: "user", content: [{ type: "text", text: "q" }] },
      { role: "assistant", content: [{ type: "text", text: "from agent_end" }] },
    ],
  });
  assert.equal(state.text, "from agent_end");
});

test("summarizeToolCall prefers readable argument keys and clips long values", () => {
  assert.equal(summarizeToolCall("read", { path: "a/b.ts" }), "read(a/b.ts)");
  assert.equal(summarizeToolCall("bash", { command: "npm test" }), "bash(npm test)");
  assert.ok(summarizeToolCall("write", { path: "x".repeat(200) }).length < 100);
  assert.equal(summarizeToolCall("ls", undefined), "ls");
});

test("parseArgv rejects unknown short flags instead of swallowing them into prompt text", () => {
  const { unknown, rest } = parseArgv(["task", "fix bug", "-w", "-x"]);
  assert.deepEqual(unknown, ["-w", "-x"]);
  assert.deepEqual(rest, ["fix bug"]);

  // Negative numbers and bare '-' remain positional values.
  const numeric = parseArgv(["task", "offset", "-1", "-"]);
  assert.deepEqual(numeric.unknown, []);
  assert.deepEqual(numeric.rest, ["offset", "-1", "-"]);
});

test("quoteCmdArg flattens bare CR and newlines so cmd.exe fallback cannot split commands", () => {
  const quoted = quoteCmdArg("line1\nwhoami\r\necho pwned\rbare_cr");
  assert.ok(!quoted.includes("\n"), "newline must not remain");
  assert.ok(!quoted.includes("\r"), "carriage return must not remain");
});

test("cmd shim safely passes quote-breakout payloads without executing injected commands (Windows)", { skip: process.platform !== "win32" }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-plugin-cmd-inject-"));
  try {
    const dumpJs = path.join(dir, "dump.js");
    const nodeShim = path.join(dir, "pi.cmd");
    const echoShim = path.join(dir, "echo.cmd");
    fs.writeFileSync(dumpJs, "console.log(JSON.stringify(process.argv.slice(2)));");
    fs.writeFileSync(nodeShim, `@echo off\r\n"${process.execPath}" "${dumpJs}" %*\r\n`);
    fs.writeFileSync(echoShim, "@echo off\r\necho ARGS:%*\r\n");

    const payloads = [
      'a"&echo INJECTED&"b',
      'x"|echo INJECTED|"y',
      "c:\\trailing\\slash\\",
      "%EVIL_CMD_VAR%",
      "%1",
      "100% (a) ^ !x! < >",
      "",
    ];
    const env = { ...process.env, EVIL_CMD_VAR: "v&echo INJECTED" };
    const nodeSpec = buildSpawnSpec({ cmd: nodeShim, prefix: [], cmdShim: true }, payloads);
    const nodeRes = spawnSync(nodeSpec.cmd, nodeSpec.args, {
      encoding: "utf8",
      env,
      windowsHide: true,
      windowsVerbatimArguments: true,
    });
    assert.equal(nodeRes.status, 0, nodeRes.stderr);
    assert.deepEqual(JSON.parse(nodeRes.stdout.trim()), payloads);

    const echoSpec = buildSpawnSpec({ cmd: echoShim, prefix: [], cmdShim: true }, payloads);
    const echoRes = spawnSync(echoSpec.cmd, echoSpec.args, {
      encoding: "utf8",
      env,
      windowsHide: true,
      windowsVerbatimArguments: true,
    });
    assert.equal(echoRes.status, 0, echoRes.stderr);
    assert.doesNotMatch(echoRes.stdout, /^INJECTED\s*$/m, "injected command must not execute");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("buildPiArgs supports rpc mode without -p or trailing prompt", () => {
  const args = buildPiArgs({
    mode: "rpc",
    prompt: "sent over stdin instead",
    preset: "edit",
    model: "anthropic/claude-sonnet",
    sessionId: "sess-rpc",
    projectTrust: true,
  });
  assert.equal(args[0], "--mode");
  assert.equal(args[1], "rpc");
  assert.ok(!args.includes("-p"));
  assert.ok(!args.includes("--"));
  assert.ok(!args.includes("sent over stdin instead"));
  assert.ok(args.includes("--session-id"));
  assert.ok(args.includes("--approve"));
});

test("applyEvent tracks live phases, active tools, retries, compactions, queues, and effectiveUsage", () => {
  const state = createRunState();
  const t0 = Date.parse("2026-12-01T00:00:00.000Z");

  applyEvent(state, { type: "turn_start" }, t0);
  assert.equal(state.turns, 1);
  assert.equal(state.phase, "thinking");
  assert.equal(state.lastEventAt, "2026-12-01T00:00:00.000Z");

  // Extension UI status ticks must not overwrite lastEventAt.
  applyEvent(state, { type: "extension_ui_request", method: "setStatus" }, t0 + 60_000);
  assert.equal(state.lastEventAt, "2026-12-01T00:00:00.000Z");

  applyEvent(
    state,
    {
      type: "message_update",
      usage: { input: 100, output: 20, totalTokens: 120, cost: { total: 0.002 } },
      assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "hi" },
    },
    t0 + 1000,
  );
  assert.equal(state.phase, "streaming");
  assert.equal(effectiveUsage(state).totalTokens, 120);
  assert.equal(effectiveUsage(state).cost, 0.002);

  applyEvent(
    state,
    { type: "tool_execution_start", toolCallId: "c1", toolName: "bash", args: { command: "npm test" } },
    t0 + 2000,
  );
  assert.equal(state.phase, "tool");
  assert.equal(state.activeTool.name, "bash");
  assert.equal(state.activeTool.summary, "bash(npm test)");

  applyEvent(state, { type: "tool_execution_end", toolCallId: "c1", toolName: "bash", isError: false }, t0 + 5000);
  assert.equal(state.activeTool, null);
  assert.equal(state.phase, "thinking");

  const retryLine = applyEvent(
    state,
    { type: "auto_retry_start", attempt: 2, maxAttempts: 3, delayMs: 4000, errorMessage: "429 rate limit" },
    t0 + 6000,
  );
  assert.match(retryLine, /retry attempt 2\/3/);
  assert.equal(state.phase, "retrying");
  assert.equal(state.retry.delayMs, 4000);

  applyEvent(state, { type: "auto_retry_end", success: true, attempt: 2 }, t0 + 10_000);
  assert.equal(state.retry, null);
  assert.equal(state.phase, "thinking");

  const compactLine = applyEvent(state, { type: "compaction_start", reason: "threshold" }, t0 + 11_000);
  assert.match(compactLine, /compacting context \(threshold\)/);
  assert.equal(state.phase, "compacting");
  applyEvent(
    state,
    { type: "compaction_end", result: { usage: { input: 50, output: 10, totalTokens: 60, cost: { total: 0.001 } } } },
    t0 + 12_000,
  );
  assert.equal(state.usage.totalTokens, 60);

  applyEvent(state, { type: "queue_update", steering: ["focus on tests"], followUp: ["summarize"] }, t0 + 13_000);
  assert.deepEqual(state.pendingSteers, ["focus on tests"]);
  assert.deepEqual(state.pendingFollowUps, ["summarize"]);

  applyEvent(state, { type: "agent_settled", aborted: false }, t0 + 14_000);
  assert.equal(state.settled, true);
  assert.equal(state.aborted, false);
  assert.equal(state.phase, "completed");
});

test("parseArgv recognizes new L1/L2 flags", () => {
  const parsed = parseArgv([
    "steer",
    "--job=task-1",
    "--stdin",
    "--json",
  ]);
  assert.equal(parsed.command, "steer");
  assert.equal(parsed.flags.job, "task-1");
  assert.equal(parsed.flags.stdin, true);
  assert.equal(parsed.flags.json, true);
  assert.deepEqual(parsed.unknown, []);

  const abortParsed = parseArgv(["abort", "--bash", "--keep-queue"]);
  assert.equal(abortParsed.flags.bash, true);
  assert.equal(abortParsed.flags["keep-queue"], true);
  assert.deepEqual(abortParsed.unknown, []);

  const taskParsed = parseArgv(["task", "--mode", "json", "--stall-warn", "120", "hello"]);
  assert.equal(taskParsed.flags.mode, "json");
  assert.equal(taskParsed.flags["stall-warn"], "120");
  assert.deepEqual(taskParsed.unknown, []);
});

test("applyEvent maintains activeTool and phase === tool across parallel tool executions", () => {
  const state = createRunState();
  const t0 = Date.parse("2026-12-01T00:00:00.000Z");

  applyEvent(state, { type: "tool_execution_start", toolCallId: "t1", toolName: "bash", args: { command: "npm test" } }, t0);
  applyEvent(state, { type: "tool_execution_start", toolCallId: "t2", toolName: "read", args: { path: "a.js" } }, t0 + 1000);
  assert.equal(state.phase, "tool");
  assert.equal(state.activeTools.length, 2);
  assert.equal(state.activeTool.id, "t1");

  // Ending t1 first must keep phase === "tool" and promote t2 to activeTool.
  applyEvent(state, { type: "tool_execution_end", toolCallId: "t1", toolName: "bash", isError: false }, t0 + 2000);
  assert.equal(state.phase, "tool");
  assert.equal(state.activeTool.id, "t2");
  assert.equal(state.phaseDetail, "read(a.js)");

  // Ending the last tool flips phase back to "thinking".
  applyEvent(state, { type: "tool_execution_end", toolCallId: "t2", toolName: "read", isError: false }, t0 + 3000);
  assert.equal(state.activeTool, null);
  assert.equal(state.activeTools.length, 0);
  assert.equal(state.phase, "thinking");
  assert.equal(state.phaseDetail, null);

  // Reverse completion order: t4 ends before t3, t3 must remain active.
  applyEvent(state, { type: "tool_execution_start", toolCallId: "t3", toolName: "bash", args: { command: "sleep 1" } }, t0 + 4000);
  applyEvent(state, { type: "tool_execution_start", toolCallId: "t4", toolName: "grep", args: { pattern: "foo" } }, t0 + 5000);
  applyEvent(state, { type: "tool_execution_end", toolCallId: "t4", toolName: "grep", isError: false }, t0 + 6000);
  assert.equal(state.phase, "tool");
  assert.equal(state.activeTool.id, "t3");
  applyEvent(state, { type: "tool_execution_end", toolCallId: "t3", toolName: "bash", isError: false }, t0 + 7000);
  assert.equal(state.activeTool, null);
  assert.equal(state.phase, "thinking");
});

test("effectiveUsage stays monotonic across sessionStatsUsage fallback, resumed sessions, and turn_end accumulation", () => {
  const state = createRunState();
  // 1. Before events report any usage, sessionStatsUsage acts as fallback.
  state.sessionStatsUsage = { input: 40, output: 10, cacheRead: 0, cacheWrite: 0, reasoning: 0, totalTokens: 50, cost: 0.001 };
  assert.equal(effectiveUsage(state).totalTokens, 50);

  // 2. Once turn_end reports run usage, session-wide stats (e.g. 500k on a resumed session)
  // must neither double-count nor overwrite this run's usage.
  state.sessionStatsUsage = { input: 400_000, output: 100_000, cacheRead: 0, cacheWrite: 0, reasoning: 0, totalTokens: 500_000, cost: 2.5 };
  applyEvent(state, {
    type: "turn_end",
    message: {
      role: "assistant",
      content: [{ type: "text", text: "done" }],
      usage: { input: 100, output: 25, totalTokens: 125, cost: { total: 0.004 } },
    },
  });
  assert.equal(effectiveUsage(state).totalTokens, 125);
  assert.equal(state.usage.totalTokens, 125);

  // 3. If a subsequent turn reports streaming usage via message_update but omits usage on turn_end,
  // turn_end must preserve the streaming usage instead of dropping it.
  applyEvent(state, { type: "turn_start" });
  applyEvent(state, {
    type: "message_update",
    usage: { input: 30, output: 10, totalTokens: 40, cost: { total: 0.001 } },
    assistantMessageEvent: { type: "text_delta", delta: "next" },
  });
  assert.equal(effectiveUsage(state).totalTokens, 165);
  applyEvent(state, {
    type: "turn_end",
    message: { role: "assistant", content: [{ type: "text", text: "next" }] },
  });
  assert.equal(state.usage.totalTokens, 165);
  assert.equal(effectiveUsage(state).totalTokens, 165);
});

test("attachStdinControl flushes trailing commands on EOF without newline and accepts tab separators", async () => {
  const events = [];
  const controller = {
    steer: (msg) => events.push(["steer", msg]),
    followUp: (msg) => events.push(["followUp", msg]),
    abort: (opts) => events.push(["abort", opts ?? null]),
  };

  const input = new PassThrough();
  const detach = attachStdinControl(controller, input);
  try {
    const ended = new Promise((resolve) => input.once("end", resolve));
    input.write("/steer\tfocus on tests\n");
    input.write("/follow-up\tcheck edge cases\n");
    input.write("/followup\tsummarize\n");
    // Final command without trailing newline must be dispatched on stream end.
    input.end("/abort");
    await ended;
  } finally {
    detach();
  }

  assert.deepEqual(events, [
    ["steer", "focus on tests"],
    ["followUp", "check edge cases"],
    ["followUp", "summarize"],
    ["abort", null],
  ]);
});

test("applyEvent tracks unrecovered assistant stopReason error and clears it on a later successful turn", () => {
  const state = createRunState();
  applyEvent(state, {
    type: "turn_end",
    message: { role: "assistant", stopReason: "error", errorMessage: "429 rate limited", content: [] },
  });
  assert.equal(state.lastAssistantStopReason, "error");
  assert.equal(state.lastAssistantError, "429 rate limited");

  // Subsequent successful turn clears the transient error.
  applyEvent(state, {
    type: "turn_end",
    message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "recovered" }] },
  });
  assert.equal(state.lastAssistantStopReason, "stop");
  assert.equal(state.lastAssistantError, null);
  assert.equal(state.text, "recovered");

  // agent_end also captures an unrecovered assistant error.
  applyEvent(state, {
    type: "agent_end",
    messages: [{ role: "assistant", stopReason: "error", errorMessage: "401 invalid key", content: [] }],
  });
  assert.equal(state.lastAssistantStopReason, "error");
  assert.equal(state.lastAssistantError, "401 invalid key");
});
