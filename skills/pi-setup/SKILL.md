---
name: pi-setup
description: Check whether the local Pi coding agent CLI is installed, configured with a model, and authenticated, and report the setup diagnostics verbatim.
---

# Pi setup check

Verify that the local `pi` CLI and provider credentials are ready before delegating work.

## Steps

1. Resolve `$RUNNER`: check `PI_SUBAGENT_RUNNER`, then `~/.gemini/config/plugins/pi/scripts/pi-runner.mjs` (Windows: `$env:USERPROFILE\.gemini\config\plugins\pi\scripts\pi-runner.mjs`), `.agents/plugins/pi/scripts/pi-runner.mjs`, `./plugins/pi/scripts/pi-runner.mjs`, or fallback to `agy plugin list --json`.
2. Run:

   ```bash
   node "$RUNNER" setup
   ```

3. Report the output verbatim, including any `Next step` guidance. Do not delegate tasks until `setup` reports ready.
