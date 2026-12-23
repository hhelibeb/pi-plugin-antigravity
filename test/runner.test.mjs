// End-to-end tests for the CLI surface.
//
// These drive `pi-runner.mjs` as a real child process with PI_BIN pointed at a
// stub, so they cover exactly the layer the unit tests cannot: argument
// handling, tool presets, job-id resolution, JSON output, background jobs, and
// the argv size guard.

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { sendControl } from "../scripts/lib/control.mjs";

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const RUNNER = path.resolve(TEST_DIR, "..", "scripts", "pi-runner.mjs");

const STUB = `import fs from "node:fs";

const argv = process.argv.slice(2);
if (process.env.STUB_ARGV_LOG) {
  fs.appendFileSync(process.env.STUB_ARGV_LOG, JSON.stringify(argv) + "\\n");
}
const has = (flag) => argv.includes(flag);
const modeIdx = argv.indexOf("--mode");
const mode = modeIdx !== -1 ? argv[modeIdx + 1] : "json";

if (has("--version")) {
  process.stdout.write("1.7.0-stub\\n");
  process.exit(0);
}
if (has("auth")) {
  if (process.env.STUB_MODE === "auth-usage") {
    process.stderr.write("Error: Auth checks require --provider <provider> or --model <model>\\n");
    process.exit(2);
  }
  process.stdout.write(JSON.stringify({ status: "ready", provider: "stub" }) + "\\n");
  process.exit(0);
}

const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");

if (mode === "rpc") {
  const scenario = process.env.STUB_RPC_SCENARIO || "default";
  const steers = [];
  const followUps = [];
  let bashAborted = false;
  let aborted = false;
  let uiCancelled = false;
  let settled = false;
  let waitTimer = null;

  const finishRun = () => {
    if (settled) return;
    settled = true;
    if (waitTimer) clearTimeout(waitTimer);
    if (!aborted) {
      const parts = [process.env.STUB_REPLY || "STUB ANSWER"];
      if (steers.length) parts.push("STEERED:" + steers.join("|"));
      if (followUps.length) parts.push("FOLLOWUP:" + followUps.join("|"));
      if (bashAborted) parts.push("BASH_ABORTED");
      if (uiCancelled) parts.push("UI_CANCELLED");
      send({ type: "tool_execution_end", toolCallId: "call-1", toolName: "read", isError: false, durationMs: 120 });
      send({
        type: "turn_end",
        message: {
          role: "assistant",
          content: [{ type: "text", text: parts.join(" ") }],
          usage: { input: 100, output: 25, cacheRead: 10, totalTokens: 135, cost: { total: 0.0042 } },
        },
      });
    }
    send({ type: "agent_settled", aborted });
  };

  let buf = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk) => {
    buf += chunk;
    let idx = buf.indexOf("\\n");
    while (idx !== -1) {
      const line = buf.slice(0, idx).replace(/\\r$/, "");
      buf = buf.slice(idx + 1);
      if (line.trim()) handleCmd(JSON.parse(line));
      idx = buf.indexOf("\\n");
    }
  });
  process.stdin.on("end", () => {
    process.exit(0);
  });

  function handleCmd(cmd) {
    if (cmd.type === "extension_ui_response") {
      if (cmd.id === "ui-confirm-1" && cmd.cancelled) {
        uiCancelled = true;
        finishRun();
      }
      return;
    }
    switch (cmd.type) {
      case "get_state": {
        const autoRef = (process.env.STUB_AUTO_MODEL || "").trim();
        let modelObj;
        if (autoRef) {
          const slash = autoRef.indexOf("/");
          modelObj = slash !== -1
            ? { provider: autoRef.slice(0, slash), id: autoRef.slice(slash + 1) }
            : { id: autoRef };
        }
        send({
          id: cmd.id,
          type: "response",
          command: "get_state",
          success: true,
          data: { sessionId: "stub-session", isStreaming: !settled, ...(modelObj ? { model: modelObj } : {}) },
        });
        break;
      }
      case "get_session_stats": {
        const resumedTotal = Number(process.env.STUB_SESSION_STATS_TOKENS || 135);
        send({
          id: cmd.id,
          type: "response",
          command: "get_session_stats",
          success: true,
          data: {
            sessionId: "stub-session",
            tokens: { input: resumedTotal - 35, output: 25, cacheRead: 10, cacheWrite: 0, total: resumedTotal },
            cost: resumedTotal === 135 ? 0.0042 : 1.5,
            contextUsage: { tokens: 12000, contextWindow: 200000, percent: 6 },
          },
        });
        break;
      }
      case "prompt":
        if (process.env.STUB_PROMPT_LOG) {
          fs.appendFileSync(process.env.STUB_PROMPT_LOG, JSON.stringify(cmd.message) + "\\n");
        }
        send({ id: cmd.id, type: "response", command: "prompt", success: true, data: { disposition: "started" } });
        send({ type: "agent_start" });
        send({ type: "turn_start" });
        send({
          type: "message_update",
          usage: { input: 40, output: 10, totalTokens: 50, cost: { total: 0.0015 } },
          assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "working" },
        });
        send({
          type: "tool_execution_start",
          toolCallId: "call-1",
          toolName: scenario.includes("bash") ? "bash" : "read",
          args: scenario.includes("bash") ? { command: "npm test" } : { path: "app.js" },
        });
        if (scenario === "default") {
          finishRun();
        } else if (scenario === "provider-error") {
          settled = true;
          const errMsg = "OpenAI API error (401): invalid_api_key";
          send({
            type: "turn_end",
            message: { role: "assistant", stopReason: "error", errorMessage: errMsg, content: [] },
          });
          send({
            type: "agent_end",
            willRetry: false,
            messages: [{ role: "assistant", stopReason: "error", errorMessage: errMsg, content: [] }],
          });
          send({ type: "agent_settled", aborted: false });
        } else if (scenario === "retry-then-ok") {
          send({
            type: "turn_end",
            message: { role: "assistant", stopReason: "error", errorMessage: "429 overloaded", content: [] },
          });
          send({ type: "auto_retry_start", attempt: 1, maxAttempts: 3, delayMs: 10, errorMessage: "429 overloaded" });
          send({ type: "auto_retry_end", success: true, attempt: 1 });
          send({ type: "turn_start" });
          send({
            type: "turn_end",
            message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "RECOVERED ANSWER" }] },
          });
          settled = true;
          send({ type: "agent_settled", aborted: false });
        } else if (scenario === "recovered-tool-error") {
          send({ type: "extension_ui_request", id: "ui-status-1", method: "setStatus", statusKey: "tps", statusText: "42 tok/s" });
          send({ type: "extension_ui_request", id: "ui-status-2", method: "setStatus", statusKey: "tps", statusText: "45 tok/s" });
          send({ type: "tool_execution_end", toolCallId: "call-err", toolName: "powershell", isError: true, durationMs: 50 });
          finishRun();
        } else if (scenario === "extension-ui") {
          send({ type: "extension_ui_request", id: "ui-confirm-1", method: "confirm", title: "Confirm", message: "Proceed?" });
        } else if (scenario === "stall") {
          waitTimer = setTimeout(finishRun, 3500);
        } else {
          // Wait for external steer/follow_up/abort commands (safety timeout 30s).
          waitTimer = setTimeout(finishRun, 30000);
        }
        break;
      case "steer":
        steers.push(cmd.message);
        send({ type: "queue_update", steering: [...steers], followUp: [...followUps] });
        if (scenario === "settle-race-steer") {
          send({ type: "agent_settled", aborted: false });
          setTimeout(() => send({ id: cmd.id, type: "response", command: "steer", success: true, data: { disposition: "queued" } }), 50);
          setTimeout(() => {
            send({ type: "agent_start" });
            finishRun();
          }, 500);
          break;
        }
        send({ id: cmd.id, type: "response", command: "steer", success: true, data: { disposition: "queued" } });
        if (scenario === "wait-steer-single" || (scenario === "wait-steer" && followUps.length > 0)) {
          setTimeout(finishRun, 40);
        }
        break;
      case "follow_up":
        followUps.push(cmd.message);
        send({ type: "queue_update", steering: [...steers], followUp: [...followUps] });
        if (scenario === "settle-handled-follow-up") {
          // An extension consumed the message: run settles, no new turn will ever start.
          finishRun();
          setTimeout(() => send({ id: cmd.id, type: "response", command: "follow_up", success: true, data: { disposition: "handled" } }), 50);
          break;
        }
        if (scenario === "settle-race-follow-up") {
          // pi finishes the turn right as the follow-up arrives: agent_settled is
          // written BEFORE the response, and the new turn starts only afterwards.
          send({ type: "agent_settled", aborted: false });
          setTimeout(() => send({ id: cmd.id, type: "response", command: "follow_up", success: true, data: { disposition: "started" } }), 50);
          setTimeout(() => {
            send({ type: "agent_start" });
            finishRun();
          }, 500);
          break;
        }
        if (scenario === "same-chunk-settle-follow-up") {
          // Response, fast new turn, and agent_settled all arrive in a single stdout chunk.
          if (waitTimer) {
            clearTimeout(waitTimer);
            waitTimer = null;
          }
          settled = true;
          const answer = "STUB ANSWER\\nFOLLOWUP:" + followUps.join("|");
          process.stdout.write(
            [
              JSON.stringify({ id: cmd.id, type: "response", command: "follow_up", success: true, data: { disposition: "started" } }),
              JSON.stringify({ type: "agent_start" }),
              JSON.stringify({ type: "turn_end", message: { role: "assistant", content: [{ type: "text", text: answer }] } }),
              JSON.stringify({ type: "agent_settled", aborted: false }),
            ].join("\\n") + "\\n",
          );
          break;
        }
        send({ id: cmd.id, type: "response", command: "follow_up", success: true, data: { disposition: "queued" } });
        if (scenario === "wait-steer" && steers.length > 0) {
          setTimeout(finishRun, 40);
        }
        break;
      case "clear_queue":
        send({ id: cmd.id, type: "response", command: "clear_queue", success: true, data: { steering: [], followUp: [] } });
        break;
      case "abort_bash":
        bashAborted = true;
        send({ id: cmd.id, type: "response", command: "abort_bash", success: true });
        if (scenario === "wait-abort-bash") setTimeout(finishRun, 40);
        break;
      case "abort":
        if (scenario === "reject-abort") {
          send({ id: cmd.id, type: "response", command: "abort", success: false, error: "nothing to abort" });
          setTimeout(finishRun, 300);
          break;
        }
        if (scenario === "reject-abort-concurrent") {
          // Delay each rejection slightly so two concurrent aborts overlap in flight.
          const delay = (globalThis.__abortCount = (globalThis.__abortCount || 0) + 1) === 1 ? 80 : 160;
          setTimeout(() => {
            send({ id: cmd.id, type: "response", command: "abort", success: false, error: "nothing to abort" });
            if (delay === 160) setTimeout(finishRun, 80);
          }, delay);
          break;
        }
        aborted = true;
        send({ id: cmd.id, type: "response", command: "abort", success: true });
        finishRun();
        break;
      default:
        send({ id: cmd.id, type: "response", command: cmd.type, success: false, error: "unknown command" });
    }
  }
} else {
  send({ type: "session", id: "stub-session" });
  if (process.env.STUB_JSON_SCENARIO === "provider-error") {
    const errMsg = "OpenAI API error (401): invalid_api_key";
    send({ type: "turn_start" });
    send({
      type: "turn_end",
      message: { role: "assistant", stopReason: "error", errorMessage: errMsg, content: [] },
    });
    send({
      type: "agent_end",
      willRetry: false,
      messages: [{ role: "assistant", stopReason: "error", errorMessage: errMsg, content: [] }],
    });
    send({ type: "agent_settled", aborted: false });
  } else {
    send({ type: "tool_execution_start", toolName: "read", args: { path: "app.js" } });
    send({ type: "turn_end", message: { role: "assistant", content: [{ type: "text", text: "STUB ANSWER" }] } });
  }
}
`;

