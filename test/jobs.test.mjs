import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, test } from "node:test";

import {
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
  reconcile,
  resolveJobId,
  tailLog,
  updateMeta,
  writeArgv,
} from "../scripts/lib/jobs.mjs";
import { elapsedOf, formatDuration, formatUsage, oneLine, shortJobId, table } from "../scripts/lib/output.mjs";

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

test("resolveJobId accepts a full id, a unique prefix, or a unique suffix", () => {
  createJob({ id: "task-2026-01-01T00-00-00-aaaaaa", kind: "task", cwd: "/repo" });
  createJob({ id: "task-2026-01-02T00-00-00-bbbbbb", kind: "task", cwd: "/repo" });

  assert.equal(resolveJobId("task-2026-01-01T00-00-00-aaaaaa"), "task-2026-01-01T00-00-00-aaaaaa");
  assert.equal(resolveJobId("bbbbbb"), "task-2026-01-02T00-00-00-bbbbbb");
  assert.equal(resolveJobId("task-2026-01-02"), "task-2026-01-02T00-00-00-bbbbbb");
  assert.equal(resolveJobId("task-"), null, "ambiguous prefix must not resolve");
  assert.equal(resolveJobId("nope"), null);
  assert.equal(resolveJobId(""), null);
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
