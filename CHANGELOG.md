# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added
- **Pi RPC mode by default (`--mode rpc`, with `--mode json` fallback)**: `pi-runner.mjs` now drives `pi --mode rpc` over stdin/stdout JSONL by default (avoiding OS argv length limits for large prompts and auto-cancelling blocking `extension_ui_request` dialogs in headless runs).
- **Mid-run steering and graceful abort**: Added per-job ephemeral `127.0.0.1` Bearer-authenticated RPC control endpoints (`scripts/lib/control.mjs`, cleaned up on exit) and `steer`, `follow-up`, and `abort [--bash] [--keep-queue]` CLI commands (plus foreground stdin `/steer`, `/follow-up`, `/abort`, `/abort-bash` support).
- **Live observability and stall watchdog**: Both foreground and background runs now register at start and flush throttled live snapshots (phase, active tool duration, turns, live token usage, estimated `$cost`, `contextUsage`, last event age) into `meta.json`; added activity-aware stall detection (`--stall-warn <sec>` / `PI_SUBAGENT_STALL_SEC`, respecting retry backoff) on `stderr` and `status`, plus human-readable `log --summary`.

### Security
- Documented the per-job loopback RPC control endpoint (`127.0.0.1`, 256-bit Bearer token in `control.json`) and Windows NTFS ACL vs. POSIX `0600` file-permission boundary in `SECURITY.md`.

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
