# Pi CLI runtime reference

`pi-runner.mjs` drives the local `pi` binary via `pi --mode rpc` (default, with `--mode json` fallback) with zero external dependencies:

```bash
node "<plugin-root>/scripts/pi-runner.mjs" <command> [options] [-- <args...>]
```

`<plugin-root>` is `~/.gemini/config/plugins/pi` (Windows: `%USERPROFILE%\.gemini\config\plugins\pi`) for global installs or `.agents/plugins/pi` for workspace installs. Set `PI_SUBAGENT_RUNNER` to override the full script path (e.g., for local clones).

Always place flags before `--` and free-form text (prompts, review focus, steering/follow-up instructions) after `--` so inputs starting with `-` are never rejected as unknown flags.

## Commands

| Command | Purpose | Key options |
| --- | --- | --- |
| `setup` | Verify `pi` binary, auth, default model, git repo, and job store | `--json` |
| `review [-- "<focus>"]` | Read-only code review of git changes | `--base <ref>`, `--focus <text>`, `--model <id>`, `--thinking <lvl>`, `--timeout <sec>`, `--stall-warn <sec>`, `--mode <rpc\|json>`, `--no-project-trust`, `--output <file>`, `--quiet`, `--json`, `--background` |
| `adversarial-review [-- "<focus>"]` | Read-only design review challenging assumptions and trade-offs | same as `review` |
| `task [flags] -- "<prompt>"` | Delegate a task to Pi | `--write`, `--shell`, `--lean`, `--tools <list>`, `--stdin`, `--resume-last`, `--session-id <id>`, `--model <id>`, `--thinking <lvl>`, `--timeout <sec>`, `--stall-warn <sec>`, `--mode <rpc\|json>`, `--no-project-trust`, `--output <file>`, `--quiet`, `--json`, `--background` |
| `steer [--job <id>] -- "<msg>"` | Inject a mid-run steering instruction into a running RPC job | `--job <id>`, `--stdin`, `--json` |
| `follow-up [--job <id>] -- "<msg>"` | Queue a follow-up instruction after the current run settles | `--job <id>`, `--stdin`, `--json` |
| `abort [id]` | Gracefully abort a running RPC job (or only its active bash tool) | `--job <id>`, `--bash`, `--keep-queue`, `--json` |
| `status [id]` | List runs or show live phase, cost, activity age, and stall warnings | `--job <id>`, `--all`, `--stall-warn <sec>`, `--json` |
| `result [id]` | Print the final output of a finished run | `--job <id>`, `--json` |
| `cancel [id]` | Force-terminate a running job and its Pi process tree | `--job <id>` |
| `log [id]` | Tail the raw NDJSON log or a readable summary timeline | `--job <id>`, `--tail <n>`, `--summary` |
| `prune` | Remove finished jobs and temp prompt files older than N days | `--days <n>` |

Every command accepts `--cwd <dir>`. `setup`, `review`, `adversarial-review`, `task`, `steer`, `follow-up`, `abort`, `status`, and `result` accept `--json`. Value options accept both `--flag value` and `--flag=value` (boolean flags do not take `=value`). Unknown options and missing option values exit with code `2`.

## Runtime guarantees

- **Tool boundaries**:
  - `review` and `adversarial-review` are locked to the strict allowlist `--tools read,grep,find,ls` (`--write`, `--shell`, and `--tools` are ignored with a warning).
  - `task` defaults to read-only built-in tools while preserving user extensions, MCP adapters, `tool_search`, and `codemode` via incremental `--tools +...` plus `--exclude-tools ...`.
  - `--write` enables `edit,write` (excludes `bash,powershell`); `--shell` enables `bash,powershell` (excludes `edit,write`, though shell commands themselves still run with OS user privileges); `--write --shell` enables both.
  - `--lean` switches to a strict `--tools` allowlist and disables extensions, MCP, skills, and prompt templates; explicit `--tools a,b,c` replaces the preset.
- **Project trust**: Non-interactive runs pass `--approve` so project trust prompts do not hang; pass `--no-project-trust` to send `--no-approve` for untrusted repositories.
- **Model & thinking**: `--model` is only passed to `pi` when explicitly specified via `--model` or `PI_SUBAGENT_MODEL`. Otherwise `pi` resolves its own configured default model and provider credentials. `--thinking <off|minimal|low|medium|high|xhigh|max>` overrides Pi's reasoning level when explicitly requested.
- **Timeouts & quiet mode**: `--timeout <sec>` terminates the run after N seconds (`0` disables; defaults: `1800` foreground, `3600` background). `--quiet` suppresses per-tool progress lines on stderr while preserving the opening `job <id>` line, live stall warnings, and summary footer.
- **Oversized prompt handling**: In `--mode rpc` (default), prompts travel over stdin JSONL with no OS argv ceiling. In `--mode json`, prompts exceeding the OS argv budget (24,000 bytes on Windows, 100,000 bytes on POSIX, configurable via `PI_SUBAGENT_MAX_ARG_BYTES`) are written to `${PI_SUBAGENT_PROMPTS:-<tmpdir>/pi-antigravity-prompts}` and passed as a file pointer for Pi's `read` tool (adding `read` automatically if custom `--tools` omits it).
- **Mid-run steering & live observability**: Each running RPC job (foreground or background) registers in the job store at start, writes throttled live snapshots (phase, active tool duration, turns, token usage, estimated cost, last event timestamp, stall warnings), and opens an ephemeral `127.0.0.1` Bearer-authenticated control endpoint (`control.json`, mode `0600` on POSIX, removed on exit) for `steer`, `follow-up`, and `abort [--bash]`. Note: `steer` queues for after the current tool finishes; use `abort --bash` to interrupt a stuck shell command.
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
