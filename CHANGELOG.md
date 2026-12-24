# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.2.4] - 2026-12-24

### Added

- **Read `task` prompts from stdin (`--stdin`)**: Added `--stdin` to `pi-runner.mjs task` and updated the `pi-rescue` PowerShell instructions to pipe UTF-8 input, preserving quotes, newlines, `$`, backticks, and non-ASCII text losslessly on Windows PowerShell 5.1 and 7+ (`8cd140d`).
- **Auto-resolved model detection in `setup`**: When neither `PI_SUBAGENT_MODEL` nor Pi's `defaultModel` is explicitly set, `setup` now probes Pi offline to report the auto-resolved default model (`8cd140d`).

### Changed

- **Documented direct GitHub URL install for `agy` 1.6.2+**: Updated the English and Chinese READMEs with one-command `agy plugin install https://github.com/hhelibeb/pi-plugin-antigravity` installation and in-place upgrades (`8cd140d`).

### Fixed

- **Surface unrecovered provider/model errors**: Runs whose final assistant response ends in an error (and does not recover via auto-retry) now exit non-zero and are marked `failed` (`provider error`) instead of succeeding silently, with error details recorded in `result` and `log --summary` (`8cd140d`).
- **Safer custom-directory installs and idempotent uninstalls**: The installer now honors `ANTIGRAVITY_CONFIG_DIR` via direct copy instead of delegating to `agy`'s default directory, and treats `agy plugin uninstall` reporting "not installed" as a clean no-op (`8cd140d`).

## [0.2.3] - 2026-12-12

### Changed

- **Streamlined skills & clearer agent routing**: Consolidated the CLI runtime guide into `skills/pi/references/cli-runtime.md`, tightened skill instructions to reduce prompt overhead, clarified that `pi-rescue` is strictly for `task` delegation while `review` / `adversarial-review` run directly (including in parallel), and standardized `--` separator and literal quoting examples across POSIX and Windows PowerShell (`11167d4`, `a7fa23a`, `d8cfde3`).

### Fixed

- **Consistent `--job <id>` targeting & stricter CLI validation**: Supported `--job <id>` uniformly across `status`, `result`, `log`, `cancel`, `abort`, and `steer` / `follow-up` `--stdin`; rejected empty or whitespace-only flag values, conflicting or extra job arguments, and inline `=value` on boolean flags with exit code `2` so unset variables never fall back to the newest job (`d8cfde3`).
- **Accurate `cancelled` status on POSIX `cancel` and `SIGINT`/`SIGTERM`**: Claimed the terminal `cancelled` state before signalling the target process and recorded `SIGINT` / `SIGTERM` terminations as `cancelled` (exiting `130` / `143`) rather than `failed`, preventing cancel/exit races on Linux and macOS (`e698422`).
- **Preserved diagnostics under `--quiet`**: Kept the short job ID, stall warnings, and summary footer visible on stderr when `--quiet` suppresses per-tool progress lines (`11167d4`).

## [0.2.2] - 2026-12-04

### Fixed

