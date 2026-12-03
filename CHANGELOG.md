# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Fixed

- **Read-only isolation for reviews**: `review` / `adversarial-review` now also pass `--no-extensions --no-mcp --no-skills --no-prompt-templates`, matching the documented guarantee for untrusted diffs.
- **Follow-up / steer shutdown race**: a follow-up or steer accepted right after `agent_settled` no longer shuts the run down; a message consumed by an extension (`disposition: "handled"`) still lets the run finish.
- **Job state races**: `reconcile` re-reads `meta.json` before marking a job failed, so a job that just finished keeps its exit code, session and usage.
- **Job id resolution**: dropped arbitrary substring matching and short fragments; `steer` / `follow-up` only treat the first word as a job id when it looks like one (or is a 6-hex suffix of a live job).
- **Windows**: `.cmd` shim paths with spaces are no longer caret-escaped; the installer shares the same command-line builder.
- **Abort**: a rejected or timed-out `abort` no longer forces exit code 130 / `cancelled` on a run that finishes normally.
- **Robustness**: unwritable `--output` (foreground and background) no longer breaks job state; background log stream has an error handler; `cancel` escalates to SIGKILL on POSIX.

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
