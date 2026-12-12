---
name: pi-delegate
description: Delegate a bounded coding, debugging, or research task to the local Pi coding agent CLI and return its result verbatim.
---

# Delegate a task to Pi

Forward a coding, diagnosis, or research task to `pi-runner.mjs task` directly via `run_command` (use the `pi-rescue` subagent only when you specifically want subagent delegation for a `task` run; never use `pi-rescue` for reviews, setup, or job management).

## Steps

1. Resolve `$RUNNER`: check `PI_SUBAGENT_RUNNER`, then `~/.gemini/config/plugins/pi/scripts/pi-runner.mjs` (Windows: `$env:USERPROFILE\.gemini\config\plugins\pi\scripts\pi-runner.mjs`), `.agents/plugins/pi/scripts/pi-runner.mjs`, or fallback to `agy plugin list --json`.
2. Run a single command with any needed flags before `--` and the task text after `--` (quote multi-line or special-character prompts literally via POSIX single quotes / `<<'EOF'` or PowerShell single quotes / `@'...'@`; never pass a literal `[flags]` placeholder):

   ```bash
   node "$RUNNER" task -- '<task text>'
   # Example with permissions enabled:
   node "$RUNNER" task --write --shell -- '<task text>'
   ```

3. Return Pi's output verbatim.

## Flags

- Default (no permission flags): read-only (excludes `edit,write,bash,powershell`; keeps user extensions/MCP available).
- `--write`: include when the user wants Pi to edit or create files (keeps shell disabled).
- `--shell`: include when commands (tests, scripts, git) are expected to run without `edit,write` (note: shell commands still run with OS user privileges). Combine `--write --shell` when both file edits and commands are needed.
- `--lean`: pass only when the user asks for a strict built-in allowlist without extensions or MCP.
- `--resume-last` / `--session-id <id>`: continue the most recent Pi session in the current directory or a specific session ID.
- `--model <id>`, `--thinking <level>`, `--timeout <sec>`, `--stall-warn <sec>`, `--output <file>`, `--quiet`: pass only when explicitly requested; never invent defaults or custom `--tools` lists.
- `--background`: use only in standalone terminals; inside Antigravity, run in the foreground so `run_command` manages async execution reliably across Windows and POSIX.

Preserve the user's task description verbatim.
