import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, test } from "node:test";

import {
  assessStall,
  createJob,
  isSafeJobId,
  jobsRoot,
  listJobs,
  liveStats,
  newestJob,
  paths,
  pruneJobs,
  publicMeta,
  readArgv,
  readMeta,
  readOutput,
  readPrompt,
  reconcile,
  resolveJobId,
  tailLog,
  updateMeta,
  writeArgv,
  writePrompt,
} from "../scripts/lib/jobs.mjs";
import {
  elapsedOf,
  formatAge,
  formatCost,
  formatDuration,
  formatLogSummary,
  formatPhase,
  formatUsage,
  oneLine,
  shortJobId,
  table,
} from "../scripts/lib/output.mjs";

let root;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-plugin-jobs-"));
  process.env.PI_SUBAGENT_JOBS = root;
});

afterEach(() => {
  if (root) fs.rmSync(root, { recursive: true, force: true });
});

test("jobsRoot honours PI_SUBAGENT_JOBS", () => {
  assert.equal(jobsRoot(), root);
});

test("isSafeJobId rejects path traversal and invalid characters", () => {
  assert.equal(isSafeJobId("task-2026-01-01T00-00-00-aaaaaa"), true);
  assert.equal(isSafeJobId("../escape"), false);
  assert.equal(isSafeJobId(".."), false);
  assert.equal(isSafeJobId("a/b"), false);
  assert.equal(isSafeJobId("a\\b"), false);
  assert.equal(isSafeJobId(""), false);
  for (const reserved of ["CON", "con", "NUL", "AUX", "PRN", "COM1", "LPT9", "CON.txt", "foo."]) {
    assert.equal(isSafeJobId(reserved), false, `expected ${reserved} to be rejected`);
  }
  assert.equal(readMeta("../escape"), null);
  assert.equal(resolveJobId("../escape"), null);
  assert.throws(() => paths("../escape"), /invalid job id/);
});

test("createJob writes a record and listJobs returns it", () => {
  const meta = createJob({ id: "task-1", kind: "task", cwd: "/repo", prompt: "do it" });
  assert.equal(meta.status, "starting");
  assert.equal(readMeta("task-1").prompt, "do it");

  const jobs = listJobs({ cwd: "/repo" });
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].id, "task-1");

  assert.equal(listJobs({ cwd: "/elsewhere" }).length, 0);
  assert.equal(listJobs({ cwd: "/elsewhere", all: true }).length, 1);
});

test("updateMeta patches and bumps updatedAt", () => {
  createJob({ id: "task-2", kind: "task", cwd: "/repo" });
  const updated = updateMeta("task-2", { status: "running", sessionId: "s1" });
  assert.equal(updated.status, "running");
  assert.equal(updated.sessionId, "s1");
  assert.equal(updateMeta("missing", { status: "running" }), null);
});

test("listJobs reports jobs whose process died as failed", () => {
  createJob({ id: "task-3", kind: "task", cwd: "/repo", status: "running", pid: 999_999_999 });
  const [job] = listJobs({ cwd: "/repo" });
  assert.equal(job.status, "failed");
  assert.match(job.phase, /process exited/);
});

test("reconcile marks stale pid:null starting zombie jobs as failed", () => {
  const old = "2020-01-01T00:00:00.000Z";
  createJob({ id: "task-zombie", kind: "task", cwd: "/repo", status: "starting", pid: null });
  // Write old timestamps directly so writeMeta doesn't bump updatedAt to now.
  const target = paths("task-zombie").meta;
  const raw = JSON.parse(fs.readFileSync(target, "utf8"));
  raw.createdAt = old;
  raw.updatedAt = old;
  fs.writeFileSync(target, JSON.stringify(raw, null, 2));

  const [job] = listJobs({ cwd: "/repo" });
  assert.equal(job.status, "failed");
  assert.match(job.phase, /before process started/);
  assert.ok(job.finishedAt);

  // Fresh starting job with pid: null stays starting within grace window.
  const fresh = createJob({ id: "task-fresh", kind: "task", cwd: "/repo", status: "starting", pid: null });
  reconcile(fresh);
  assert.equal(fresh.status, "starting");
});