/** Temp scaffolding shared by every test in this file. */
function sandbox() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-plugin-runner-"));
  const dirs = {
    root,
    repo: path.join(root, "repo"),
    jobs: path.join(root, "jobs"),
    prompts: path.join(root, "prompts"),
    agent: path.join(root, "agent"),
    stub: path.join(root, "pi-stub.mjs"),
    argvLog: path.join(root, "argv.log"),
    promptLog: path.join(root, "prompt.log"),
  };
  for (const dir of [dirs.repo, dirs.jobs, dirs.prompts, dirs.agent]) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(dirs.stub, STUB);

  const git = (...args) => spawnSync("git", args, { cwd: dirs.repo, encoding: "utf8", windowsHide: true });
  git("init", "--initial-branch=main");
  git("config", "user.email", "test@example.com");
  git("config", "user.name", "Test");

  const makeEnv = (extraEnv = {}) => {
    const env = { ...process.env };
    delete env.PI_SUBAGENT_MODEL;
    delete env.PI_SUBAGENT_MODE;
    delete env.PI_SUBAGENT_STALL_SEC;
    return Object.assign(env, {
      PI_BIN: dirs.stub,
      PI_SUBAGENT_JOBS: dirs.jobs,
      PI_SUBAGENT_PROMPTS: dirs.prompts,
      PI_CODING_AGENT_DIR: dirs.agent,
      STUB_ARGV_LOG: dirs.argvLog,
      STUB_PROMPT_LOG: dirs.promptLog,
      ...extraEnv,
    });
  };

  const run = (args, extraEnv = {}, input = undefined) =>
    spawnSync(process.execPath, [RUNNER, ...args], {
      cwd: dirs.repo,
      encoding: "utf8",
      env: makeEnv(extraEnv),
      ...(input !== undefined ? { input } : {}),
      windowsHide: true,
    });

  const spawnAsync = (args, extraEnv = {}) =>
    spawn(process.execPath, [RUNNER, ...args], {
      cwd: dirs.repo,
      stdio: ["pipe", "pipe", "pipe"],
      env: makeEnv(extraEnv),
      windowsHide: true,
    });

  /** Argv the stub received, newest last. */
  const stubArgv = () => {
    if (!fs.existsSync(dirs.argvLog)) return [];
    return fs
      .readFileSync(dirs.argvLog, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  };

  /** RPC prompts the stub received, newest last. */
  const stubPrompts = () => {
    if (!fs.existsSync(dirs.promptLog)) return [];
    return fs
      .readFileSync(dirs.promptLog, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  };

  return { ...dirs, git, run, spawnAsync, stubArgv, stubPrompts, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
}

const promptOf = (argv) => argv[argv.indexOf("--") + 1] ?? "";
const toolsOf = (argv) => (argv.includes("--tools") ? argv[argv.indexOf("--tools") + 1] : null);
const excludeToolsOf = (argv) => (argv.includes("--exclude-tools") ? argv[argv.indexOf("--exclude-tools") + 1] : null);

test("help and version flags exit cleanly without spawning pi", () => {
  const box = sandbox();
  try {
    const help = box.run(["--help"]);
    assert.equal(help.status, 0);
    assert.match(help.stdout, /Usage:/);

    const shortHelp = box.run(["task", "-h"]);
    assert.equal(shortHelp.status, 0);
    assert.match(shortHelp.stdout, /Usage:/);

    const ver = box.run(["--version"]);
    assert.equal(ver.status, 0);
    assert.match(ver.stdout.trim(), /^\d+\.\d+\.\d+/);

    assert.equal(box.stubArgv().length, 0);
  } finally {
    box.cleanup();
  }
});

test("review keeps pi read-only even when --shell is passed", () => {
  const box = sandbox();
  try {
    fs.writeFileSync(path.join(box.repo, "app.js"), "export const value = 1;\n");
    box.git("add", ".");
    box.git("commit", "-m", "init");
    fs.writeFileSync(path.join(box.repo, "app.js"), "export const value = 2;\n");

    const result = box.run(["review", "--shell"]);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /STUB ANSWER/);
    assert.equal(toolsOf(box.stubArgv().at(-1)), "read,grep,find,ls");
    assert.equal(excludeToolsOf(box.stubArgv().at(-1)), null);
    assert.match(result.stderr, /read-only/);
    // Untrusted diffs: no repo-controlled extensions, MCP, skills, prompt templates, or project trust.
    for (const flag of ["--no-extensions", "--no-mcp", "--no-skills", "--no-prompt-templates", "--no-approve"]) {
      assert.ok(box.stubArgv().at(-1).includes(flag), `review must pass ${flag}`);
    }
    assert.ok(!box.stubArgv().at(-1).includes("--approve"), "review must not pass --approve");
  } finally {
    box.cleanup();
  }
});

test("task enforces orthogonal --write and --shell presets and supports --lean and --flag=value", () => {
  const box = sandbox();
  try {
    assert.equal(box.run(["task", "look around"]).status, 0);
    assert.equal(toolsOf(box.stubArgv().at(-1)), "+read,+grep,+find,+ls");
    assert.equal(excludeToolsOf(box.stubArgv().at(-1)), "edit,write,bash,powershell");

    assert.equal(box.run(["task", "edit it", "--write"]).status, 0);
    assert.equal(toolsOf(box.stubArgv().at(-1)), "+read,+grep,+find,+ls,+edit,+write");
    assert.equal(excludeToolsOf(box.stubArgv().at(-1)), "bash,powershell");

    assert.equal(box.run(["task", "run readonly script", "--shell", "--model=stub/fast"]).status, 0);
    const shellArgv = box.stubArgv().at(-1);
    assert.equal(toolsOf(shellArgv), "+read,+grep,+find,+ls,+bash,+powershell");
    assert.equal(excludeToolsOf(shellArgv), "edit,write");
    assert.equal(shellArgv[shellArgv.indexOf("--model") + 1], "stub/fast");

    assert.equal(box.run(["task", "edit and test", "--write", "--shell"]).status, 0);
    assert.equal(toolsOf(box.stubArgv().at(-1)), "+read,+grep,+find,+ls,+edit,+write,+bash,+powershell");
    assert.equal(excludeToolsOf(box.stubArgv().at(-1)), null);

    assert.equal(box.run(["task", "lean readonly", "--lean"]).status, 0);
    assert.equal(toolsOf(box.stubArgv().at(-1)), "read,grep,find,ls");
    assert.equal(excludeToolsOf(box.stubArgv().at(-1)), null);
  } finally {
    box.cleanup();
  }
});

test("foreground --json produces valid single JSON object on stdout", () => {
  const box = sandbox();
  try {
    const result = box.run(["task", "check json", "--json"]);
    assert.equal(result.status, 0, result.stderr);
    const parsed = JSON.parse(result.stdout);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.kind, "task");
    assert.equal(parsed.text, "STUB ANSWER");
    assert.equal(parsed.sessionId, "stub-session");
    assert.equal(parsed.toolCalls, 1);
  } finally {
    box.cleanup();
  }
});

