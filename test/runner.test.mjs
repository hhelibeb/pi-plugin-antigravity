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

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const RUNNER = path.resolve(TEST_DIR, "..", "scripts", "pi-runner.mjs");

const STUB = `import fs from "node:fs";

const argv = process.argv.slice(2);
if (process.env.STUB_ARGV_LOG) {
  fs.appendFileSync(process.env.STUB_ARGV_LOG, JSON.stringify(argv) + "\\n");
}
const has = (flag) => argv.includes(flag);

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
process.stdout.write(JSON.stringify({ type: "session", id: "stub-session" }) + "\\n");
process.stdout.write(
  JSON.stringify({ type: "tool_execution_start", toolName: "read", args: { path: "app.js" } }) + "\\n",
);
process.stdout.write(
  JSON.stringify({ type: "turn_end", message: { role: "assistant", content: [{ type: "text", text: "STUB ANSWER" }] } }) + "\\n",
);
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
  };
  for (const dir of [dirs.repo, dirs.jobs, dirs.prompts, dirs.agent]) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(dirs.stub, STUB);

  const git = (...args) => spawnSync("git", args, { cwd: dirs.repo, encoding: "utf8", windowsHide: true });
  git("init", "--initial-branch=main");
  git("config", "user.email", "test@example.com");
  git("config", "user.name", "Test");

  const run = (args, extraEnv = {}) => {
    const env = { ...process.env };
    delete env.PI_SUBAGENT_MODEL;
    Object.assign(env, {
      PI_BIN: dirs.stub,
      PI_SUBAGENT_JOBS: dirs.jobs,
      PI_SUBAGENT_PROMPTS: dirs.prompts,
      PI_CODING_AGENT_DIR: dirs.agent,
      STUB_ARGV_LOG: dirs.argvLog,
      ...extraEnv,
    });
    return spawnSync(process.execPath, [RUNNER, ...args], {
      cwd: dirs.repo,
      encoding: "utf8",
      env,
      windowsHide: true,
    });
  };

  /** Argv the stub received, newest last. */
  const stubArgv = () => {
    if (!fs.existsSync(dirs.argvLog)) return [];
    return fs
      .readFileSync(dirs.argvLog, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  };

  return { ...dirs, git, run, stubArgv, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
}

const promptOf = (argv) => argv[argv.indexOf("--") + 1] ?? "";
const toolsOf = (argv) => argv[argv.indexOf("--tools") + 1] ?? null;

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
    assert.match(result.stderr, /read-only/);
  } finally {
    box.cleanup();
  }
});

test("task keeps the delegation presets and supports --flag=value", () => {
  const box = sandbox();
  try {
    assert.equal(box.run(["task", "look around"]).status, 0);
    assert.equal(toolsOf(box.stubArgv().at(-1)), "read,grep,find,ls");

    assert.equal(box.run(["task", "edit it", "--write"]).status, 0);
    assert.equal(toolsOf(box.stubArgv().at(-1)), "read,grep,find,ls,edit,write");

    assert.equal(box.run(["task", "run it", "--shell", "--model=stub/fast"]).status, 0);
    const lastArgv = box.stubArgv().at(-1);
    assert.match(toolsOf(lastArgv), /bash,powershell$/);
    assert.equal(lastArgv[lastArgv.indexOf("--model") + 1], "stub/fast");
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

test("an oversized review prompt travels as a file instead of breaking argv", () => {
  const box = sandbox();
  try {
    fs.writeFileSync(path.join(box.repo, "app.js"), "export const value = 1;\n");
    box.git("add", ".");
    box.git("commit", "-m", "init");
    // A diff far bigger than the argv budget below; inline it and the spawn dies.
    fs.writeFileSync(path.join(box.repo, "app.js"), `export const value = 2;\n${"// padding line\n".repeat(600)}`);

    const result = box.run(["review"], { PI_SUBAGENT_MAX_ARG_BYTES: "2000" });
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
    const prompt = promptOf(box.stubArgv().at(-1));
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

test("oversized prompt automatically includes read when custom --tools omits it", () => {
  const box = sandbox();
  try {
    const res = box.run(["task", "x".repeat(3000), "--tools", "edit,write"], {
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