test("reconcile keeps a terminal record the worker wrote after the caller read a stale running snapshot", () => {
  createJob({ id: "task-toctou", kind: "task", cwd: "/repo", status: "running", pid: 999_999_999 });
  const stale = readMeta("task-toctou");
  assert.equal(stale.status, "running");

  // Worker finishes and exits between the caller's read and reconcile().
  updateMeta("task-toctou", {
    status: "finished",
    exitCode: 0,
    sessionId: "sess-ok",
    usage: { totalTokens: 42 },
    finishedAt: "2026-01-01T00:00:00.000Z",
  });

  const result = reconcile(stale);
  assert.equal(result.status, "finished");
  assert.equal(result.exitCode, 0);
  assert.equal(result.sessionId, "sess-ok");
  assert.deepEqual(result.usage, { totalTokens: 42 });

  const onDisk = readMeta("task-toctou");
  assert.equal(onDisk.status, "finished");
  assert.equal(onDisk.exitCode, 0);
  assert.equal(onDisk.sessionId, "sess-ok");
  assert.notEqual(onDisk.phase, "process exited without reporting completion");
});

test("reconcile does not overwrite a terminal record in the stale no-pid branch", () => {
  const old = "2020-01-01T00:00:00.000Z";
  createJob({ id: "task-toctou-nopid", kind: "task", cwd: "/repo", status: "starting", pid: null });
  const stale = { ...readMeta("task-toctou-nopid"), createdAt: old, updatedAt: old };
  updateMeta("task-toctou-nopid", { status: "finished", exitCode: 0, sessionId: "sess-np" });

  const result = reconcile(stale);
  assert.equal(result.status, "finished");
  assert.equal(readMeta("task-toctou-nopid").sessionId, "sess-np");
});

test("resolveJobId ignores arbitrary substrings and too-short fragments", () => {
  createJob({ id: "task-2026-05-05T00-00-00-abcdef", kind: "task", cwd: "/repo" });
  createJob({ id: "review-2026-06-06T00-00-00-123456", kind: "review", cwd: "/repo" });

  assert.equal(resolveJobId("2026-05"), null, "mid-id substring must not resolve");
  assert.equal(resolveJobId("00-00-00-abc"), null, "mid-id substring must not resolve");
  assert.equal(resolveJobId("a"), null, "one-letter fragment must not resolve");
  assert.equal(resolveJobId("abc"), null, "fragments shorter than 4 chars must not resolve");
  assert.equal(resolveJobId("review"), "review-2026-06-06T00-00-00-123456", "a unique prefix still resolves");
  assert.equal(resolveJobId("abcdef"), "task-2026-05-05T00-00-00-abcdef", "a unique suffix still resolves");
});

test("newestJob filters by directory and status", () => {
  createJob({ id: "a-old", kind: "task", cwd: "/repo" });
  updateMeta("a-old", { createdAt: "2020-01-01T00:00:00.000Z", status: "finished" });
  createJob({ id: "a-new", kind: "task", cwd: "/repo" });
  updateMeta("a-new", { createdAt: "2030-01-01T00:00:00.000Z", status: "finished" });
  createJob({ id: "a-run", kind: "task", cwd: "/repo" });
  updateMeta("a-run", { createdAt: "2031-01-01T00:00:00.000Z", status: "running", pid: process.pid });

  assert.equal(newestJob({ cwd: "/repo" }).id, "a-run");
  assert.equal(newestJob({ cwd: "/repo", status: ["finished"] }).id, "a-new");
});

test("writeArgv keeps the (large) argv out of meta.json", () => {
  createJob({ id: "task-argv", kind: "task", cwd: "/repo", prompt: "short" });
  writeArgv("task-argv", ["--mode", "json", "--", "x".repeat(50_000)]);

  assert.ok(fs.statSync(paths("task-argv").argv).size > 50_000);
  assert.ok(fs.statSync(paths("task-argv").meta).size < 1_000);
  assert.equal(readArgv("task-argv")[3].length, 50_000);
  assert.equal(readArgv("missing"), null);

  const meta = readMeta("task-argv");
  assert.equal(publicMeta(meta).args, undefined);
  assert.equal(publicMeta({ ...meta, args: ["1"] }).args, undefined);
  assert.equal(publicMeta(null), null);
});