test("an oversized review prompt travels as a file in json mode instead of breaking argv", () => {
  const box = sandbox();
  try {
    fs.writeFileSync(path.join(box.repo, "app.js"), "export const value = 1;\n");
    box.git("add", ".");
    box.git("commit", "-m", "init");
    // A diff far bigger than the argv budget below; inline it and the spawn dies.
    fs.writeFileSync(path.join(box.repo, "app.js"), `export const value = 2;\n${"// padding line\n".repeat(600)}`);

    const result = box.run(["review", "--mode", "json"], { PI_SUBAGENT_MAX_ARG_BYTES: "2000" });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /STUB ANSWER/);

    const prompt = promptOf(box.stubArgv().at(-1));
    assert.ok(Buffer.byteLength(prompt, "utf8") <= 2000, "argv prompt must stay under the OS limit");
    assert.match(prompt, /too large to pass on a/);

    const file = /(\S+\.md)/.exec(prompt)?.[1];
    assert.ok(file, `prompt should name the materialised file: ${prompt}`);
    const contents = fs.readFileSync(file, "utf8");
    assert.match(contents, /padding line/);
    assert.match(contents, /Review scope:/);
  } finally {
    box.cleanup();
  }
});

test("an unknown git ref is an error, not an empty review", () => {
  const box = sandbox();
  try {
    fs.writeFileSync(path.join(box.repo, "app.js"), "export const value = 1;\n");
    box.git("add", ".");
    box.git("commit", "-m", "init");

    const result = box.run(["review", "--base", "no-such-branch"]);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /not a git ref/);
    assert.doesNotMatch(result.stdout, /No changes to review/);
  } finally {
    box.cleanup();
  }
});

test("review embeds small untracked files so new code is reviewed", () => {
  const box = sandbox();
  try {
    fs.writeFileSync(path.join(box.repo, "app.js"), "export const value = 1;\n");
    box.git("add", ".");
    box.git("commit", "-m", "init");
    fs.writeFileSync(path.join(box.repo, "brand-new.js"), "export const fresh = 'UNTRACKED_MARKER';\n");

    const result = box.run(["review"]);
    assert.equal(result.status, 0, result.stderr);
    const prompt = box.stubPrompts().at(-1) || promptOf(box.stubArgv().at(-1));
    assert.match(prompt, /UNTRACKED_MARKER/);
  } finally {
    box.cleanup();
  }
});

test("unknown options and missing option values are rejected before anything runs", () => {
  const box = sandbox();
  try {
    const unknown = box.run(["task", "do it", "--writ"]);
    assert.equal(unknown.status, 2);
    assert.match(unknown.stderr, /unknown option: --writ/);

    const missing = box.run(["task", "do it", "--model", "--write"]);
    assert.equal(missing.status, 2);
    assert.match(missing.stderr, /missing value for option: --model/);

    assert.equal(box.stubArgv().length, 0, "pi must not be spawned");
  } finally {
    box.cleanup();
  }
});

test("background task runs to completion, honours --output, and exposes status/result/log", async () => {
  const box = sandbox();
  try {
    const outRel = path.join("reports", "result.txt");
    const launched = box.run(["task", "background check", "--background", "--output", outRel, "--json"]);
    assert.equal(launched.status, 0, launched.stderr);
    const { jobId } = JSON.parse(launched.stdout);
    assert.ok(jobId);

    // Poll until the detached stub completes (usually < 200ms).
    let statusObj = null;
    for (let i = 0; i < 40; i += 1) {
      const check = box.run(["status", jobId, "--json"]);
      assert.equal(check.status, 0, check.stderr);
      statusObj = JSON.parse(check.stdout);
      if (statusObj.status === "finished" || statusObj.status === "failed") break;
      await new Promise((r) => setTimeout(r, 100));
    }

    assert.equal(statusObj.status, "finished");
    assert.equal(statusObj.sessionId, "stub-session");

    const written = fs.readFileSync(path.join(box.repo, outRel), "utf8");
    assert.equal(written, "STUB ANSWER");

    const res = box.run(["result", jobId]);
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /STUB ANSWER/);

    const log = box.run(["log", jobId, "--tail", "5"]);
    assert.equal(log.status, 0, log.stderr);
    assert.match(log.stdout, /tool_execution_start/);
  } finally {
    box.cleanup();
  }
});

test("status never prints tools: undefined when meta.preset is absent", () => {
  const box = sandbox();
  try {
    const id = "task-2026-01-01T00-00-00-dddddd";
    fs.mkdirSync(path.join(box.jobs, id), { recursive: true });
    fs.writeFileSync(
      path.join(box.jobs, id, "meta.json"),
      JSON.stringify({
        id,
        kind: "task",
        cwd: box.repo,
        status: "finished",
        phase: "completed",
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        finishedAt: new Date().toISOString(),
        pid: null,
        exitCode: 0,
      }),
    );

    const status = box.run(["status", id]);
    assert.equal(status.status, 0, status.stderr);
    assert.doesNotMatch(status.stdout, /tools: undefined/);
    assert.match(status.stdout, /tools: default/);
  } finally {
    box.cleanup();
  }
});

test("an unresolvable job id never falls back to another job", () => {
  const box = sandbox();
  const sleeper = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { stdio: "ignore", windowsHide: true });
  try {
    const id = "task-2026-01-01T00-00-00-aaaaaa";
    fs.mkdirSync(path.join(box.jobs, id), { recursive: true });
    fs.writeFileSync(
      path.join(box.jobs, id, "meta.json"),
      JSON.stringify({
        id,
        kind: "task",
        cwd: box.repo,
        status: "running",
        phase: "running",
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        startedAt: new Date().toISOString(),
        pid: sleeper.pid,
        toolCalls: 0,
        prompt: "legit running job",
      }),
    );

    const cancelled = box.run(["cancel", "definitely-not-a-job"]);
    assert.equal(cancelled.status, 1);
    assert.match(cancelled.stderr, /no job matches/);
    assert.doesNotMatch(cancelled.stdout, /Cancelled task-/);
    assert.equal(JSON.parse(fs.readFileSync(path.join(box.jobs, id, "meta.json"), "utf8")).status, "running");
    assert.doesNotThrow(() => process.kill(sleeper.pid, 0), "the running job's process must survive");

    const status = box.run(["status", "definitely-not-a-job"]);
    assert.equal(status.status, 1);
    assert.match(status.stderr, /no job matches/);

    const result = box.run(["result", "definitely-not-a-job"]);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /no job matches/);
  } finally {
    sleeper.kill("SIGKILL");
    box.cleanup();
  }
});

test("result finds a timed-out job and reports why it is empty", () => {
  const box = sandbox();
  try {
    const id = "review-2026-01-01T00-00-00-bbbbbb";
    fs.mkdirSync(path.join(box.jobs, id), { recursive: true });
    fs.writeFileSync(
      path.join(box.jobs, id, "meta.json"),
      JSON.stringify({
        id,
        kind: "review",
        cwd: box.repo,
        status: "timed_out",
        phase: "timed out",
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        startedAt: new Date().toISOString(),
        finishedAt: new Date().toISOString(),
        pid: null,
        exitCode: 124,
        toolCalls: 2,
        prompt: "big review",
      }),
    );

    const withText = box.run(["result"]);
    assert.equal(withText.status, 1);
    assert.match(withText.stdout, /produced no output/);
    assert.doesNotMatch(withText.stdout, /No finished pi job/);
  } finally {
    box.cleanup();
  }
});

test("a job killed before pi started shows its stderr, not silence", () => {
  const box = sandbox();
  try {
    const id = "review-2026-01-01T00-00-00-cccccc";
    fs.mkdirSync(path.join(box.jobs, id), { recursive: true });
    fs.writeFileSync(
      path.join(box.jobs, id, "meta.json"),
      JSON.stringify({
        id,
        kind: "review",
        cwd: box.repo,
        status: "failed",
        phase: "pi exited non-zero",
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        pid: null,
        exitCode: 127,
        prompt: "big review",
        stderr: "failed to spawn pi: spawn ENAMETOOLONG",
      }),
    );

    const result = box.run(["result"]);
    assert.match(result.stdout, /ENAMETOOLONG/);
  } finally {
    box.cleanup();
  }
});

test("setup reports an unconfigured model instead of invalid credentials", () => {
  const box = sandbox();
  try {
    const result = box.run(["setup", "--json"], { STUB_MODE: "auth-usage" });
    const report = JSON.parse(result.stdout);
    assert.equal(result.status, 1);
    assert.equal(report.auth.state, "unconfigured");
    assert.match(report.auth.detail, /no default model or provider/);
  } finally {
    box.cleanup();
  }
});

test("unknown short flags like -w are rejected with exit code 2", () => {
  const box = sandbox();
  try {
    const res = box.run(["task", "fix it", "-w"]);
    assert.equal(res.status, 2);
    assert.match(res.stderr, /unknown option: -w/);
    assert.equal(box.stubArgv().length, 0);
  } finally {
    box.cleanup();
  }
});

