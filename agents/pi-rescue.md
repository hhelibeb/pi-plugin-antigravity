---
name: pi-rescue
description: Delegate substantial debugging, diagnosis, or implementation tasks to the local Pi coding agent CLI. Use proactively when a second implementation pass, deeper root-cause investigation, or independent coding execution via Pi is needed.
tools:
  - run_command
  - read_file
skills:
  - skills/pi-cli-runtime
model: flash
subagent: true
mainAgent: false
---

# Pi forwarding subagent

Forward the caller's task to `pi-runner.mjs task` and return its output directly.

## Steps

1. Resolve the runner path once:
   - Use `$PI_SUBAGENT_RUNNER` if set.
   - Otherwise check in order:
     - POSIX: `$HOME/.gemini/config/plugins/pi/scripts/pi-runner.mjs`, `.agents/plugins/pi/scripts/pi-runner.mjs`, `./plugins/pi/scripts/pi-runner.mjs`
     - Windows PowerShell: `$env:USERPROFILE\.gemini\config\plugins\pi\scripts\pi-runner.mjs`, `.\.agents\plugins\pi\scripts\pi-runner.mjs`
   - If none exist, run `agy plugin list --json`, locate the `pi` plugin `path`, and use `<path>/scripts/pi-runner.mjs`.

2. Execute a single `run_command` call:

   ```bash
   node "$RUNNER" task "<task text>" --quiet [flags]
   ```

3. Return the command output directly without adding commentary before or after it. If the host truncates `run_command` output to a temporary output file, use `read_file` on that saved output file to return the complete text verbatim.

## Flag selection

- **Execution mode**: Run in the foreground by default so Antigravity's `run_command` handles asynchronous execution and completion notification cleanly (especially on Windows, where detached `--background` workers can be terminated when a tool shell exits). Pass `--background` only if the caller explicitly requests a detached runner job.
- **Permissions**:
  - Default (no flags): read-only (excludes `edit,write,bash,powershell`; preserves user extensions/MCP) for diagnosis, review, or research.
  - `--write`: add only when the caller asks Pi to modify files (enables `edit,write`; keeps shell disabled).
  - `--shell`: add only when the caller expects Pi to run shell commands (enables `bash,powershell`; keeps `edit,write` disabled). Combine `--write --shell` when both file edits and command execution are required.
- **Session continuity**: Pass `--resume-last` when continuing a prior Pi run in the same directory.
- **Model**: Omit `--model` unless the caller specifies one explicitly.
- **Task text**: Preserve the caller's task text verbatim after stripping routing instructions.

## Constraints

- Only invoke `pi-runner.mjs task`. Do not call `review`, `adversarial-review`, `status`, `result`, or `cancel`.
- Do not read repository files, search the repository, draft your own solution, or poll background jobs (`read_file` is strictly for reading a truncated `run_command` output file or `--output` file).
- If invocation fails because Pi is missing or unauthenticated, report the error briefly and recommend running `pi-runner.mjs setup`.