test("tailLog and readOutput read job files", () => {
  createJob({ id: "task-4", kind: "task", cwd: "/repo" });
  fs.writeFileSync(paths("task-4").log, '{"type":"a"}\n{"type":"b"}\n');
  fs.writeFileSync(paths("task-4").output, "the answer");
  assert.equal(tailLog("task-4", 1), '{"type":"b"}');
  assert.equal(readOutput("task-4"), "the answer");
  assert.equal(tailLog("missing"), "");
  assert.equal(readOutput("missing"), "");
});

test("pruneJobs removes only old finished jobs", () => {
  createJob({ id: "old-done", kind: "task", cwd: "/repo" });
  updateMeta("old-done", { createdAt: "2020-01-01T00:00:00.000Z", status: "finished" });
  createJob({ id: "old-running", kind: "task", cwd: "/repo" });
  updateMeta("old-running", { createdAt: "2020-01-01T00:00:00.000Z", status: "running", pid: process.pid });
  createJob({ id: "fresh-done", kind: "task", cwd: "/repo" });
  updateMeta("fresh-done", { status: "finished" });

  assert.equal(pruneJobs(14), 1);
  assert.equal(readMeta("old-done"), null);
  assert.ok(readMeta("old-running"));
  assert.ok(readMeta("fresh-done"));
});

test("formatDuration, elapsedOf, and formatUsage handle normal and edge inputs", () => {
  assert.equal(formatDuration(5_000), "5s");
  assert.equal(formatDuration(187_000), "3m07s");
  assert.equal(formatDuration(7_920_000), "2h12m");
  assert.equal(formatDuration(Number.NaN), "0s");

  assert.equal(elapsedOf({}), "0s");
  assert.equal(formatUsage(null), null);
  assert.equal(
    formatUsage({ input: 10, output: 5, cacheRead: 2, reasoning: 1, totalTokens: 18 }),
    "18 tokens (10 in, 5 out, 2 cached, 1 reasoning)",
  );
});

test("oneLine flattens whitespace and clips safely for small max", () => {
  assert.equal(oneLine("a\n\n b\t c"), "a b c");
  assert.equal(oneLine("x".repeat(50), 10), "xxxxxxx...");
  assert.equal(oneLine("abcdef", 3), "abc");
  assert.equal(oneLine("abcdef", 0), "");
});

test("shortJobId keeps the kind and the random suffix", () => {
  assert.equal(shortJobId("task-2026-11-28T00-10-38-181Z-abc123"), "task\u2026abc123");
  assert.equal(shortJobId("adversarial-review-2026-11-28T00-10-38-181Z-abc123"), "adversarial-review\u2026abc123");
  assert.equal(shortJobId("plain"), "plain");
});

test("liveStats parses JSON events and ignores literal tool_execution_start strings in text", () => {
  createJob({ id: "task-live", kind: "task", cwd: "/repo" });
  fs.writeFileSync(
    paths("task-live").log,
    [
      '{"type":"session","id":"s1"}',
      '{"type": "tool_execution_start", "toolName": "grep", "args": {"pattern": "x"}}',
      '{"type":"tool_execution_end","toolName":"grep"}',
      JSON.stringify({
        type: "turn_end",
        message: { role: "assistant", content: [{ type: "text", text: 'diff mentions "type":"tool_execution_start"' }] },
      }),
      '{"type":"tool_execution_start","toolName":"read","args":{"path":"a.js"}}',
      '{"type":"tool_execution_start","toolName":"partial_unclosed',
    ].join("\n"),
  );
  assert.deepEqual(liveStats("task-live"), { toolCalls: 2, lastTool: "read" });
  assert.deepEqual(liveStats("missing"), { toolCalls: 0, lastTool: null });
});