test("--resume-last skips a newer failed job with no sessionId and resumes the prior session", () => {
  const box = sandbox();
  try {
    const older = "task-2026-01-01T00-00-00-111111";
    const newerFailed = "task-2026-01-02T00-00-00-222222";
    fs.mkdirSync(path.join(box.jobs, older), { recursive: true });
    fs.mkdirSync(path.join(box.jobs, newerFailed), { recursive: true });
    fs.writeFileSync(
      path.join(box.jobs, older, "meta.json"),
      JSON.stringify({
        id: older,
        kind: "task",
        cwd: box.repo,
        status: "finished",
        sessionId: "prev-good-session",
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
      }),
    );
    fs.writeFileSync(
      path.join(box.jobs, newerFailed, "meta.json"),
      JSON.stringify({
        id: newerFailed,
        kind: "task",
        cwd: box.repo,
        status: "failed",
        sessionId: null,
        createdAt: "2026-01-02T00:00:00.000Z",
        updatedAt: "2026-01-02T00:00:00.000Z",
      }),
    );

    const res = box.run(["task", "continue", "--resume-last"]);
    assert.equal(res.status, 0, res.stderr);
    const lastArgv = box.stubArgv().at(-1);
    assert.equal(lastArgv[lastArgv.indexOf("--session-id") + 1], "prev-good-session");
  } finally {
    box.cleanup();
  }
});

test("invoking pi-runner through a symlink (npm bin style) executes normally", () => {
  if (process.platform === "win32") return;
  const box = sandbox();
  try {
    const link = path.join(box.root, "pi-runner-link");
    fs.symlinkSync(RUNNER, link);
    const res = spawnSync(process.execPath, [link, "--version"], { encoding: "utf8", windowsHide: true });
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout.trim(), /^\d+\.\d+\.\d+/);
  } finally {
    box.cleanup();
  }
});

test("relative --cwd is normalized so status matches jobs started from the same directory", () => {
  const box = sandbox();
  try {
    const sub = path.join(box.repo, "subdir");
    fs.mkdirSync(sub, { recursive: true });
    const id = "task-2026-01-01T00-00-00-eeeeee";
    fs.mkdirSync(path.join(box.jobs, id), { recursive: true });
    fs.writeFileSync(
      path.join(box.jobs, id, "meta.json"),
      JSON.stringify({
        id,
        kind: "task",
        cwd: sub,
        status: "finished",
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        prompt: "sub task",
      }),
    );

    const status = box.run(["status", "--cwd", "./subdir", "--json"]);
    assert.equal(status.status, 0, status.stderr);
    const list = JSON.parse(status.stdout);
    assert.equal(list.length, 1);
    assert.equal(list[0].id, id);
  } finally {
    box.cleanup();
  }
});

test("task lets pi resolve its own settings default model unless explicitly overridden", () => {
  const box = sandbox();
  try {
    fs.writeFileSync(
      path.join(box.agent, "settings.json"),
      JSON.stringify({ defaultProvider: "anthropic", defaultModel: "claude-sonnet" }),
    );

    const implicit = box.run(["task", "use pi default"]);
    assert.equal(implicit.status, 0, implicit.stderr);
    assert.equal(box.stubArgv().at(-1).includes("--model"), false);

    const viaEnv = box.run(["task", "use env model"], { PI_SUBAGENT_MODEL: "google/gemini-pro" });
    assert.equal(viaEnv.status, 0, viaEnv.stderr);
    const envArgv = box.stubArgv().at(-1);
    assert.equal(envArgv[envArgv.indexOf("--model") + 1], "google/gemini-pro");
  } finally {
    box.cleanup();
  }
});

test("oversized prompt automatically includes read when custom --tools omits it in json mode", () => {
  const box = sandbox();
  try {
    const res = box.run(["task", "x".repeat(3000), "--mode", "json", "--tools", "edit,write"], {
      PI_SUBAGENT_MAX_ARG_BYTES: "500",
    });
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stderr, /adding "read" to --tools/);
    assert.equal(toolsOf(box.stubArgv().at(-1)), "read,edit,write");
  } finally {
    box.cleanup();
  }
});

test("setup classifies pi auth check exit-2 usage errors as unknown, not invalid", () => {
  const box = sandbox();
  try {
    const result = box.run(["setup", "--json"], {
      PI_SUBAGENT_MODEL: "stub/model",
      STUB_MODE: "auth-usage",
    });
    const report = JSON.parse(result.stdout);
    assert.equal(result.status, 1);
    assert.equal(report.auth.state, "unknown");
    assert.match(report.auth.detail, /require --provider/i);
  } finally {
    box.cleanup();
  }
});

test("value flags followed by an unknown flag are rejected instead of swallowing the typo", () => {
  const box = sandbox();
  try {
    const res = box.run(["task", "do it", "--model", "--writ"]);
    assert.equal(res.status, 2);
    assert.match(res.stderr, /unknown option: --writ/);
    assert.equal(box.stubArgv().length, 0);
  } finally {
    box.cleanup();
  }
});

test("foreground run records its session so --resume-last works without --background", () => {
  const box = sandbox();
  try {
    const first = box.run(["task", "first foreground step"]);
    assert.equal(first.status, 0, first.stderr);

    const resumed = box.run(["task", "second step", "--resume-last"]);
    assert.equal(resumed.status, 0, resumed.stderr);
    const lastArgv = box.stubArgv().at(-1);
    assert.equal(lastArgv[lastArgv.indexOf("--session-id") + 1], "stub-session");

    const status = box.run(["status", "--json"]);
    assert.equal(status.status, 0, status.stderr);
    const jobs = JSON.parse(status.stdout);
    assert.equal(jobs.length, 2);
    assert.equal(jobs[0].mode, "foreground");
  } finally {
    box.cleanup();
  }
});

test("result prints a hint when a background worker exited before writing any log", () => {
  const box = sandbox();
  try {
    const id = "task-2026-01-01T00-00-00-ffffff";
    fs.mkdirSync(path.join(box.jobs, id), { recursive: true });
    fs.writeFileSync(
      path.join(box.jobs, id, "meta.json"),
      JSON.stringify({
        id,
        kind: "task",
        cwd: box.repo,
        status: "failed",
        phase: "process exited without reporting completion",
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        pid: null,
        exitCode: null,
        prompt: "detached task",
      }),
    );

    const res = box.run(["result", id]);
    assert.equal(res.status, 1);
    assert.match(res.stdout, /Hint:.*without --background/);
  } finally {
    box.cleanup();
  }
});

