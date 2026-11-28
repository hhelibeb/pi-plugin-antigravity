import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, test } from "node:test";

import { materializePrompt, promptsRoot, prunePromptFiles } from "../scripts/lib/prompt.mjs";

let root;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-plugin-prompts-"));
  process.env.PI_SUBAGENT_PROMPTS = root;
});

afterEach(() => {
  if (root) fs.rmSync(root, { recursive: true, force: true });
});

test("promptsRoot honours PI_SUBAGENT_PROMPTS", () => {
  assert.equal(promptsRoot(), root);
});

test("materializePrompt leaves a spawn-sized prompt untouched", () => {
  const out = materializePrompt("short prompt", { limit: 100 });
  assert.equal(out.prompt, "short prompt");
  assert.equal(out.file, null);
  assert.equal(fs.existsSync(root) && fs.readdirSync(root).length, 0);
});

test("materializePrompt hands an oversized prompt over as a file", () => {
  const big = `HEADER\n${"x".repeat(5_000)}`;
  const out = materializePrompt(big, { limit: 1_000, label: "review" });

  assert.ok(out.file, "an oversized prompt must be written out");
  assert.ok(Buffer.byteLength(out.prompt, "utf8") <= 1_000);
  assert.match(out.prompt, /too large to pass on a/);
  assert.ok(out.prompt.includes(out.file));
  assert.equal(fs.readFileSync(out.file, "utf8"), big);
  assert.match(path.basename(out.file), /^review-/);
});

test("materializePrompt measures bytes, not characters", () => {
  const multibyte = "字".repeat(400); // 1200 bytes, 400 characters
  const out = materializePrompt(multibyte, { limit: 900 });
  assert.ok(out.file);
});

test("prunePromptFiles removes only expired files", () => {
  const old = materializePrompt("old", { limit: 1, label: "review" }).file;
  const fresh = materializePrompt("fresh", { limit: 1, label: "review" }).file;
  const past = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
  fs.utimesSync(old, past, past);

  assert.equal(prunePromptFiles(14), 1);
  assert.equal(fs.existsSync(old), false);
  assert.equal(fs.existsSync(fresh), true);
  assert.equal(prunePromptFiles(0), 1);
});
