---
name: status
description: Show active and recent Codex jobs for this repository, including stop-time review gate status, via mcp_codex_companion_status.
---

# Codex Status

Inspect active and recent Codex jobs for this repository using `mcp_codex_companion_status`.

## Supported options

- `[jobId]`: inspect one specific job in full detail.
- `--wait`: wait for an active job to progress or finish before returning.
- `--timeout-ms <ms>`: override the wait timeout in milliseconds.
- `--all`: include jobs across all sessions in this repository.

## Output rules

1. Call `mcp_codex_companion_status` with the provided `jobId` and flags.
2. If no `jobId` was passed:
   - Render the output as a single compact Markdown table for the current and recent jobs.
   - Preserve actionable fields: job ID, kind, status, phase, elapsed or duration, summary, and follow-up commands.
   - Omit progress blocks and extra prose outside the table.
3. If a `jobId` was passed:
   - Present the full command output verbatim without summarizing or condensing it.
