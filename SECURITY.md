# Security Policy

## Trust boundaries and threat model

`pi-plugin-antigravity` invokes your local `pi` coding agent CLI via `pi-runner.mjs`. Keep these boundaries in mind:

- **Read-only by default**: `review`, `adversarial-review`, and plain `task` runs restrict `pi` to `--tools read,grep,find,ls`. On `review` commands, `--write`, `--shell`, and `--tools` are ignored with a warning.
- **File edits (`--write`)**: Grants `edit` and `write` tools in addition to read-only tools.
- **Command execution (`--shell`)**: Grants `bash` and `powershell`, which execute with your local OS user privileges. Only pass `--shell` when command execution (such as tests, builds, or git commands) is intended.
- **Project trust (`--approve` / `--no-project-trust`)**: Non-interactive runs pass `--approve` by default so trust prompts do not hang. Pass `--no-project-trust` in untrusted repositories to send `--no-approve` instead.
- **Untrusted repository content (prompt injection)**: Code reviews inline repository diffs and small untracked files (skipping symlinks and binary files). `buildReviewPrompt` wraps repository content in dynamically sized Markdown backtick fences to prevent fence breakout and instructs Pi to treat diffs and file contents strictly as untrusted data.
- **Strict argument parsing**: Unknown flags and missing option values exit with code `2` before spawning `pi`, preventing typos from altering tool permissions or injecting flags.
- **Process termination**: Timeouts and `cancel` terminate both the worker and the tracked Pi process tree (`SIGTERM` escalating to `SIGKILL` on POSIX; `taskkill /t /f` on Windows).
- **Job store isolation**: Job IDs are validated as single path segments (`^[A-Za-z0-9._-]+$`) to prevent directory traversal in `status`, `result`, `log`, `cancel`, and `prune`.
- **No credential storage**: The plugin never reads, stores, or transmits API keys; authentication is delegated to the `pi` CLI.

## Supported versions

Security fixes are applied to the latest release on the `main` branch.

## Reporting a vulnerability

Do **not** open a public GitHub issue for security vulnerabilities (such as command injection, path traversal, prompt-boundary bypasses, or privilege escalation around tool allowlists).

Report vulnerabilities privately via GitHub Security Advisories on this repository (or contact the maintainer directly) with:

1. A description of the vulnerability and its potential impact.
2. Minimal reproduction steps or a proof-of-concept command.
3. Your Node.js, OS, and plugin version.

We aim to acknowledge reports within 72 hours and coordinate a fix before public disclosure.