/** Helper: wait for a spawned runner process to exit and collect stdout/stderr. */
function waitChild(child) {
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

/** Helper: poll status --json until a predicate matches a job within a wall-clock budget. */
async function waitForJob(box, predicate, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const check = box.run(["status", "--json"]);
    if (check.status === 0) {
      const list = JSON.parse(check.stdout);
      const found = list.find(predicate);
      if (found) return found;
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  return null;
}

test("invalid --mode value is rejected with exit code 2", () => {
  const box = sandbox();
  try {
    const res = box.run(["task", "hello", "--mode", "bogus"]);
    assert.equal(res.status, 2);
    assert.match(res.stderr, /invalid --mode/);
    assert.equal(box.stubArgv().length, 0);
  } finally {
    box.cleanup();
  }
});

test("foreground RPC job supports live status, mid-run steer, follow-up, summary log, and cleans up control.json", async () => {
  const box = sandbox();
  try {
    const child = box.spawnAsync(["task", "investigate auth bug"], { STUB_RPC_SCENARIO: "wait-steer" });
    const done = waitChild(child);

    const active = await waitForJob(box, (j) => j.status === "running" && j.controllable === true && j.phase === "tool");
    assert.ok(active, "foreground RPC job should register as running and controllable");

    const detail = box.run(["status", active.id]);
    assert.equal(detail.status, 0, detail.stderr);
    assert.match(detail.stdout, /RPC active/);
    assert.match(detail.stdout, /tool: read\(app\.js\)/);
    assert.match(detail.stdout, /\$0\.0015/);

    // Steer without passing job-id (auto-targets newest running job in cwd).
    const steerRes = box.run(["steer", "only fix the auth edge case", "--json"]);
    assert.equal(steerRes.status, 0, steerRes.stderr);
    assert.equal(JSON.parse(steerRes.stdout).ok, true);

    // Follow-up with explicit job-id.
    const followRes = box.run(["follow-up", active.id, "add regression test", "--json"]);
    assert.equal(followRes.status, 0, followRes.stderr);
    assert.equal(JSON.parse(followRes.stdout).ok, true);

    const finished = await done;
    assert.equal(finished.code, 0, finished.stderr);
    assert.match(finished.stdout, /STEERED:only fix the auth edge case/);
    assert.match(finished.stdout, /FOLLOWUP:add regression test/);
    assert.match(finished.stderr, /\$0\.0042/);

    // Control file must be deleted on completion.
    assert.equal(fs.existsSync(path.join(box.jobs, active.id, "control.json")), false);

    const finalStatus = JSON.parse(box.run(["status", active.id, "--json"]).stdout);
    assert.equal(finalStatus.status, "finished");
    assert.equal(finalStatus.controllable, false);
    assert.equal(finalStatus.steersSent, 1);
    assert.equal(finalStatus.followUpsSent, 1);
    assert.equal(finalStatus.contextUsage?.percent, 6);

    const summaryLog = box.run(["log", active.id, "--summary"]);
    assert.equal(summaryLog.status, 0, summaryLog.stderr);
    assert.match(summaryLog.stdout, /\[control\] steer: only fix the auth edge case/);
    assert.match(summaryLog.stdout, /\[control\] follow_up: add regression test/);
    assert.match(summaryLog.stdout, /\[settled\] completed/);
  } finally {
    box.cleanup();
  }
});

test("follow-up accepted right after agent_settled does not shut the run down", async () => {
  const box = sandbox();
  try {
    const child = box.spawnAsync(["task", "race follow-up"], { STUB_RPC_SCENARIO: "settle-race-follow-up" });
    const done = waitChild(child);

    const active = await waitForJob(box, (j) => j.status === "running" && j.controllable === true && j.phase === "tool");
    assert.ok(active);

    const followRes = box.run(["follow-up", active.id, "late follow-up", "--json"]);
    assert.equal(followRes.status, 0, followRes.stderr);
    assert.equal(JSON.parse(followRes.stdout).ok, true);

    const finished = await done;
    assert.equal(finished.code, 0, finished.stderr);
    // The turn started by the accepted follow-up must run to completion.
    assert.match(finished.stdout, /FOLLOWUP:late follow-up/);
    const finalMeta = JSON.parse(box.run(["status", active.id, "--json"]).stdout);
    assert.equal(finalMeta.status, "finished");
    assert.equal(finalMeta.followUpsSent, 1);
  } finally {
    box.cleanup();
  }
});

test("steer does not swallow a first word that merely resembles part of an old job id", async () => {
  const box = sandbox();
  try {
    // A single finished review job in history used to capture the word "review".
    const oldId = "review-2026-01-01T00-00-00-abc123";
    fs.mkdirSync(path.join(box.jobs, oldId), { recursive: true });
    fs.writeFileSync(
      path.join(box.jobs, oldId, "meta.json"),
      JSON.stringify({ id: oldId, kind: "review", status: "finished", cwd: box.repo, createdAt: "2026-01-01T00:00:00.000Z" }),
    );

    const child = box.spawnAsync(["task", "steer word test"], { STUB_RPC_SCENARIO: "wait-steer-single" });
    const done = waitChild(child);
    const active = await waitForJob(box, (j) => j.status === "running" && j.controllable === true);
    assert.ok(active);

    const steerRes = box.run(["steer", "review the auth flow", "--json"]);
    assert.equal(steerRes.status, 0, steerRes.stderr);
    assert.equal(JSON.parse(steerRes.stdout).ok, true);

    const finished = await done;
    assert.equal(finished.code, 0, finished.stderr);
    assert.match(finished.stdout, /STEERED:review the auth flow/);
  } finally {
    box.cleanup();
  }
});

test("abort rejected by pi does not force exit 130 / cancelled on a run that finishes normally", async () => {
  const box = sandbox();
  try {
    const child = box.spawnAsync(["task", "reject abort"], { STUB_RPC_SCENARIO: "reject-abort" });
    const done = waitChild(child);
    const active = await waitForJob(box, (j) => j.status === "running" && j.controllable === true);
    assert.ok(active);

    const ab = box.run(["abort", active.id]);
    assert.equal(ab.status, 1, "rejected abort must be reported as a failure");

    const finished = await done;
    assert.equal(finished.code, 0, finished.stderr);
    const finalMeta = JSON.parse(box.run(["status", active.id, "--json"]).stdout);
    assert.equal(finalMeta.status, "finished");
    assert.notEqual(finalMeta.aborted, true);
  } finally {
    box.cleanup();
  }
});

test("unwritable --output path does not leave the foreground job stuck in running", () => {
  const box = sandbox();
  try {
    const outDir = path.join(box.repo, "out-is-a-directory");
    fs.mkdirSync(outDir);
    const res = box.run(["task", "write output", "--output", outDir]);
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stderr, /could not write --output/);

    const jobDirs = fs.readdirSync(box.jobs);
    assert.equal(jobDirs.length, 1);
    const meta = JSON.parse(fs.readFileSync(path.join(box.jobs, jobDirs[0], "meta.json"), "utf8"));
    assert.equal(meta.status, "finished");
    assert.equal(meta.sessionId, "stub-session");
    assert.match(meta.outputFileError, /could not write --output file/);

    const statusText = box.run(["status", jobDirs[0]]);
    assert.equal(statusText.status, 0, statusText.stderr);
    assert.match(statusText.stdout, /warning:\s+could not write --output file/);
  } finally {
    box.cleanup();
  }
});

test("steer accepted right after agent_settled does not shut the run down", async () => {
  const box = sandbox();
  try {
    const child = box.spawnAsync(["task", "race steer"], { STUB_RPC_SCENARIO: "settle-race-steer" });
    const done = waitChild(child);
    const active = await waitForJob(box, (j) => j.status === "running" && j.controllable === true && j.phase === "tool");
    assert.ok(active);

    const res = box.run(["steer", active.id, "late steer", "--json"]);
    assert.equal(res.status, 0, res.stderr);
    assert.equal(JSON.parse(res.stdout).ok, true);

    const finished = await done;
    assert.equal(finished.code, 0, finished.stderr);
    assert.match(finished.stdout, /STEERED:late steer/);
  } finally {
    box.cleanup();
  }
});

test("follow-up consumed by an extension (disposition handled) still lets the settled run shut down", async () => {
  const box = sandbox();
  try {
    // --timeout 12 turns a regression (run hangs waiting for a turn that never starts) into a fast failure.
    const child = box.spawnAsync(["task", "handled follow-up", "--timeout", "12"], { STUB_RPC_SCENARIO: "settle-handled-follow-up" });
    const done = waitChild(child);
    const active = await waitForJob(box, (j) => j.status === "running" && j.controllable === true && j.phase === "tool");
    assert.ok(active);

    const res = box.run(["follow-up", active.id, "/ext-command", "--json"]);
    assert.equal(res.status, 0, res.stderr);

    const started = Date.now();
    const finished = await done;
    assert.equal(finished.code, 0, `run must exit normally, got ${finished.code}: ${finished.stderr}`);
    assert.ok(Date.now() - started < 10_000, "run must not wait for the timeout");
    assert.match(finished.stdout, /STUB ANSWER/);
  } finally {
    box.cleanup();
  }
});

test("follow-up whose new turn settles in the same stdout chunk shuts down cleanly", async () => {
  const box = sandbox();
  try {
    // --timeout 12 turns a microtask-overwrite regression (hanging forever) into a fast failure.
    const child = box.spawnAsync(["task", "same chunk follow-up", "--timeout", "12"], {
      STUB_RPC_SCENARIO: "same-chunk-settle-follow-up",
    });
    const done = waitChild(child);
    const active = await waitForJob(box, (j) => j.status === "running" && j.controllable === true && j.phase === "tool");
    assert.ok(active);

    const started = Date.now();
    const res = box.run(["follow-up", active.id, "fast turn", "--json"]);
    assert.equal(res.status, 0, res.stderr);
    assert.equal(JSON.parse(res.stdout).ok, true);

    const finished = await done;
    assert.equal(finished.code, 0, `run must exit normally, got ${finished.code}: ${finished.stderr}`);
    assert.ok(Date.now() - started < 10_000, "run must not wait for the timeout");
    assert.match(finished.stdout, /FOLLOWUP:fast turn/);
  } finally {
    box.cleanup();
  }
});

test("steer/follow-up treat a bare 6-hex first word as a job id only for a live job", async () => {
  const box = sandbox();
  try {
    // A finished job whose suffix is an ordinary-looking hex word must not capture the message.
    const oldId = "task-2026-01-01T00-00-00-abc123";
    fs.mkdirSync(path.join(box.jobs, oldId), { recursive: true });
    fs.writeFileSync(
      path.join(box.jobs, oldId, "meta.json"),
      JSON.stringify({ id: oldId, kind: "task", status: "finished", cwd: box.repo, createdAt: "2026-01-01T00:00:00.000Z" }),
    );
    // An unreconciled zombie job (dead PID still marked "running" on disk) must also not capture the word.
    const zombieId = "task-2026-01-02T00-00-00-decade";
    fs.mkdirSync(path.join(box.jobs, zombieId), { recursive: true });
    fs.writeFileSync(
      path.join(box.jobs, zombieId, "meta.json"),
      JSON.stringify({
        id: zombieId,
        kind: "task",
        status: "running",
        pid: 999_999_999,
        cwd: box.repo,
        createdAt: "2026-01-02T00:00:00.000Z",
      }),
    );

    const child = box.spawnAsync(["task", "bare suffix"], { STUB_RPC_SCENARIO: "wait-steer" });
    const done = waitChild(child);
    const active = await waitForJob(box, (j) => j.status === "running" && j.controllable === true && j.phase === "tool");
    assert.ok(active);

    const suffix = active.id.slice(-6);
    assert.match(suffix, /^[0-9a-f]{6}$/i);
    const steerRes = box.run(["steer", suffix, "positive message", "--json"]);
    assert.equal(steerRes.status, 0, steerRes.stderr);
    assert.equal(JSON.parse(steerRes.stdout).jobId, active.id);

    const zombieWordRes = box.run(["steer", "decade", "old bug", "--json"]);
    assert.equal(zombieWordRes.status, 0, zombieWordRes.stderr);
    assert.equal(JSON.parse(zombieWordRes.stdout).jobId, active.id);

    const followRes = box.run(["follow-up", "abc123", "is just a word", "--json"]);
    assert.equal(followRes.status, 0, followRes.stderr);

    const finished = await done;
    assert.equal(finished.code, 0, finished.stderr);
    assert.match(finished.stdout, /STEERED:positive message\|decade old bug/);
    assert.match(finished.stdout, /FOLLOWUP:abc123 is just a word/);
  } finally {
    box.cleanup();
  }
});

test("background --output write failure keeps the completed run finished", async () => {
  const box = sandbox();
  try {
    const outDir = path.join(box.repo, "out-is-a-directory");
    fs.mkdirSync(outDir);
    const launched = box.run(["task", "bg output fail", "--background", "--output", outDir, "--json"]);
    assert.equal(launched.status, 0, launched.stderr);
    const { jobId } = JSON.parse(launched.stdout);

    let statusObj = null;
    for (let i = 0; i < 60; i += 1) {
      statusObj = JSON.parse(box.run(["status", jobId, "--json"]).stdout);
      if (statusObj.status === "finished" || statusObj.status === "failed") break;
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.equal(statusObj.status, "finished");
    assert.equal(statusObj.sessionId, "stub-session");
    const raw = JSON.parse(fs.readFileSync(path.join(box.jobs, jobId, "meta.json"), "utf8"));
    assert.match(raw.outputFileError, /could not write --output file/);

    const statusText = box.run(["status", jobId]);
    assert.equal(statusText.status, 0, statusText.stderr);
    assert.match(statusText.stdout, /warning:\s+could not write --output file/);

    const resultText = box.run(["result", jobId]);
    assert.equal(resultText.status, 0, resultText.stderr);
    assert.match(resultText.stderr, /could not write --output file/);
  } finally {
    box.cleanup();
  }
});

test("abort --bash interrupts only the active bash command and lets the run finish", async () => {
  const box = sandbox();
  try {
    const child = box.spawnAsync(["task", "run tests", "--shell"], { STUB_RPC_SCENARIO: "wait-abort-bash" });
    const done = waitChild(child);

    const active = await waitForJob(box, (j) => j.status === "running" && j.controllable === true);
    assert.ok(active, "running RPC job should expose control channel");

    const ab = box.run(["abort", active.id, "--bash"]);
    assert.equal(ab.status, 0, ab.stderr);
    assert.match(ab.stdout, /Aborted active bash command/);

    const finished = await done;
    assert.equal(finished.code, 0, finished.stderr);
    assert.match(finished.stdout, /BASH_ABORTED/);
  } finally {
    box.cleanup();
  }
});

test("graceful abort stops a running RPC job with exit 130 while preserving sessionId", async () => {
  const box = sandbox();
  try {
    const child = box.spawnAsync(["task", "long task"], { STUB_RPC_SCENARIO: "wait-abort" });
    const done = waitChild(child);

    const active = await waitForJob(box, (j) => j.status === "running" && j.controllable === true);
    assert.ok(active);

    const ab = box.run(["abort", active.id, "--json"]);
    assert.equal(ab.status, 0, ab.stderr);
    assert.equal(JSON.parse(ab.stdout).ok, true);

    const finished = await done;
    assert.equal(finished.code, 130, finished.stderr);

    const finalMeta = JSON.parse(box.run(["status", active.id, "--json"]).stdout);
    assert.equal(finalMeta.status, "cancelled");
    assert.equal(finalMeta.aborted, true);
    assert.equal(finalMeta.sessionId, "stub-session");
    assert.equal(fs.existsSync(path.join(box.jobs, active.id, "control.json")), false);
  } finally {
    box.cleanup();
  }
});

test("blocking extension_ui_request is auto-cancelled so headless RPC runs never hang", () => {
  const box = sandbox();
  try {
    const res = box.run(["task", "check extension ui"], { STUB_RPC_SCENARIO: "extension-ui" });
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /UI_CANCELLED/);
  } finally {
    box.cleanup();
  }
});

test("foreground stdin /steer command steers a running RPC job", async () => {
  const box = sandbox();
  try {
    const child = box.spawnAsync(["task", "stdin steer test"], { STUB_RPC_SCENARIO: "wait-steer-single" });
    const done = waitChild(child);

    const active = await waitForJob(box, (j) => j.status === "running" && j.controllable === true);
    assert.ok(active);

    child.stdin.write("/steer redirected via stdin\n");
    const finished = await done;
    assert.equal(finished.code, 0, finished.stderr);
    assert.match(finished.stdout, /STEERED:redirected via stdin/);
  } finally {
    box.cleanup();
  }
});

test("stall warnings appear in status for silent running jobs and on live stderr", async () => {
  const box = sandbox();
  try {
    // 1. Live stderr stall warning when --stall-warn 1 expires during quiet stub run.
    const res = box.run(["task", "slow step", "--stall-warn", "1"], { STUB_RPC_SCENARIO: "stall" });
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stderr, /^→ /m);
    assert.match(res.stderr, /warning: possible stall/i);

    // 1b. --quiet suppresses per-tool progress while keeping job ID, stall warnings, and summary footer.
    const quietRes = box.run(["task", "--quiet", "--stall-warn", "1", "--", "-dash-prefixed slow step"], {
      STUB_RPC_SCENARIO: "stall",
    });
    assert.equal(quietRes.status, 0, quietRes.stderr);
    assert.match(quietRes.stderr, /\[pi-runner\] job task/);
    assert.match(quietRes.stderr, /warning: possible stall/i);
    assert.match(quietRes.stderr, /\[pi-runner\] done /);
    assert.doesNotMatch(quietRes.stderr, /^→ /m);
    assert.equal(box.stubPrompts().at(-1), "-dash-prefixed slow step");

    // 2. Status command flags a running job whose lastEventAt is stale.
    const sleeper = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { stdio: "ignore", windowsHide: true });
    try {
      const id = "task-2026-01-01T00-00-00-999999";
      fs.mkdirSync(path.join(box.jobs, id), { recursive: true });
      const tenMinAgo = new Date(Date.now() - 10 * 60 * 1000).toISOString();
      fs.writeFileSync(
        path.join(box.jobs, id, "meta.json"),
        JSON.stringify({
          id,
          kind: "task",
          cwd: box.repo,
          status: "running",
          phase: "tool",
          activeTool: { name: "bash", summary: "bash(npm test)", startedAt: tenMinAgo },
          lastEventAt: tenMinAgo,
          startedAt: tenMinAgo,
          createdAt: tenMinAgo,
          updatedAt: tenMinAgo,
          pid: sleeper.pid,
          stallWarnMs: 60_000,
          prompt: "stalled job",
        }),
      );

      const statusText = box.run(["status", id]);
      assert.equal(statusText.status, 0, statusText.stderr);
      assert.match(statusText.stdout, /POSSIBLE STALL/);

      const statusJson = JSON.parse(box.run(["status", id, "--json"]).stdout);
      assert.equal(statusJson.stalled, true);
      assert.match(statusJson.stallWarning, /bash\(npm test\)/);
    } finally {
      sleeper.kill("SIGKILL");
    }
  } finally {
    box.cleanup();
  }
});

