---
name: pi-cli-runtime
description: Runtime specification for invoking the bundled pi-runner.mjs CLI that drives the local Pi coding agent. Reference this contract when routing task, review, setup, or job commands.
---

# Pi CLI runtime contract

`pi-runner.mjs` drives the local `pi` binary via `pi --mode json` with zero external dependencies:

```bash
node "<plugin-root>/scripts/pi-runner.mjs" <command> [options] [args...]
```

`<plugin-root>` is `~/.gemini/config/plugins/pi` (Windows: `%USERPROFILE%\.gemini\config\plugins\pi`) for global installs or `.agents/plugins/pi` for workspace installs. `PI_SUBAGENT_RUNNER` overrides the full path.

## Commands

| Command | Purpose | Key options |
| --- | --- | --- |
| `setup` | Verify `pi` binary, auth, default model, git repo, and job store | `--json` |
| `review [focus]` | Read-only code review of git changes | `--base <ref>`, `--focus <text>`, `--output <file>`, `--json` |
| `adversarial-review [focus]` | Read-only design review challenging assumptions and trade-offs | same as `review` |
| `task "<prompt>"` | Delegate a task to Pi | `--write`, `--shell`, `--resume-last`, `--session-id <id>`, `--model <id>`, `--output <file>`, `--json`, `--background` |
| `status [id]` | List runs in this directory or inspect one run | `--all`, `--json` |
| `result [id]` | Print the final output of a finished run | `--json` |
| `cancel [id]` | Terminate a running background job and its Pi process | — |
| `log [id]` | Tail the raw NDJSON event log of a background job | `--tail <n>` |
| `prune` | Remove finished jobs and temp prompt files older than N days | `--days <n>` |

Every command accepts `--cwd <dir>`. `setup`, `review`, `adversarial-review`, `task`, `status`, and `result` accept `--json`. Unknown options and missing option values exit with code `2`.

## Runtime guarantees

- **Tool allowlists**:
  - `review` and `adversarial-review` are locked to `read,grep,find,ls` (`--write`, `--shell`, and `--tools` are ignored with a warning).
  - `task` defaults to `read,grep,find,ls`. `--write` adds `edit,write`; `--shell` adds `edit,write,bash,powershell`; `--tools a,b,c` replaces the preset.
- **Model resolution**: `--model` is only passed to `pi` when explicitly specified via `--model` or `PI_SUBAGENT_MODEL`. Otherwise `pi` resolves its own configured default model and provider credentials.
- **Oversized prompt materialization**: Prompts exceeding the OS argv budget (24,000 bytes on Windows, 100,000 bytes on POSIX, configurable via `PI_SUBAGENT_MAX_ARG_BYTES`) are written to `${PI_SUBAGENT_PROMPTS:-<tmpdir>/pi-antigravity-prompts}` and passed as a file pointer for Pi's `read` tool. If custom `--tools` omits `read`, the runner adds `read` automatically with a warning.
- **Prompt boundary hardening**: Review prompts wrap diffs and untracked files in dynamically sized backtick fences to prevent Markdown fence breakout and mark repository contents as untrusted data.
- **Session continuity**: Both foreground and background runs record their Pi `sessionId` in `${PI_SUBAGENT_JOBS:-~/.pi/agent/antigravity-plugin/jobs}/<job-id>/meta.json`, enabling `--resume-last` in the same directory.
- **Foreground vs `--background`**:
  - Inside Antigravity, run commands in the foreground so `run_command` handles async execution and wakeup without detached-process termination on Windows.
  - In standalone terminals, `--background` detaches a worker process and returns a job ID immediately.
- **Process termination**: Timeouts and cancellations terminate both the worker and the Pi process tree (SIGTERM escalating to SIGKILL on POSIX; `taskkill /t /f` on Windows).
- **Verbatim output**: Final assistant text goes to `stdout`; progress and diagnostics go to `stderr`. Return Pi's output verbatim without summarizing or rewriting.

## Failure behavior

- `setup` exits non-zero when `pi` is missing, has no default model (`unconfigured`), or fails auth checks. Surface its `Next step` line and stop.
- `review` exits `0` with `No changes to review` on a clean working tree. An invalid `--base` ref exits `1`.
- Unmatched job references exit `1` without falling back to another job.
- Non-zero Pi exits are reported in the stderr footer (`pi exited N`) and in `status` as `exit: N`.
- Dead background processes are reconciled to `failed` on `status`; `result` prints the log tail, captured stderr, or a detached-process diagnostic hint if no log was written.