- **Atomic background job state transitions**: Serialized job metadata updates and enforced immutable terminal states so concurrent launch, status refresh, cancellation, and completion never overwrite a finished job's outcome; `cancel` now reports when a job has already finished, and `prune` ages out records by completion time without deleting entries with unparsable timestamps (`17d3545`, `0dd1e6d`).
- **Stricter isolation & accurate usage accounting**: `review` and `adversarial-review` runs now pass `--no-approve` so a repository's own auto-approval settings cannot take effect; parallel tool calls are tracked concurrently in `status`, and token usage / cost estimates are preserved even when a run ends via `abort` or timeout (`ece0de5`, `0dd1e6d`).
- **Hardened Windows `.cmd` shim argument escaping**: Prevented shell metacharacters and bare carriage returns from breaking out of quoted arguments when launching `.cmd` shims (`ece0de5`).
- **Safer installer path resolution**: The installer now resolves non-existent subdirectories beneath symlinked or junctioned ancestors, compares paths case-insensitively on Windows, and backs up dangling symlinks at the target path instead of skipping them (`0842b28`).
- **Reliable piped control commands**: Piped stdin commands (`/abort`, `/steer`, `/follow-up`) are now flushed on EOF even without a trailing newline and accept tabs or repeated whitespace as separators (`0a5c43a`).
- **SHA-256 Git repos & untracked review size cap**: Staged changes in brand-new SHA-256 Git repositories are now detected accurately, and untracked files are checked against the remaining byte budget before inclusion (`eaafb8c`).
- **Job ID validation, short-ID disambiguation & cost formatting**: Rejected Windows reserved device names (`CON`, `NUL`, `COM1`, etc.) and trailing-dot job IDs, tightened `prefix…suffix` short-ID matching to avoid cross-prefix collisions, and formatted costs with at least two decimal places (e.g., `$1.50` instead of `$1.5`) (`0b6b129`).
- **Custom `--tools` handling for oversized prompts**: When falling back to JSON mode with an oversized prompt, an explicit `-read` exclusion in `--tools` is cleanly removed instead of appending a conflicting modifier (`926fe51`).

## [0.2.1] - 2026-12-03

### Fixed

- **Strict isolation for code reviews**: `review` and `adversarial-review` now explicitly disable Pi extensions, MCP servers, skills, and prompt templates in addition to enforcing the read-only tool allowlist, matching the documented isolation guarantee for untrusted diffs (`34f1ced`).
- **More reliable mid-run `steer`, `follow-up`, and `abort`**: Fixed shutdown races when sending `steer` or `follow-up` right as a turn finishes (including fast follow-up turns and extension-handled messages), and stopped rejected or timed-out `abort` requests from forcing exit code `130` / `cancelled` on runs that finish normally (`34f1ced`, `a0dac7d`).
- **Stricter job ID matching**: Dropped overly broad substring and short-fragment matching when resolving job IDs. `steer` and `follow-up` no longer swallow ordinary leading words (such as `review` or 6-letter hex words matching finished or stale jobs) as job references unless they uniquely identify a live job (`34f1ced`, `a0dac7d`).
- **Safer job status & cancellation**: `status` no longer overwrites a job that just finished cleanly as `failed` (preserving exit code, session ID, and usage); `cancel` now escalates to `SIGKILL` on Linux/macOS when a job or its child process group ignores `SIGTERM` (`34f1ced`, `a0dac7d`).
- **Windows `.cmd` shim compatibility**: Fixed launching `pi.cmd` and `agy.cmd` shims located in directories with spaces while keeping command-line metacharacter escaping intact (`34f1ced`, `a0dac7d`).
- **Resilient `--output` and background logging**: An unwritable `--output` path no longer leaves a job stuck or marked failed—the run still finishes cleanly while surfacing the write warning in `status`, `result`, and `--json` output; background log stream errors no longer crash the worker (`34f1ced`, `a0dac7d`).

## [0.2.0] - 2026-12-03

### Added
- **Interactive mid-run control (`steer`, `follow-up`, `abort`)**: Pi tasks now run in RPC mode by default so you can steer Pi mid-turn, queue follow-up instructions, or gracefully stop a run (or interrupt only a stuck shell command with `abort --bash`) without losing the session (`a800975`, `f1c11d4`).
- **Live progress, cost tracking, and stall alerts**: `status` now displays live run phase, active tool duration, token usage, estimated cost, and automatic stall warnings (`--stall-warn`); added `log --summary` for a clean human-readable timeline (`a800975`, `f1c11d4`).
- **Copy-pasteable short Job IDs**: Short IDs shown in `status` (such as `task…abc123`) now work directly in `status`, `result`, `log`, `steer`, `follow-up`, `abort`, and `cancel` (`40d8a26`).

