<div align="center">
  <img src="assets/logo.svg" alt="Pi Coding Agent" width="84" height="84" />
  <h1>Pi Plugin for Antigravity</h1>
  <p>Delegate coding, code review, and root-cause investigation from <strong>Google Antigravity</strong> to your local <strong>Pi coding agent</strong> CLI with zero external dependencies and least-privilege tool boundaries.</p>
  <p>
    <a href="https://github.com/hhelibeb/pi-plugin-antigravity/actions/workflows/ci.yml"><img src="https://github.com/hhelibeb/pi-plugin-antigravity/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
    <a href="https://github.com/hhelibeb/pi-plugin-antigravity/releases/latest"><img src="https://img.shields.io/github/v/release/hhelibeb/pi-plugin-antigravity?color=2f6fed" alt="Latest Release" /></a>
    <img src="https://img.shields.io/badge/node-%3E%3D22.0.0-339933?logo=node.js&logoColor=white" alt="Node.js >= 22.0.0" />
    <img src="https://img.shields.io/badge/dependencies-0-blue" alt="Zero Dependencies" />
    <a href="LICENSE"><img src="https://img.shields.io/badge/License-MITNC--1.1-red.svg" alt="MITNC-1.1 License" /></a>
  </p>
  <p><strong>English</strong> | <a href="README.zh-CN.md">简体中文</a></p>
</div>

## Overview

`pi-plugin-antigravity` connects **Google Antigravity** (the `agy` CLI, Antigravity 2.0 app, or Antigravity IDE) to your local **Pi coding agent** (`pi` CLI). You can trigger read-only code reviews, adversarial design reviews, or scoped coding tasks from natural language or slash commands without leaving your active workspace.

The plugin bundles:

- **Skills** (`pi`, `pi-setup`, `pi-review`, `pi-delegate`, `pi-jobs`) loaded on demand through Antigravity progressive disclosure, with the full CLI contract bundled under `skills/pi/references/cli-runtime.md`.
- **A forwarding subagent** (`pi-rescue`) for delegating substantial debugging or implementation tasks via `invoke_subagent`.
- **A zero-dependency Node.js runner** (`scripts/pi-runner.mjs`) that drives `pi --mode rpc` (with `--mode json` fallback), streams live progress/cost/stall diagnostics, supports mid-run `steer` / `follow-up` / `abort`, enforces scoped tool boundaries, and records session history.

