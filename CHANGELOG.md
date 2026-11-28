# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Changed
- Aligned minimum Node.js engine requirement (`>=22.0.0`) and CI matrix (`22`, `24`, `26`) with currently supported Node.js LTS releases, and upgraded GitHub Actions (`actions/checkout@v7`, `actions/setup-node@v7`).

### Fixed
- Resolved Node 22 `node --test` discovery, macOS symlinked `cwd` matching (`/var` -> `/private/var`), and sub-millisecond `prune --days 0` timestamp race.

## [0.1.0] - 2026-11-28

### Added
- Initial open-source release of `pi-plugin-antigravity` with `pi`, `pi-setup`, `pi-review`, `pi-delegate`, `pi-jobs`, and `pi-cli-runtime` skills, `pi-rescue` subagent, and zero-dependency `pi-runner.mjs` CLI runtime.
- Strict least-privilege tool allowlists (`review`/`adversarial-review` locked to read-only; `task` defaults to read-only with opt-in `--write`, `--shell`, and `--tools`).
- Detached background job orchestration (`--background`, `status`, `result`, `cancel`, `log`, `prune`) with atomic `meta.json` writes, zombie/dead-PID reconciliation, and `--output <file>` support.
- Oversized prompt materialisation to temp files to stay within Windows and POSIX argv limits, plus UTF-8-safe git diff truncation, brand-new repo (unborn HEAD) support, and non-ASCII filename handling.
- Strict CLI flag parsing (`--flag value`, `--flag=value`, `-h`/`--help`, `-v`/`--version`, rejecting unknown long/short flags and missing values with exit code `2`).
- Windows `.cmd` shim JS-entry resolution (bypassing `cmd.exe`) with hardened caret-escaped fallback, and POSIX process-group isolation for clean timeout/cancel tree termination.
- Offline plugin manifest, skill/agent frontmatter, and JS syntax validator (`npm run check`) plus cross-platform GitHub Actions CI across Linux, macOS, and Windows on Node.js 18, 20, and 22.
- Open-source documentation and governance files (`README.md`, `README.zh-CN.md`, `CONTRIBUTING.md`, `SECURITY.md`, `CODE_OF_CONDUCT.md`, issue/PR templates, `.editorconfig`).