test("background RPC worker fails closed when prompt.txt is missing instead of running a truncated summary", () => {
  const box = sandbox();
  try {
    const id = "task-2026-01-01T00-00-00-aa11bb";
    fs.mkdirSync(path.join(box.jobs, id), { recursive: true });
    fs.writeFileSync(
      path.join(box.jobs, id, "meta.json"),
      JSON.stringify({
        id,
        kind: "task",
        mode: "background",
        runMode: "rpc",
        cwd: box.repo,
        status: "starting",
        phase: "queued",
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        prompt: "truncated summary only",
      }),
    );
    fs.writeFileSync(path.join(box.jobs, id, "argv.json"), JSON.stringify(["--mode", "rpc"]));

    const res = box.run(["__run", id]);
    assert.equal(res.status, 1);
    assert.equal(box.stubArgv().length, 0, "pi must not be spawned when prompt.txt is missing");

    const meta = JSON.parse(fs.readFileSync(path.join(box.jobs, id, "meta.json"), "utf8"));
    assert.equal(meta.status, "failed");
    assert.equal(meta.phase, "prompt file missing");
    assert.equal(fs.existsSync(path.join(box.jobs, id, "control.json")), false);
  } finally {
    box.cleanup();
  }
});

test("fast-failing RPC spawn never leaves behind a stale control.json file", () => {
  const box = sandbox();
  try {
    const missingBin = path.join(box.root, "does-not-exist-pi-binary");
    const res = box.run(["task", "should fail to spawn", "--json"], { PI_BIN: missingBin });
    assert.equal(res.status, 127);
    const parsed = JSON.parse(res.stdout);
    assert.ok(parsed.jobId);
    assert.equal(fs.existsSync(path.join(box.jobs, parsed.jobId, "control.json")), false);
    const meta = JSON.parse(fs.readFileSync(path.join(box.jobs, parsed.jobId, "meta.json"), "utf8"));
    assert.equal(meta.controllable, false);
  } finally {
    box.cleanup();
  }
});