This is an independent community project inspired by [`openai/codex-plugin-cc`](https://github.com/openai/codex-plugin-cc) and [`vacuityv/codex-plugin-antigravity`](https://github.com/vacuityv/codex-plugin-antigravity). It is not affiliated with Google or the Pi maintainers.

## Architecture

No MCP server or private transport is required. `pi-runner.mjs` drives your local `pi` binary directly over `--mode rpc` (JSONL over stdin/stdout, with `--mode json` fallback) and can also be used standalone from any terminal or CI workflow.

```mermaid
flowchart LR
  A["Antigravity Agent"] -->|"skills (run_command) / pi-rescue (task)"| B["pi-runner.mjs"]
  A -.->|"steer / follow-up / abort"| B
  B -->|"JSONL RPC (stdin)"| C["pi --mode rpc"]
  C -->|"JSONL events (stdout)"| B
  B -->|"live progress & stall alerts (stderr)"| A
  B -->|"final text (stdout)"| A
```

## Requirements

- **Pi coding agent** `1.7.0` or newer (supports `--mode rpc` and `--mode json`)
- **Configured provider credentials**: run `pi` once and sign in with `/login`, or run `pi auth login <provider>`
- **Node.js** `22.0.0` or newer (active/maintenance LTS: 22, 24, 26)
- **Google Antigravity**: `agy` CLI, Antigravity 2.0 app, or Antigravity IDE
- **Git**: required for `review` and `adversarial-review`

## Installation

This package is distributed directly through **GitHub** (no npmjs account or GitHub Packages token required).

### Option 1: One-command install via `npx` (recommended)

```bash
# Latest default branch
npx github:hhelibeb/pi-plugin-antigravity

# Pin a specific release tag or SemVer range
npx github:hhelibeb/pi-plugin-antigravity#v0.2.4
npx "github:hhelibeb/pi-plugin-antigravity#semver:^0.2.4"
```

The installer automatically uses `agy plugin install` when the `agy` CLI is available, and falls back to copying a clean plugin bundle into `~/.gemini/config/plugins/pi`.

Useful flags:

```bash
# Install into the current workspace only (.agents/plugins/pi)
npx github:hhelibeb/pi-plugin-antigravity --workspace

# Skip `agy` CLI and copy directly to ~/.gemini/config/plugins/pi
npx github:hhelibeb/pi-plugin-antigravity --copy

# Uninstall (add --workspace to remove from the current workspace)
npx github:hhelibeb/pi-plugin-antigravity uninstall
```

You can also install globally with `npm` (or directly from a GitHub Release `.tgz` tarball without requiring Git):

```bash
# Install via GitHub shorthand (exposes both `pi-plugin-antigravity` and `pi-runner`)
npm install -g github:hhelibeb/pi-plugin-antigravity#v0.2.4
pi-plugin-antigravity

# Or install directly from a GitHub Release tarball (no Git required)
npm install -g https://github.com/hhelibeb/pi-plugin-antigravity/releases/download/v0.2.4/pi-plugin-antigravity-0.2.4.tgz
pi-plugin-antigravity
```

### Option 2: `agy` CLI (GitHub URL or local clone)

With `agy` `1.6.2` or newer, you can install and upgrade directly from GitHub (or run `/plugin install https://github.com/hhelibeb/pi-plugin-antigravity` inside Antigravity):

```bash
agy plugin install https://github.com/hhelibeb/pi-plugin-antigravity
agy plugin list
```

Re-running the same `agy plugin install` command replaces the existing installation in place. On older `agy` versions or from a local checkout:

```bash
git clone https://github.com/hhelibeb/pi-plugin-antigravity.git
agy plugin install ./pi-plugin-antigravity
agy plugin list
```

`agy plugin list` should show `pi` with 5 skills and 1 agent (`pi-rescue`). Remove it anytime with `agy plugin uninstall pi`.

### Option 3: Manual copy (global or single workspace)

```bash
# Global Antigravity plugins directory
cp -r pi-plugin-antigravity ~/.gemini/config/plugins/pi

# Or a single workspace
mkdir -p path/to/project/.agents/plugins
cp -r pi-plugin-antigravity path/to/project/.agents/plugins/pi
```

Restart Antigravity and run `/skills` to verify that `pi`, `pi-setup`, `pi-review`, `pi-delegate`, and `pi-jobs` are discovered.

## Quick start

In Antigravity, ask **"Is Pi set up?"** (or run `/pi-setup`). This runs:

```bash
node ~/.gemini/config/plugins/pi/scripts/pi-runner.mjs setup
```

On Windows PowerShell:

```powershell
node "$env:USERPROFILE\.gemini\config\plugins\pi\scripts\pi-runner.mjs" setup
```

`setup` reports the Pi CLI version, binary resolution method, default model and auth status, Git repository availability, and local job storage path.

## Usage

| Natural language prompt | Underlying command |
| --- | --- |
| "Is Pi set up?" | `pi-runner.mjs setup` |
| "Review my uncommitted changes with Pi" | `review` (read-only) |
| "Review this branch against main with Pi" | `review --base main` (read-only) |
| "Run an adversarial design review with Pi" | `adversarial-review -- "<focus>"` (read-only) |
| "Ask Pi to investigate this issue" | `task -- "<prompt>"` (read-only) |
| "Ask Pi to apply the fix" | `task --write -- "<prompt>"` |
| "Ask Pi to run a diagnostic script or test command" | `task --shell -- "<prompt>"` |
| "Ask Pi to fix the bug and run the tests" | `task --write --shell -- "<prompt>"` |
| "Continue the last Pi session" | `task --resume-last -- "<prompt>"` |
| "Steer a running Pi task mid-turn" | `steer [--job <id>] -- "<instruction>"` |
| "Queue a follow-up for a running Pi task" | `follow-up [--job <id>] -- "<instruction>"` |
| "Gracefully abort a running Pi task (or stuck bash)" | `abort [job-id] [--bash]` |
| "Check Pi run status / summary log / result / kill" | `status` / `log --summary` / `result` / `cancel` |

In the `agy` CLI, companion skills are also directly invocable as slash commands: `/pi-setup`, `/pi-review`, `/pi-delegate`, and `/pi-jobs`.

## Permission model

Because Pi does not include an OS-level sandbox, `review` and `adversarial-review` always enforce the strict `--tools read,grep,find,ls` allowlist (blocking extensions, MCP tools, and `codemode` against untrusted diffs). For `task` runs, the runner uses incremental `--tools` plus `--exclude-tools` so your configured extensions, MCP adapters, `tool_search`, and `codemode` remain available; passing `--lean` switches to a strict `--tools` allowlist and disables extensions/MCP:

| Command / preset | Tool boundaries |
| --- | --- |
| `review`, `adversarial-review` | Strict allowlist `read,grep,find,ls` (locked; `--write`, `--shell`, and `--tools` are ignored with a warning) |
| `task` (default) | Read-only built-ins: excludes `edit,write,bash,powershell` (extensions/MCP preserved) |
| `task --write` | File edits without shell: excludes `bash,powershell` |
| `task --shell` | Command execution without `edit,write` (note: shell commands still run with OS user privileges) |
| `task --write --shell` | Full built-in access (`read,grep,find,ls,edit,write,bash,powershell` + extensions/MCP) |
| `task --tools a,b,c` | Exact custom `--tools` allowlist, replacing the preset |

Key safeguards:

- `--shell` executes commands with your local OS user privileges. Only enable it when command execution (tests, builds, git operations) is intended.
- Non-interactive runs pass `--approve` so project trust prompts do not hang; pass `--no-project-trust` to send `--no-approve` for untrusted repositories.
- Unknown flags (long or short) and value flags missing a value exit with code `2` before spawning `pi`, preventing typos such as `--writ` from silently changing run behavior.
- Review prompts wrap diffs and untracked files in dynamically sized Markdown backtick fences and mark repository contents as untrusted data.

See [SECURITY.md](SECURITY.md) for the full threat model and vulnerability reporting policy.

## Execution and job management

- **Recommended inside Antigravity (foreground)**: Run `pi-runner.mjs` in the foreground and let Antigravity's `run_command` manage asynchronous execution and completion notifications. Progress lines stream to `stderr` per tool call so long runs remain visible.
- **Standalone terminals (`--background`)**: When invoking `pi-runner.mjs` from a standalone shell, `--background` detaches a worker process and returns a job ID immediately. Note that on Windows or inside managed tool shells (such as Antigravity `run_command`), closing the parent shell can terminate detached child processes via process-tree cleanup; use foreground mode there instead.
- **Session continuity (`--resume-last`)**: Both foreground and background runs record their Pi `sessionId` in `${PI_CODING_AGENT_DIR:-~/.pi/agent}/antigravity-plugin/jobs/<job-id>/meta.json`, allowing `--resume-last` to continue the newest completed session in the same directory.

Stored job layout:

```text
meta.json     status, mode, runMode, live phase/activeTool, turns, usage/cost, lastEventAt, pid, sessionId
argv.json     exact pi argv for background runs (kept separate from meta.json)
prompt.txt    full prompt for background RPC runs (kept separate from meta.json)
control.json  ephemeral 127.0.0.1 Bearer-authenticated RPC control endpoint (removed on exit)
pi.log        raw NDJSON event stream (foreground and background runs; noisy TUI status ticks filtered by default)
output.txt    final assistant output
```

Use `status [--all]`, `steer [--job <id>] -- "<msg>"`, `follow-up [--job <id>] -- "<msg>"`, `abort [job-id] [--bash]`, `result [job-id]`, `log [job-id] --summary`, `cancel [job-id]`, and `prune [--days 14]` to monitor, steer, and maintain runs. Short job IDs printed by `status` (e.g. `task…abc123`) can be pasted directly into any job command.

## Large prompts

In the default `--mode rpc`, prompts travel over stdin JSONL with no OS command-line length limit.

When running in `--mode json`, OS command-line limits (32,767 characters on Windows; 128 KiB per arg on POSIX) can cause `ENAMETOOLONG` errors when inlining large diffs. When a prompt exceeds the byte budget (`24,000` bytes on Windows, `100,000` bytes on POSIX, configurable via `PI_SUBAGENT_MAX_ARG_BYTES`):

1. The runner writes the full prompt to `${PI_SUBAGENT_PROMPTS:-<tmpdir>/pi-antigravity-prompts}/`.
2. It passes a short pointer instructing Pi to read the file with its `read` tool.
3. If a custom `--tools` list omits `read`, the runner automatically adds `read` with a warning.
4. `prune` cleans up expired prompt files alongside finished jobs.

## Configuration

| Environment variable | Description |
| --- | --- |
| `PI_BIN` | Explicit path to the `pi` binary when not on `PATH` |
| `PI_SUBAGENT_MODEL` | Explicit default model override for delegated runs |
| `PI_SUBAGENT_MODE` | Default Pi protocol mode: `rpc` (default) or `json` |
| `PI_SUBAGENT_STALL_SEC` | Silence threshold in seconds before stall warnings (default `300`; `0` disables) |
| `PI_SUBAGENT_JOBS` | Custom directory for stored run metadata and logs |
| `PI_SUBAGENT_LOG_UI` | Set to `1` to include high-frequency TUI status events (e.g. `setStatus`) in `pi.log` |
| `PI_SUBAGENT_PROMPTS` | Custom directory for materialized oversized prompt files |
| `PI_SUBAGENT_MAX_ARG_BYTES` | Byte budget threshold for prompt materialization |
| `PI_CODING_AGENT_DIR` | Pi configuration directory (default: `~/.pi/agent`) |
| `PI_SUBAGENT_RUNNER` | Explicit path to `pi-runner.mjs` (read by skills and `pi-rescue`) |

## Troubleshooting

- **`Pi CLI: not found`**: Verify `pi` is on `PATH`, or set `PI_BIN=/full/path/to/pi`.
- **`Auth: unconfigured`**: Pi has no default model configured. Run `pi` and choose one with `/model`, or set `PI_SUBAGENT_MODEL=<provider>/<model>`.
- **Exit code `2` (`unknown option` / `missing value`)**: Run `node scripts/pi-runner.mjs --help` to check valid flags. Value options accept both `--flag value` and `--flag=value` (boolean flags do not take `=value`).
- **Background job failed with no log on Windows**: The parent tool shell terminated the detached worker on exit. Re-run without `--background` so Antigravity manages the run asynchronously.
- **Inspecting a failed background job**: Run `node scripts/pi-runner.mjs log <job-id> --tail 40` or `node scripts/pi-runner.mjs result <job-id>` to view captured events or stderr.

## Project structure

```text
plugin.json                      Antigravity plugin manifest
assets/logo.svg                  Plugin icon
agents/
  pi-rescue.md                   Forwarding subagent for invoke_subagent
skills/
  pi/SKILL.md                    Main entry skill and command routing
  pi/references/cli-runtime.md   CLI runtime contract (loaded on demand)
  pi-setup/SKILL.md              /pi-setup
  pi-review/SKILL.md             /pi-review
  pi-delegate/SKILL.md           /pi-delegate
  pi-jobs/SKILL.md               /pi-jobs
scripts/
  install-plugin.mjs             Standalone `npx` / `npm` installer and uninstaller for Antigravity
  pi-runner.mjs                  CLI entry point
  validate-plugin.mjs            Offline manifest, skill/agent, and syntax validator
  lib/proc.mjs                   Binary resolution, argv building, JSON/RPC runner, stall watchdog
  lib/control.mjs                Per-job 127.0.0.1 Bearer-authenticated RPC control server and client
  lib/git.mjs                    Git diff scoping, untracked file reading, review prompt builder
  lib/jobs.mjs                   Atomic on-disk job store and reconciliation
  lib/prompt.mjs                 Oversized prompt materialization and cleanup
  lib/output.mjs                 Duration, usage, and table formatters
test/                            Unit and end-to-end CLI tests (node:test with a stub Pi binary)
```

## Development

```bash
npm run check                  # Offline manifest, skill/agent frontmatter, and JS syntax check
npm test                       # Run unit and CLI end-to-end tests (node --test)
agy plugin validate --strict . # Official Antigravity plugin validator
node scripts/pi-runner.mjs setup
```

See [CONTRIBUTING.md](CONTRIBUTING.md), [CHANGELOG.md](CHANGELOG.md), and [LICENSE](LICENSE).

## Limitations

- **Skills instead of `commands/`**: Antigravity plugins load skills, agents, rules, hooks, and MCP servers rather than a separate `commands/` directory, so every user entry point is packaged as a skill.
- **Model resolution**: The runner only passes `--model` when `--model` or `PI_SUBAGENT_MODEL` is set; otherwise Pi resolves its own default model and provider credentials from `settings.json`.
- **Windows binary shims**: Node cannot directly spawn `.cmd`/`.ps1` shims safely without shell parsing, so the runner resolves the underlying Node.js entry point (managed install or npm global shim) and falls back to hardened escaping if needed.
- **Review diff budgets**: Untracked files are embedded up to 20 files / 60 KB total (skipping symlinks and binaries). Diffs truncate on UTF-8 character boundaries at 200 KB; Pi can inspect any remaining files directly with its read-only tools.
