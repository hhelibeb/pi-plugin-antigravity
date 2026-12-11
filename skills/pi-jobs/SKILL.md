---
name: pi-jobs
description: Inspect live status/cost/stall alerts, steer or follow up on running Pi jobs, gracefully abort, collect results, view summary or raw logs, or cancel Pi runs recorded by pi-runner.mjs.
---

# Pi job management

Inspect, steer, or manage recorded Pi runs in the local job store.

## Commands

Resolve `$RUNNER`: check `PI_SUBAGENT_RUNNER`, then `~/.gemini/config/plugins/pi/scripts/pi-runner.mjs` (Windows: `$env:USERPROFILE\.gemini\config\plugins\pi\scripts\pi-runner.mjs`), `.agents/plugins/pi/scripts/pi-runner.mjs`, `./plugins/pi/scripts/pi-runner.mjs`, or fallback to `agy plugin list --json`. Then run the matching command:

| Intent | Command |
| --- | --- |
| List runs in the current directory (or all directories) | `node "$RUNNER" status [--all]` |
| Inspect live phase, elapsed time, cost, and stall status | `node "$RUNNER" status <job-id>` |
| Inject a mid-run steering instruction into a running RPC job | `node "$RUNNER" steer [--job <id>] -- "<instruction>"` |
| Queue a follow-up instruction after the current run settles | `node "$RUNNER" follow-up [--job <id>] -- "<instruction>"` |
| Gracefully abort a running RPC job (preserves session) | `node "$RUNNER" abort [job-id]` |
| Interrupt only a stuck bash command while keeping the turn alive | `node "$RUNNER" abort [job-id] --bash` |
| Fetch final output of a finished run | `node "$RUNNER" result [job-id]` |
| Force-kill a running job and its process tree | `node "$RUNNER" cancel [job-id]` |
| Read a compact timeline summary of a job's events | `node "$RUNNER" log [job-id] --summary --tail 40` |
| Inspect raw NDJSON event logs | `node "$RUNNER" log [job-id] --tail 40` |
| Remove old finished jobs and temp prompts | `node "$RUNNER" prune [--days 14]` |

Omitting `--job <id>` / `<job-id>` targets the newest matching run for the current directory. For multi-line `steer` or `follow-up` messages, pass `--stdin` and pipe the text on stdin. Return command output verbatim.