test("steer --stdin delivers piped multi-line text to a running RPC job", async () => {
  const box = sandbox();
  try {
    const child = box.spawnAsync(["task", "stdin pipe test"], { STUB_RPC_SCENARIO: "wait-steer-single" });
    const done = waitChild(child);

    const active = await waitForJob(box, (j) => j.status === "running" && j.controllable === true);
    assert.ok(active);

    const env = { ...process.env, PI_BIN: box.stub, PI_SUBAGENT_JOBS: box.jobs, PI_CODING_AGENT_DIR: box.agent };
    const steerRes = spawnSync(process.execPath, [RUNNER, "steer", active.id, "--stdin", "--json"], {
      cwd: box.repo,
      input: "line one\nline two\n",
      encoding: "utf8",
      env,
      windowsHide: true,
    });
    assert.equal(steerRes.status, 0, steerRes.stderr);
    assert.equal(JSON.parse(steerRes.stdout).ok, true);

    const finished = await done;
    assert.equal(finished.code, 0, finished.stderr);
    assert.match(finished.stdout, /STEERED:line one\nline two/);
  } finally {
    box.cleanup();
  }
});

test("recovered tool error does not print a false failure on exit 0, and setStatus ticks are omitted from pi.log", () => {
  const box = sandbox();
  try {
    const res = box.run(["task", "recover and finish"], { STUB_RPC_SCENARIO: "recovered-tool-error" });
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /STUB ANSWER/);
    assert.ok(!res.stderr.includes("powershell failed"), `unexpected false failure in stderr: ${res.stderr}`);

    const statusAll = box.run(["status", "--all"]);
    assert.equal(statusAll.status, 0, statusAll.stderr);
    const shortIdMatch = /task\u2026[0-9a-f]{6}/.exec(statusAll.stdout);
    assert.ok(shortIdMatch, `expected short job id in status output: ${statusAll.stdout}`);

    // The short display id copied from `status --all` must work directly in follow-up commands.
    const detail = box.run(["status", shortIdMatch[0], "--json"]);
    assert.equal(detail.status, 0, detail.stderr);
    const parsedDetail = JSON.parse(detail.stdout);
    assert.equal(parsedDetail.status, "finished");

    // Verify noisy setStatus extension_ui_request ticks were filtered out of pi.log.
    const rawLog = fs.readFileSync(parsedDetail.logPath, "utf8");
    assert.ok(!rawLog.includes("setStatus"), "setStatus UI ticks must not bloat pi.log");

    // Verify --json exposes toolErrors separately from fatal errors.
    const jsonRes = box.run(["task", "recover json", "--json"], { STUB_RPC_SCENARIO: "recovered-tool-error" });
    assert.equal(jsonRes.status, 0, jsonRes.stderr);
    const parsedJson = JSON.parse(jsonRes.stdout);
    assert.deepEqual(parsedJson.errors, []);
    assert.deepEqual(parsedJson.toolErrors, ["powershell failed"]);
  } finally {
    box.cleanup();
  }
});

test("oversized json-mode prompt strips -read and ensures read/ +read across mixed and modifier --tools lists", () => {
  const box = sandbox();
  try {
    const bigPrompt = "x".repeat(4000);
    const res1 = box.run(["task", "--mode", "json", "--tools", "+codemode,-read", bigPrompt], {
      PI_SUBAGENT_MAX_ARG_BYTES: "500",
    });
    assert.equal(res1.status, 0, res1.stderr);
    assert.equal(toolsOf(box.stubArgv().at(-1)), "+read,+codemode");

    const res2 = box.run(["task", "--mode", "json", "--tools", "+read,-read", bigPrompt], {
      PI_SUBAGENT_MAX_ARG_BYTES: "500",
    });
    assert.equal(res2.status, 0, res2.stderr);
    assert.equal(toolsOf(box.stubArgv().at(-1)), "+read");

    const res3 = box.run(["task", "--mode", "json", "--tools", "bash,-read", bigPrompt], {
      PI_SUBAGENT_MAX_ARG_BYTES: "500",
    });
    assert.equal(res3.status, 0, res3.stderr);
    assert.equal(toolsOf(box.stubArgv().at(-1)), "read,bash");
  } finally {
    box.cleanup();
  }
});

test("two concurrent rejected aborts never poison exit code to 130", async () => {
  const box = sandbox();
  try {
    const child = box.spawnAsync(["task", "concurrent reject abort", "--json"], {
      STUB_RPC_SCENARIO: "reject-abort-concurrent",
    });
    const done = waitChild(child);

    const active = await waitForJob(box, (j) => j.status === "running" && j.controllable === true);
    assert.ok(active);

    const prevJobs = process.env.PI_SUBAGENT_JOBS;
    process.env.PI_SUBAGENT_JOBS = box.jobs;
    let ab1;
    let ab2;
    try {
      [ab1, ab2] = await Promise.all([
        sendControl(active.id, { action: "abort", clearQueue: false }),
        sendControl(active.id, { action: "abort", clearQueue: false }),
      ]);
    } finally {
      if (prevJobs === undefined) delete process.env.PI_SUBAGENT_JOBS;
      else process.env.PI_SUBAGENT_JOBS = prevJobs;
    }
    assert.equal(ab1.ok, false);
    assert.equal(ab2.ok, false);

    const finished = await done;
    assert.equal(finished.code, 0, finished.stderr);
    const out = JSON.parse(finished.stdout);
    assert.equal(out.aborted, false);
    assert.equal(out.exitCode, 0);
    const finalMeta = JSON.parse(box.run(["status", active.id, "--json"]).stdout);
    assert.equal(finalMeta.status, "finished");
  } finally {
    box.cleanup();
  }
});

test("mid-run stats query does not double-count or inflate resumed-session usage, and abort preserves currentTurnUsage", async () => {
  const box = sandbox();
  try {
    // 1. Mid-run stats (with a much larger session-wide total, e.g. resumed session = 50,000)
    // must neither double-count nor overwrite this run's actual turn_end usage (135).
    const child1 = box.spawnAsync(["task", "mid-run stats", "--json"], {
      STUB_RPC_SCENARIO: "wait-steer-single",
      STUB_SESSION_STATS_TOKENS: "50000",
    });
    const done1 = waitChild(child1);
    const active1 = await waitForJob(box, (j) => j.status === "running" && j.controllable === true);
    assert.ok(active1);

    const prevJobs = process.env.PI_SUBAGENT_JOBS;
    process.env.PI_SUBAGENT_JOBS = box.jobs;
    try {
      const statsRes = await sendControl(active1.id, { action: "stats" });
      assert.equal(statsRes.ok, true);
    } finally {
      if (prevJobs === undefined) delete process.env.PI_SUBAGENT_JOBS;
      else process.env.PI_SUBAGENT_JOBS = prevJobs;
    }

    const steerRes = box.run(["steer", active1.id, "finish now"]);
    assert.equal(steerRes.status, 0, steerRes.stderr);

    const finished1 = await done1;
    assert.equal(finished1.code, 0, finished1.stderr);
    const out1 = JSON.parse(finished1.stdout);
    assert.equal(out1.usage.totalTokens, 135, "mid-run/resumed stats must not double-count or overwrite turn_end usage");

    // 2. Aborting after message_update reported 50 tokens must preserve exact 50-token usage (not drop to 0 or inflate to 50000).
    const child2 = box.spawnAsync(["task", "abort mid-turn usage", "--json"], {
      STUB_RPC_SCENARIO: "wait-abort",
      STUB_SESSION_STATS_TOKENS: "50000",
    });
    const done2 = waitChild(child2);
    const active2 = await waitForJob(box, (j) => j.status === "running" && j.controllable === true && j.usage?.totalTokens === 50);
    assert.ok(active2);

    const abRes = box.run(["abort", active2.id]);
    assert.equal(abRes.status, 0, abRes.stderr);

    const finished2 = await done2;
    assert.equal(finished2.code, 130, finished2.stderr);
    const out2 = JSON.parse(finished2.stdout);
    assert.equal(out2.usage.totalTokens, 50, `expected preserved streaming usage 50, got ${out2.usage.totalTokens}`);
    const finalMeta2 = JSON.parse(box.run(["status", active2.id, "--json"]).stdout);
    assert.equal(finalMeta2.usage.totalTokens, 50, `expected persisted meta usage 50, got ${finalMeta2.usage.totalTokens}`);
  } finally {
    box.cleanup();
  }
});

