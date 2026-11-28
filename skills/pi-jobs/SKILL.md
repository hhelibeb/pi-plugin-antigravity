---
name: pi-jobs
description: Inspect, collect results from, tail logs for, or cancel Pi runs recorded by pi-runner.mjs.
---

# Pi job management

Inspect or manage recorded Pi runs in the local job store.

## Commands

Resolve the `pi-runner.mjs` path (see the `pi` or `pi-cli-runtime` skill), then run the matching command:

| Intent | Command |
| --- | --- |
| List runs in the current directory (or all directories) | `node "$RUNNER" status [--all]` |
| Inspect a specific run | `node "$RUNNER" status <job-id>` |
| Fetch final output of a finished run | `node "$RUNNER" result [job-id]` |
| Stop a running background job | `node "$RUNNER" cancel [job-id]` |
| Inspect raw NDJSON event logs | `node "$RUNNER" log [job-id] --tail 40` |
| Remove old finished jobs and temp prompts | `node "$RUNNER" prune [--days 14]` |

Omitting `<job-id>` targets the newest matching run for the current directory. Return command output verbatim.
