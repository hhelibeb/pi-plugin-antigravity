---
name: pi-delegate
description: Delegate a bounded coding, debugging, or research task to the local Pi coding agent CLI and return its result verbatim.
---

# Delegate a task to Pi

Forward a coding, diagnosis, or research task to `pi-runner.mjs task`.

## Steps

1. Resolve the `pi-runner.mjs` path (see the `pi` or `pi-cli-runtime` skill).
2. Run a single command:

   ```bash
   node "$RUNNER" task "<task text>" [flags]
   ```

3. Return Pi's output verbatim.

## Flags

- Default (no permission flags): read-only (excludes `edit,write,bash,powershell`; keeps user extensions/MCP available).
- `--write`: include when the user wants Pi to edit or create files (keeps shell disabled).
- `--shell`: include when commands (tests, scripts, git) are expected to run without `edit,write` (note: shell commands still run with OS user privileges). Combine `--write --shell` when both file edits and commands are needed.
- `--resume-last`: continue the most recent Pi session in the current directory.
- `--model <id>`: pass only when the user explicitly requests a specific model.
- `--background`: use only in standalone terminals; inside Antigravity, run in the foreground so `run_command` manages async execution reliably across Windows and POSIX.

Preserve the user's task description verbatim.