test("--job targets the requested job for status, result, log, cancel, abort, and --stdin controls without falling back to the newest job", async () => {
  const box = sandbox();
  let childA = null;
  let childB = null;
  let doneA = null;
  let doneB = null;
  try {
    const first = box.run(["task", "--json", "--", "first task"], { STUB_REPLY: "FIRST_OUTPUT" });
    assert.equal(first.status, 0, first.stderr);
    const firstId = JSON.parse(first.stdout).jobId;
    const firstShortId = `task\u2026${firstId.slice(-6)}`;

    const second = box.run(["task", "--json", "--", "second task"], { STUB_REPLY: "SECOND_OUTPUT" });
    assert.equal(second.status, 0, second.stderr);
    const secondId = JSON.parse(second.stdout).jobId;
    assert.notEqual(firstId, secondId);

    // status --job=<short-id> targets the older job, not the newest one.
    const st = box.run(["status", `--job=${firstShortId}`, "--json"]);
    assert.equal(st.status, 0, st.stderr);
    assert.equal(JSON.parse(st.stdout).id, firstId);

    // result --job returns the older job's output, not SECOND_OUTPUT.
    const res = box.run(["result", "--job", firstId]);
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /FIRST_OUTPUT/);
    assert.doesNotMatch(res.stdout, /SECOND_OUTPUT/);

    // log --job reads the older job's log.
    const logRes = box.run(["log", "--job", firstId, "--tail", "50"]);
    assert.equal(logRes.status, 0, logRes.stderr);
    assert.match(logRes.stdout, /FIRST_OUTPUT/);
    assert.doesNotMatch(logRes.stdout, /SECOND_OUTPUT/);

    // Boolean flags with inline =value are rejected with exit 2.
    for (const badBool of [["task", "--quiet=true", "--", "hi"], ["task", "--write=false", "--", "hi"]]) {
      const r = box.run(badBool);
      assert.equal(r.status, 2, `expected exit 2 for ${badBool.join(" ")}`);
      assert.match(r.stderr, /unknown option/i);
    }

    // Space-separated empty/whitespace --job, empty positional, extra positionals, and conflicts all fail with exit 2.
    for (const badArgs of [
      ["status", "--job", ""],
      ["status", "--job", "   "],
      ["result", ""],
      ["log", firstId, secondId],
      ["status", secondId, "--job", firstId],
      ["result", secondId, "--job", firstId],
      ["log", secondId, "--job", firstId],
    ]) {
      const r = box.run(badArgs);
      assert.equal(r.status, 2, `expected exit 2 for ${badArgs.join(" ")}, got ${r.status}: ${r.stderr}`);
    }

    // Spawn two live running jobs to verify cancel, abort, and steer --stdin never hit the wrong job.
    childA = box.spawnAsync(["task", "--", "running job A"], { STUB_RPC_SCENARIO: "wait-abort" });
    doneA = waitChild(childA);
    const jobA = await waitForJob(box, (j) => j.status === "running" && j.controllable === true && j.prompt === "running job A");
    assert.ok(jobA);

    childB = box.spawnAsync(["task", "--", "running job B"], { STUB_RPC_SCENARIO: "wait-abort" });
    doneB = waitChild(childB);
    const jobB = await waitForJob(box, (j) => j.status === "running" && j.controllable === true && j.prompt === "running job B");
    assert.ok(jobB);

    // Empty --job, empty positional, extra positional, conflicting --job, and unknown --job must not cancel or abort either job.
    for (const badCancel of [
      ["cancel", "--job", ""],
      ["cancel", "--job", "   "],
      ["cancel", ""],
      ["cancel", jobA.id, jobB.id],
      ["cancel", jobB.id, "--job", jobA.id],
      ["abort", jobB.id, "--job", jobA.id],
    ]) {
      const r = box.run(badCancel);
      assert.equal(r.status, 2, `expected exit 2 for ${badCancel.join(" ")}, got ${r.status}: ${r.stderr}`);
    }

    const steerConflict = box.run(["steer", "--stdin", jobB.id, "--job", jobA.id], {}, "redirected\n");
    assert.equal(steerConflict.status, 2, steerConflict.stderr);
    assert.match(steerConflict.stderr, /conflicting job references/i);

    const badCancel = box.run(["cancel", "--job", "task-missing-000000"]);
    assert.equal(badCancel.status, 1);
    assert.match(badCancel.stderr, /nothing cancelled/i);

    // Cancel specifically the older running job via --job; newer jobB stays alive.
    const cancelA = box.run(["cancel", "--job", jobA.id]);
    assert.equal(cancelA.status, 0, cancelA.stderr);
    assert.match(cancelA.stdout, new RegExp(`Cancelled ${jobA.id}`));
    await doneA;
    childA = null;

    const metaA = JSON.parse(box.run(["status", "--job", jobA.id, "--json"]).stdout);
    const metaB = JSON.parse(box.run(["status", "--job", jobB.id, "--json"]).stdout);
    assert.equal(metaA.status, "cancelled");
    assert.equal(metaB.status, "running");

    const cancelB = box.run(["cancel", "--job", jobB.id]);
    assert.equal(cancelB.status, 0, cancelB.stderr);
    assert.match(cancelB.stdout, new RegExp(`Cancelled ${jobB.id}`));
    await doneB;
    childB = null;
    const metaBAfter = JSON.parse(box.run(["status", "--job", jobB.id, "--json"]).stdout);
    assert.equal(metaBAfter.status, "cancelled");
  } finally {
    for (const [child, done] of [
      [childA, doneA],
      [childB, doneB],
    ]) {
      if (child && child.exitCode === null) {
        try {
          child.kill("SIGKILL");
        } catch {}
        if (done) await done.catch(() => {});
      }
    }
    box.cleanup();
  }
});

test(
  "foreground task receiving SIGTERM records cancelled status and exits 143 (POSIX)",
  { skip: process.platform === "win32" },
  async () => {
    const box = sandbox();
    let child = null;
    let done = null;
    try {
      child = box.spawnAsync(["task", "--", "sigterm foreground job"], { STUB_RPC_SCENARIO: "wait-abort" });
      done = waitChild(child);
      const job = await waitForJob(
        box,
        (j) => j.status === "running" && j.controllable === true && j.prompt === "sigterm foreground job",
      );
      assert.ok(job);

      child.kill("SIGTERM");
      const outcome = await done;
      child = null;

      assert.equal(outcome.code, 143, outcome.stderr);
      const meta = JSON.parse(box.run(["status", "--job", job.id, "--json"]).stdout);
      assert.equal(meta.status, "cancelled");
      assert.equal(meta.phase, "stopped by user");
    } finally {
      if (child && child.exitCode === null) {
        try {
          child.kill("SIGKILL");
        } catch {}
        if (done) await done.catch(() => {});
      }
      box.cleanup();
    }
  },
);

test("provider errors in RPC and JSON streams fail non-zero instead of silently succeeding", () => {
  const box = sandbox();
  try {
    const rpcRes = box.run(["task", "--json", "--", "hi"], { STUB_RPC_SCENARIO: "provider-error" });
    assert.equal(rpcRes.status, 1);
    const rpcOut = JSON.parse(rpcRes.stdout);
    assert.equal(rpcOut.ok, false);
    assert.equal(rpcOut.exitCode, 1);
    assert.ok(rpcOut.errors.some((e) => e.includes("401")));

    const rpcMeta = JSON.parse(box.run(["status", "--job", rpcOut.jobId, "--json"]).stdout);
    assert.equal(rpcMeta.status, "failed");
    assert.equal(rpcMeta.phase, "provider error");

    const logSummary = box.run(["log", "--job", rpcOut.jobId, "--summary"]);
    assert.match(logSummary.stdout, /\[turn 1\] error:.*401/);

    const resultOut = box.run(["result", "--job", rpcOut.jobId]);
    assert.equal(resultOut.status, 1);
    assert.match(resultOut.stdout, /401/);

    const jsonRes = box.run(["task", "--mode", "json", "--json", "--", "hi"], { STUB_JSON_SCENARIO: "provider-error" });
    assert.equal(jsonRes.status, 1);
    const jsonOut = JSON.parse(jsonRes.stdout);
    assert.equal(jsonOut.ok, false);
    assert.equal(jsonOut.exitCode, 1);
    assert.ok(jsonOut.errors.some((e) => e.includes("401")));
  } finally {
    box.cleanup();
  }
});

test("transient provider error recovered by auto-retry still succeeds with exit 0", () => {
  const box = sandbox();
  try {
    const res = box.run(["task", "--json", "--", "hi"], { STUB_RPC_SCENARIO: "retry-then-ok" });
    assert.equal(res.status, 0, res.stderr);
    const out = JSON.parse(res.stdout);
    assert.equal(out.ok, true);
    assert.equal(out.text, "RECOVERED ANSWER");
    assert.deepEqual(out.errors, []);
  } finally {
    box.cleanup();
  }
});

test("setup probes Pi auto-resolved default model when settings.json has no defaultModel", () => {
  const box = sandbox();
  try {
    const res = box.run(["setup", "--json"], { STUB_AUTO_MODEL: "radius/deepseek-v4.1-flash" });
    assert.equal(res.status, 0, res.stderr);
    const report = JSON.parse(res.stdout);
    assert.equal(report.ready, true);
    assert.equal(report.modelRef, "radius/deepseek-v4.1-flash");
    assert.equal(report.auth.state, "ready");
    const authCall = box.stubArgv().find((argv) => argv[0] === "auth");
    assert.ok(authCall, "expected pi auth check invocation");
    assert.equal(authCall[authCall.indexOf("--model") + 1], "radius/deepseek-v4.1-flash");
  } finally {
    box.cleanup();
  }
});

test("task --stdin reads multi-line prompts with quotes and Unicode losslessly and rejects mixing with positional text", () => {
  const box = sandbox();
  try {
    const payload = 'Find "foo bar" and \'baz\' in $HOME\nline 2 with `backticks` and 中文 Unicode';
    const res = box.run(["task", "--stdin"], {}, payload);
    assert.equal(res.status, 0, res.stderr);
    assert.equal(box.stubPrompts().at(-1), payload);

    const conflict = box.run(["task", "--stdin", "--", "extra"], {}, "from stdin");
    assert.equal(conflict.status, 2);
    assert.match(conflict.stderr, /cannot combine --stdin/);
  } finally {
    box.cleanup();
  }
});