test("resolveJobId accepts a full id, short display id, unique prefix, or unique suffix", () => {
  createJob({ id: "task-2026-01-01T00-00-00-aaaaaa", kind: "task", cwd: "/repo" });
  createJob({ id: "task-2026-01-02T00-00-00-bbbbbb", kind: "task", cwd: "/repo" });
  createJob({ id: "review-2026-01-02T00-00-00-bbbbbb", kind: "review", cwd: "/repo" });
  createJob({ id: "task-2026-01-03T00-00-00-cccccc", kind: "task", cwd: "/repo" });
  createJob({ id: "task-2026-01-04T00-00-00-cccccc", kind: "task", cwd: "/repo" });
  createJob({ id: "task...literal", kind: "task", cwd: "/repo" });

  assert.equal(resolveJobId("task-2026-01-01T00-00-00-aaaaaa"), "task-2026-01-01T00-00-00-aaaaaa");
  assert.equal(resolveJobId("task...literal"), "task...literal", "exact full id must win over ellipsis parsing");
  assert.equal(resolveJobId("aaaaaa"), "task-2026-01-01T00-00-00-aaaaaa");
  assert.equal(resolveJobId("task-2026-01-02"), "task-2026-01-02T00-00-00-bbbbbb");
  assert.equal(resolveJobId("task\u2026aaaaaa"), "task-2026-01-01T00-00-00-aaaaaa");
  assert.equal(resolveJobId("task...aaaaaa"), "task-2026-01-01T00-00-00-aaaaaa");
  assert.equal(resolveJobId("task\u2026bbbbbb"), "task-2026-01-02T00-00-00-bbbbbb");
  assert.equal(resolveJobId("review\u2026bbbbbb"), "review-2026-01-02T00-00-00-bbbbbb");
  assert.equal(resolveJobId("task\u2026cccccc"), null, "ambiguous ellipsis short id must not resolve");
  assert.equal(resolveJobId("bbbbbb"), null, "ambiguous suffix across kinds must not resolve");
  assert.equal(resolveJobId("task-"), null, "ambiguous prefix must not resolve");
  assert.equal(resolveJobId("..\u2026aaaaaa"), null, "unsafe prefix in short id must be rejected");
  assert.equal(resolveJobId("nope"), null);
  assert.equal(resolveJobId(""), null);
});

test("resolveJobId enforces delimiter boundaries and non-overlapping prefix/suffix in short ids", () => {
  createJob({ id: "task-2026-01-01T00-00-00-000Z-abc123", kind: "task", cwd: "/repo" });
  createJob({ id: "task2-2026-01-01T00-00-00-000Z-abc123", kind: "task2", cwd: "/repo" });
  createJob({ id: "abcd", kind: "task", cwd: "/repo" });

  assert.equal(
    resolveJobId("task\u2026abc123"),
    "task-2026-01-01T00-00-00-000Z-abc123",
    "delimiter-bounded short id must not collide with task2-...",
  );
  assert.equal(
    resolveJobId("abc\u2026bcd"),
    null,
    "overlapping prefix and suffix must not match a shorter job id",
  );
  assert.equal(
    resolveJobId("ab\u2026cd"),
    null,
    "ellipsis must elide at least one character",
  );
});

test("table pads columns and stays empty for no rows", () => {
  assert.equal(table(["a"], []), "");
  const rendered = table(["job", "status"], [["x", "running"], ["longer", "ok"]]);
  const lines = rendered.split("\n");
  assert.equal(lines.length, 4);
  assert.match(lines[0], /^job\s+status$/);
  assert.match(lines[1], /^-+\s+-+$/);
  assert.equal(lines[2], "x       running");
});

test("pruneJobs reconciles dead-pid running jobs before pruning", () => {
  createJob({ id: "old-dead", kind: "task", cwd: "/repo", status: "running", pid: 999_999_999 });
  const metaPath = paths("old-dead").meta;
  const raw = JSON.parse(fs.readFileSync(metaPath, "utf8"));
  raw.createdAt = "2020-01-01T00:00:00.000Z";
  fs.writeFileSync(metaPath, JSON.stringify(raw, null, 2));

  assert.equal(pruneJobs(14), 1);
  assert.equal(readMeta("old-dead"), null);
});

