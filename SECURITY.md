# Security Policy

## Trust boundaries and threat model

`pi-plugin-antigravity` invokes your local `pi` coding agent CLI via `pi-runner.mjs`. Keep these boundaries in mind:

- **Strict read-only reviews**: `review` and `adversarial-review` always enforce the strict allowlist `--tools read,grep,find,ls` (disabling extensions, MCP tools, and `codemode` against untrusted diffs). `--write`, `--shell`, and `--tools` are ignored with a warning.
- **Scoped `task` boundaries**: Plain `task` runs exclude `edit,write,bash,powershell` via `--exclude-tools` while keeping user-configured extensions, MCP adapters, `tool_search`, and `codemode` available. Pass `--lean` to disable extensions/MCP and enforce a strict `--tools` allowlist.
- **File edits (`--write`)**: Enables `edit` and `write` while keeping `bash` and `powershell` excluded.
- **Command execution (`--shell`)**: Enables `bash` and `powershell` while keeping `edit` and `write` excluded (combine `--write --shell` for both). Note that shell commands run with your local OS user privileges and can still write files via shell redirection — only pass `--shell` when command execution (such as tests, builds, scripts, or git commands) is intended.
- **Project trust (`--approve` / `--no-project-trust`)**: Non-interactive runs pass `--approve` by default so trust prompts do not hang. Pass `--no-project-trust` in untrusted repositories to send `--no-approve` instead.
- **Untrusted repository content (prompt injection)**: Code reviews inline repository diffs and small untracked files (skipping symlinks and binary files). `buildReviewPrompt` wraps repository content in dynamically sized Markdown backtick fences to prevent fence breakout and instructs Pi to treat diffs and file contents strictly as untrusted data.
- **Strict argument parsing**: Unknown flags and missing option values exit with code `2` before spawning `pi`, preventing typos from altering tool permissions or injecting flags.
- **Process termination**: Timeouts and `cancel` terminate both the worker and the tracked Pi process tree (`SIGTERM` escalating to `SIGKILL` on POSIX; `taskkill /t /f` on Windows). `abort` sends an orderly RPC abort so Pi can clean up and preserve session history.
- **Per-job RPC control endpoint (`127.0.0.1` + `control.json`)**:
  - Each active RPC run binds an ephemeral HTTP control server strictly on `127.0.0.1` (never `0.0.0.0`) with a random 256-bit Bearer token compared in constant time (`crypto.timingSafeEqual`) and a 1 MiB request body cap.
  - Connection details (`port`, `token`, `pid`) are stored in `<jobsRoot>/<job-id>/control.json` (never in `meta.json`, so `status --json` does not expose tokens) and deleted on exit or dead-PID reconciliation.
  - **OS file-permission boundary**: On POSIX systems, `control.json` is written with mode `0600` (owner-only). On Windows, Node.js ignores POSIX file mode bits, so confidentiality of `control.json` relies on the user's profile NTFS ACL (`%USERPROFILE%\.pi\agent\...`); avoid placing `PI_SUBAGENT_JOBS` in a world-readable directory on shared Windows hosts.
  - Any local process running as the same OS user that can read `control.json` can send `steer`, `follow-up`, or `abort` instructions to that active job (within the job's existing `--tools` allowlist).
- **Job store isolation**: Job IDs are validated as single path segments (`^[A-Za-z0-9._-]+$`) to prevent directory traversal in `status`, `steer`, `follow-up`, `abort`, `result`, `log`, `cancel`, and `prune`.
- **No provider credential storage**: The plugin never reads, stores, or transmits model API keys or OAuth tokens; provider authentication is delegated to the `pi` CLI.

## Supported versions

Security fixes are applied to the latest release on the `main` branch.

## Reporting a vulnerability

Do **not** open a public GitHub issue for security vulnerabilities (such as command injection, path traversal, prompt-boundary bypasses, or privilege escalation around tool allowlists).

Report vulnerabilities privately via GitHub Security Advisories on this repository (or contact the maintainer directly) with:

1. A description of the vulnerability and its potential impact.
2. Minimal reproduction steps or a proof-of-concept command.
3. Your Node.js, OS, and plugin version.

We aim to acknowledge reports within 72 hours and coordinate a fix before public disclosure.