### Changed
- **Keep Pi extensions and MCP tools working on `task` runs**: Delegated `task` runs now preserve your configured Pi extensions, MCP servers, and `codemode` tools while keeping `review` and `adversarial-review` strictly read-only and isolated; pass `--lean` on `task` to disable extensions and MCP (`40d8a26`).
- **Breaking: `--write` and `--shell` are now independent**: Passing `--shell` alone allows command execution without enabling file-editing tools (`edit`/`write`). Combine `--write --shell` when both file edits and commands/tests are needed (`40d8a26`).
- **Faster, cleaner `pi-rescue` forwarding subagent**: Switched the `pi-rescue` forwarding wrapper to Antigravity's lightweight `flash` model (does not affect Pi's own configured model), enabled `--quiet` by default, and allowed reading truncated output files directly so large reports return in one pass (`40d8a26`).

### Fixed
- **No false error warnings on successful runs**: Recoverable mid-run tool errors (such as a `grep`/`rg` search returning no matches) no longer print misleading failure messages when a task exits `0` (`40d8a26`).
- **Much smaller job logs**: High-frequency TUI status updates (such as tok/s ticks) are filtered out of `pi.log` by default; set `PI_SUBAGENT_LOG_UI=1` if needed for debugging (`40d8a26`).
- **Large prompts without CLI length limits**: Default RPC mode removes OS command-line size limits, and JSON-mode fallback handles custom `--tools` modifiers cleanly (`a800975`, `40d8a26`).

### Security
- Documented the loopback RPC control endpoint, OS file-permission boundaries, and strict `review` vs. scoped `task` tool boundaries in `SECURITY.md` (`f1c11d4`, `40d8a26`).

## [0.1.0] - 2026-11-28

### Added
- Initial open-source release of `pi-plugin-antigravity` with `pi`, `pi-setup`, `pi-review`, `pi-delegate`, `pi-jobs`, and `pi-cli-runtime` skills, `pi-rescue` subagent, and zero-dependency `pi-runner.mjs` CLI runtime.
- Standalone plugin installer/uninstaller (`scripts/install-plugin.mjs`) registered as the default `pi-plugin-antigravity` binary for one-command `npx github:hhelibeb/pi-plugin-antigravity` and `npm install -g` installation (global via `agy plugin install` with copy fallback, `--workspace`, `--dir`, `--copy`, `uninstall`, and `--json`).
- Strict least-privilege tool allowlists (`review`/`adversarial-review` locked to read-only; `task` defaults to read-only with opt-in `--write`, `--shell`, and `--tools`).
- Detached background job orchestration (`--background`, `status`, `result`, `cancel`, `log`, `prune`) with atomic `meta.json` writes, zombie/dead-PID reconciliation, and `--output <file>` support.
- Oversized prompt materialisation to temp files to stay within Windows and POSIX argv limits, plus UTF-8-safe git diff truncation, brand-new repo (unborn HEAD) support, and non-ASCII filename handling.
- Strict CLI flag parsing (`--flag value`, `--flag=value`, `-h`/`--help`, `-v`/`--version`, rejecting unknown long/short flags and missing values with exit code `2`).
- Windows `.cmd` shim JS-entry resolution (bypassing `cmd.exe`) with hardened caret-escaped fallback, and POSIX process-group isolation for clean timeout/cancel tree termination.
- Offline plugin manifest, skill/agent frontmatter, `package.json` `files`/`bin` consistency, and JS syntax validator (`npm run check`) plus cross-platform GitHub Actions CI across Linux, macOS, and Windows on Node.js 22, 24, and 26.
- Tag-triggered GitHub Release workflow (`.github/workflows/release.yml`) that validates tag/manifest version alignment, runs checks and tests, and publishes `npm pack` `.tgz` tarballs with `SHA256SUMS.txt` for direct tarball installs without Git.
- Open-source documentation and governance files (`README.md`, `README.zh-CN.md`, `CONTRIBUTING.md`, `SECURITY.md`, `CODE_OF_CONDUCT.md`, issue/PR templates, `.editorconfig`).

### Fixed
- Resolved Node 22 `node --test` discovery, macOS symlinked `cwd` matching (`/var` -> `/private/var`), and sub-millisecond `prune --days 0` timestamp race.
