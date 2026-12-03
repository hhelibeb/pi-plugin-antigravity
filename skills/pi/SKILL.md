---
name: pi
description: Delegate coding, debugging, code review, or research tasks to the local Pi coding agent CLI from Antigravity. Activate when the user asks to use Pi, review with Pi, get a second opinion from Pi, or delegate work to Pi.
---

# Pi Coding Agent for Antigravity

Invoke the local `pi` CLI through the bundled `pi-runner.mjs` script.

## 1. Resolve the runner path

Resolve the script path once per session and reuse it:

- Override: `PI_SUBAGENT_RUNNER` environment variable, if set.
- Global install:
  - POSIX: `$HOME/.gemini/config/plugins/pi/scripts/pi-runner.mjs`
  - Windows PowerShell: `$env:USERPROFILE\.gemini\config\plugins\pi\scripts\pi-runner.mjs`
- Workspace install: `.agents/plugins/pi/scripts/pi-runner.mjs`
- Fallback: run `agy plugin list --json`, read the `path` of the `pi` plugin, and use `<path>/scripts/pi-runner.mjs`.

## 2. Select the command

| Request | Command |
| --- | --- |
| Check Pi installation, model, or auth | `node "$RUNNER" setup` |
| Review uncommitted changes | `node "$RUNNER" review [focus]` |
| Review changes against a branch or ref | `node "$RUNNER" review --base <ref> [focus]` |
| Adversarial design review | `node "$RUNNER" adversarial-review [focus]` |
| Delegate a read-only task | `node "$RUNNER" task "<prompt>"` |
| Delegate a task that edits files | `node "$RUNNER" task "<prompt>" --write` |
| Delegate a task that runs shell commands (without `edit,write`) | `node "$RUNNER" task "<prompt>" --shell` |
| Delegate a task that edits files and runs commands/tests | `node "$RUNNER" task "<prompt>" --write --shell` |
| Continue the previous Pi session in this directory | add `--resume-last` |
| Steer a running Pi job mid-turn | `node "$RUNNER" steer [job-id] "<instruction>"` |
| Queue a follow-up for a running Pi job | `node "$RUNNER" follow-up [job-id] "<instruction>"` |
| Gracefully abort a running Pi job (or stuck bash) | `node "$RUNNER" abort [job-id] [--bash]` |
| Inspect recorded runs, live phase, cost, or stall alerts | `node "$RUNNER" status [job-id] [--all]` |
| Read a readable timeline of a job's events | `node "$RUNNER" log [job-id] --summary` |
| Fetch the output of a recorded run | `node "$RUNNER" result [job-id]` |
| Force-stop a running job | `node "$RUNNER" cancel [job-id]` |

## 3. Execution model

- **Prefer foreground execution inside Antigravity**: Long-running Pi tasks (refactors, reviews, `--write`/`--shell` work) can take several minutes. Run `pi-runner.mjs` in the foreground and let Antigravity's `run_command` background the command asynchronously and notify you upon completion.
- **Mid-run steering & live status**: Runs default to Pi `--mode rpc` and register in the job store immediately at startup, so `status`, `log --summary`, `steer`, `follow-up`, and `abort [--bash]` work on both foreground and `--background` runs.
- **Avoid `--background` inside Windows tool shells**: Closing a Windows `run_command` shell can terminate detached child processes before they finish. Reserve `--background` for standalone terminals or environments that preserve detached process trees.
- **Session history**: Both foreground and background runs record their Pi session ID in the local job store, so `--resume-last` works across runs in the same directory.

## 4. Constraints

- **Return Pi's output verbatim**: Present Pi's review or answer directly without rewriting, summarizing away details, or re-doing its work.
- **One runner call per request**: Let `pi-runner.mjs` handle git scoping, prompt sizing, and output capture instead of pre-reading files for Pi.
- **Least-privilege tool access**:
  - `review` and `adversarial-review` are locked to the strict `read,grep,find,ls` allowlist (`--write`, `--shell`, and `--tools` are ignored with a warning).
  - `task` defaults to read-only built-in tools (while keeping configured extensions and MCP tools available). Pass `--write` for file edits, `--shell` for command execution (without `edit,write`), or `--write --shell` for both.
  - Do not pass custom `--tools` lists to widen access beyond these presets.
- **Strict flags**: Only use documented options. Unknown flags or missing values exit with code `2`.
- **Setup errors**: If `setup` reports Pi missing, unconfigured, or unauthenticated, surface its `Next step` message and stop instead of retrying.
