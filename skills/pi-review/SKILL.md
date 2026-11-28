---
name: pi-review
description: Run a read-only code review or adversarial design review with the local Pi coding agent for uncommitted changes or a branch diff.
---

# Review changes with Pi

Request a read-only code or design review through `pi-runner.mjs`.

## Steps

1. Resolve the `pi-runner.mjs` path (see the `pi` or `pi-cli-runtime` skill).
2. Choose the matching command:
   - Uncommitted changes: `node "$RUNNER" review [focus]`
   - Branch diff against a ref: `node "$RUNNER" review --base <ref> [focus]`
   - Adversarial design review: `node "$RUNNER" adversarial-review [--base <ref>] [focus]`
3. Run in the foreground inside Antigravity (so `run_command` handles long reviews asynchronously) and return Pi's review verbatim.

Reviews are always read-only; never pass `--write`, `--shell`, or `--tools`.