test("formatCost, formatUsage with cost, formatPhase, and formatAge", () => {
  assert.equal(formatCost(0), null);
  assert.equal(formatCost(0.00001), "<$0.0001");
  assert.equal(formatCost(0.0042), "$0.0042");
  assert.equal(formatCost(0.1), "$0.10");
  assert.equal(formatCost(1), "$1.00");
  assert.equal(formatCost(1.5), "$1.50");
  assert.equal(formatCost(0.125), "$0.125");

  assert.equal(
    formatUsage({ input: 100, output: 50, totalTokens: 150, cost: 0.0045 }),
    "150 tokens (100 in, 50 out, $0.0045)",
  );

  const now = Date.parse("2026-12-01T00:05:00.000Z");
  assert.equal(formatAge("2026-12-01T00:04:45.000Z", now), "15s ago");
  assert.equal(
    formatPhase(
      {
        status: "running",
        phase: "tool",
        activeTool: { summary: "bash(npm test)", startedAt: "2026-12-01T00:04:18.000Z" },
      },
      now,
    ),
    "tool: bash(npm test) (42s)",
  );
});

test("assessStall detects silence, respects retry backoff, and ignores terminal jobs", () => {
  const now = Date.parse("2026-12-01T00:10:00.000Z");

  const active = assessStall(
    {
      status: "running",
      phase: "tool",
      lastEventAt: "2026-12-01T00:09:30.000Z",
      activeTool: { summary: "bash(npm test)", startedAt: "2026-12-01T00:09:00.000Z" },
    },
    { nowMs: now, thresholdMs: 180_000 },
  );
  assert.equal(active.stalled, false);
  assert.equal(active.silentMs, 30_000);
  assert.equal(active.activeToolMs, 60_000);

  const stalled = assessStall(
    {
      status: "running",
      phase: "tool",
      lastEventAt: "2026-12-01T00:04:00.000Z",
      activeTool: { summary: "bash(sleep 999)", startedAt: "2026-12-01T00:04:00.000Z" },
    },
    { nowMs: now, thresholdMs: 180_000 },
  );
  assert.equal(stalled.stalled, true);
  assert.match(stalled.warning, /no events for 6m00s/);
  assert.match(stalled.warning, /bash\(sleep 999\)/);

  const retrying = assessStall(
    {
      status: "running",
      phase: "retrying",
      lastEventAt: "2026-12-01T00:08:00.000Z",
      retry: { attempt: 2, delayMs: 120_000 },
    },
    { nowMs: now, thresholdMs: 60_000 },
  );
  assert.equal(retrying.stalled, false, "retry backoff should extend effective threshold");

  const done = assessStall(
    { status: "finished", lastEventAt: "2026-12-01T00:00:00.000Z" },
    { nowMs: now, thresholdMs: 60_000 },
  );
  assert.equal(done.stalled, false);
});

test("formatLogSummary filters deltas and summarizes turns, tools, retries, and controls", () => {
  const raw = [
    JSON.stringify({ type: "session", id: "sess-99" }),
    JSON.stringify({ type: "turn_start" }),
    JSON.stringify({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "noisy" } }),
    JSON.stringify({ type: "tool_execution_start", toolName: "bash", args: { command: "npm test" } }),
    JSON.stringify({ type: "tool_execution_end", toolName: "bash", isError: false, durationMs: 6500 }),
    JSON.stringify({ type: "runner_control", action: "steer", message: "focus on auth.mjs" }),
    JSON.stringify({ type: "auto_retry_start", attempt: 1, maxAttempts: 3, errorMessage: "529 overloaded" }),
    JSON.stringify({
      type: "turn_end",
      message: { role: "assistant", usage: { input: 50, output: 10, totalTokens: 60, cost: { total: 0.001 } } },
    }),
    JSON.stringify({ type: "agent_settled", aborted: false }),
  ].join("\n");

  const summary = formatLogSummary(raw, 20);
  assert.doesNotMatch(summary, /noisy/);
  assert.match(summary, /\[session\] sess-99/);
  assert.match(summary, /bash\(npm test\)/);
  assert.match(summary, /bash done \(7s\)/);
  assert.match(summary, /\[control\] steer: focus on auth\.mjs/);
  assert.match(summary, /\[retry\] attempt 1\/3/);
  assert.match(summary, /60 tokens/);
  assert.match(summary, /\[settled\] completed/);
});

