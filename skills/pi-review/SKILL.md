---
name: pi-review
description: Run a read-only code review or adversarial design review with the local Pi coding agent for uncommitted changes or a branch diff. Invoke `pi-runner.mjs` directly via `run_command` (parallel calls supported); do not route through `pi-rescue`.
---

# Review changes with Pi

Request a read-only code or design review through `pi-runner.mjs`.

## Steps

1. Resolve `$RUNNER`: check `PI_SUBAGENT_RUNNER`, then `~/.gemini/config/plugins/pi/scripts/pi-runner.mjs` (Windows: `$env:USERPROFILE\.gemini\config\plugins\pi\scripts\pi-runner.mjs`), `.agents/plugins/pi/scripts/pi-runner.mjs`, `./plugins/pi/scripts/pi-runner.mjs`, or fallback to `agy plugin list --json`.
2. Choose the matching command (put flags before `--` and any optional focus text after `--`, quoted literally):
   - Uncommitted changes: `node "$RUNNER" review [-- "<focus>"]`
   - Branch diff against a ref: `node "$RUNNER" review --base <ref> [-- "<focus>"]`
   - Adversarial design review: `node "$RUNNER" adversarial-review [--base <ref>] [-- "<focus>"]`
3. Run `pi-runner.mjs` directly via `run_command` in the foreground inside Antigravity (so `run_command` handles long reviews asynchronously; multiple `run_command` calls can run in parallel for multi-perspective reviews). Do not route reviews through the `pi-rescue` subagent. Return Pi's review verbatim.

Reviews are always read-only; never pass `--write`, `--shell`, or `--tools`.
