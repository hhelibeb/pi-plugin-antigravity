# Contributing to `pi-plugin-antigravity`

Thanks for your interest in contributing! This project is intentionally lightweight and zero-dependency so it works out of the box across macOS, Linux, and Windows on supported Node.js LTS releases (22+).

## Design principles

1. **Zero external runtime dependencies**: Use only Node.js built-in modules (`node:fs`, `node:path`, `node:child_process`, `node:crypto`, `node:http`, `node:os`, `node:url`, `node:test`).
2. **Host-agnostic runner**: `scripts/pi-runner.mjs` and `scripts/lib/*` must not depend on Antigravity internals. They only drive the `pi` binary via `--mode rpc` (default) or `--mode json`.
3. **Fail closed on safety**:
   - `review` and `adversarial-review` are always pinned to the read-only tool allowlist (`read,grep,find,ls`).
   - Unknown flags or missing flag values must exit with code `2` before spawning `pi`.
   - Unresolved job references must fail with exit code `1` and never fall back to another job.
4. **Node 22+ LTS compatibility**: Target officially supported Node.js LTS releases (22, 24, 26) and avoid experimental or version-specific APIs that are unavailable in Node 22.

## Local development

```bash
# Run offline manifest, skill/agent frontmatter, and JS syntax checks
npm run check

# Run unit + end-to-end tests (uses a stubbed pi binary, no live credentials needed)
npm test

# Optional: run Antigravity's strict plugin validator if `agy` is installed
npm run validate
```

## Project structure

- `plugin.json`: Antigravity plugin manifest (keep `version` in sync with `package.json`).
- `skills/*/SKILL.md`: Natural-language skill triggers and slash-command docs.
- `agents/pi-rescue.md`: Forwarding subagent definition.
- `scripts/install-plugin.mjs`: Standalone Antigravity plugin installer/uninstaller exposed as the default `npx`/`npm` binary.
- `scripts/pi-runner.mjs`: Single CLI entry point for delegating work to `pi`.
- `scripts/lib/`: Focused modules (`proc.mjs`, `control.mjs`, `git.mjs`, `jobs.mjs`, `prompt.mjs`, `output.mjs`).
- `scripts/validate-plugin.mjs`: Zero-dependency CI/local validator.
- `test/`: Unit and end-to-end tests using `node:test` and `node:assert/strict`.
- `.github/workflows/release.yml`: Tag-triggered (`v*`) workflow that verifies version alignment, runs tests, packs the npm `.tgz` tarball + `SHA256SUMS.txt`, and publishes a GitHub Release.

## Submitting a pull request

1. Fork the repository and create a branch from `main`.
2. Add or update tests covering your change (both unit tests and CLI E2E tests where appropriate).
3. Ensure `npm run check` and `npm test` pass cleanly.
4. Update `README.md`, `README.zh-CN.md`, and `CHANGELOG.md` if user-facing behavior changes.
5. Open a pull request describing the motivation, changes, and verification steps.