test("writePrompt/readPrompt and reconcile clean up stale control files", () => {
  createJob({ id: "task-rpc-1", kind: "task", cwd: "/repo", status: "running", pid: 999_999_999 });
  writePrompt("task-rpc-1", "full rpc prompt body");
  assert.equal(readPrompt("task-rpc-1"), "full rpc prompt body");

  fs.writeFileSync(paths("task-rpc-1").control, JSON.stringify({ port: 12345, token: "abc", pid: 999_999_999 }));
  const reconciled = reconcile(readMeta("task-rpc-1"));
  assert.equal(reconciled.status, "failed");
  assert.equal(reconciled.controllable, false);
  assert.equal(fs.existsSync(paths("task-rpc-1").control), false);
});

test("updateMeta enforces terminal-state monotonicity and conditional status transitions", () => {
  createJob({ id: "task-mono", kind: "task", cwd: "/repo", status: "starting" });
  updateMeta("task-mono", { status: "finished", exitCode: 0, phase: "completed", finishedAt: new Date().toISOString() });

  // Reverting terminal -> running or overwriting terminal -> cancelled must be rejected.
  const reverted = updateMeta("task-mono", { status: "running", phase: "launched", pid: 1234 });
  assert.equal(reverted.status, "finished");
  assert.equal(readMeta("task-mono").status, "finished");

  const overwritten = updateMeta("task-mono", { status: "cancelled", phase: "stopped by user" }, { onlyIfNonTerminal: true });
  assert.equal(overwritten.status, "finished");
  assert.equal(readMeta("task-mono").status, "finished");

  const conditional = updateMeta(
    "task-mono",
    { status: "running", pid: 4321 },
    { onlyIfStatus: ["starting"] },
  );
  assert.equal(conditional.status, "finished");
  assert.equal(readMeta("task-mono").pid, null);

  const controllable = updateMeta("task-mono", { controllable: true });
  assert.equal(controllable.controllable, undefined);
});

test("pruneJobs preserves corrupt-date jobs and judges age by finishedAt for long-running jobs", () => {
  // 1. Corrupt createdAt must not be deleted when days > 0.
  createJob({ id: "corrupt-date", kind: "task", cwd: "/repo", status: "finished" });
  const corruptPath = paths("corrupt-date").meta;
  const corruptRaw = JSON.parse(fs.readFileSync(corruptPath, "utf8"));
  corruptRaw.createdAt = "not-a-date";
  delete corruptRaw.finishedAt;
  fs.writeFileSync(corruptPath, JSON.stringify(corruptRaw, null, 2));

  // 2. Long-running job created 25 hours ago but finished 1 minute ago must survive pruneJobs(1).
  const now = Date.now();
  createJob({
    id: "long-fresh-finish",
    kind: "task",
    cwd: "/repo",
    status: "finished",
    createdAt: new Date(now - 25 * 60 * 60 * 1000).toISOString(),
    finishedAt: new Date(now - 60 * 1000).toISOString(),
  });

  // 3. Job finished 2 days ago should be pruned by pruneJobs(1).
  createJob({
    id: "old-finish",
    kind: "task",
    cwd: "/repo",
    status: "finished",
    createdAt: new Date(now - 3 * 24 * 60 * 60 * 1000).toISOString(),
    finishedAt: new Date(now - 2 * 24 * 60 * 60 * 1000).toISOString(),
  });

  assert.equal(pruneJobs(1), 1);
  assert.ok(readMeta("corrupt-date"), "corrupt timestamp job must not be deleted by age prune");
  assert.ok(readMeta("long-fresh-finish"), "recently finished long-running job must be kept");
  assert.equal(readMeta("old-finish"), null, "job finished over 1 day ago must be removed");
});

test("updateMeta immediately reclaims a meta.lock left behind by a dead process", () => {
  createJob({ id: "task-stale-lock", kind: "task", cwd: "/repo", status: "running", pid: process.pid });
  const lockPath = path.join(paths("task-stale-lock").dir, "meta.lock");
  fs.writeFileSync(lockPath, "999999999\n");

  const start = Date.now();
  const updated = updateMeta("task-stale-lock", { phase: "recovered" });
  const elapsed = Date.now() - start;

  assert.equal(updated.phase, "recovered");
  assert.equal(fs.existsSync(lockPath), false, "meta.lock must be removed after update");
  assert.ok(elapsed < 250, `dead-PID lock should be reclaimed immediately, took ${elapsed}ms`);
});
