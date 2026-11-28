// Keep oversized prompts out of argv.
//
// A delegated prompt is one command-line argument, and both platforms cap
// that hard: Windows limits the whole command line to 32767 characters and
// POSIX limits a single argument to 128 KiB. A review that inlines a diff will
// therefore fail to spawn at all once the change grows (Windows: ~30 KB of
// diff). Large prompts are written to a temp file and replaced by a short
// instruction, so pi reads the text with its own `read` tool instead.

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { MAX_ARG_BYTES } from "./proc.mjs";

/** Directory holding materialised prompts, pruned by `prunePromptFiles`. */
export function promptsRoot() {
  const override = (process.env.PI_SUBAGENT_PROMPTS || "").trim();
  return override || path.join(os.tmpdir(), "pi-antigravity-prompts");
}

/** UTF-8 size of a string. */
export function byteLength(text) {
  return Buffer.byteLength(String(text ?? ""), "utf8");
}

/**
 * Make a prompt spawnable.
 *
 * @param {string} prompt
 * @param {{ limit?: number, label?: string }} [o]
 * @returns {{ prompt: string, file: string | null, bytes: number, limit: number }}
 */
export function materializePrompt(prompt, o = {}) {
  const limit = o.limit && o.limit > 0 ? o.limit : MAX_ARG_BYTES;
  const label = (o.label || "prompt").replace(/[^A-Za-z0-9._-]+/g, "-");
  const bytes = byteLength(prompt);
  if (bytes <= limit) return { prompt, file: null, bytes, limit };

  const dir = promptsRoot();
  fs.mkdirSync(dir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const file = path.join(dir, `${label}-${stamp}-${crypto.randomBytes(3).toString("hex")}.md`);
  fs.writeFileSync(file, prompt);

  const pointer = [
    `The full instructions for this run are ${bytes} bytes, which is too large to pass on a`,
    "command line, so they were written to a file instead:",
    "",
    file,
    "",
    "Read that file with your file-read tool before anything else, then carry out exactly",
    "what it says. It is the authoritative request for this run.",
  ].join("\n");

  return { prompt: pointer, file, bytes, limit };
}

/**
 * Delete materialised prompts older than `days`.
 * @param {number} [days]
 * @returns {number} number of removed files
 */
export function prunePromptFiles(days = 14) {
  const dir = promptsRoot();
  if (!fs.existsSync(dir)) return 0;
  const cutoff = Date.now() - days * 24 * 60 * 60 * 1000;
  let removed = 0;
  for (const name of fs.readdirSync(dir)) {
    const file = path.join(dir, name);
    try {
      if (days > 0 && fs.statSync(file).mtimeMs > cutoff) continue;
      fs.rmSync(file, { force: true });
      removed += 1;
    } catch {
      /* another process may already have removed it */
    }
  }
  return removed;
}
