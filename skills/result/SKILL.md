---
name: result
description: Show the stored final output for a finished Codex job in this repository via mcp_codex_companion_result.
---

# Codex Result

Fetch and display the stored final output for a finished Codex job using `mcp_codex_companion_result`.

## Flow

1. Call `mcp_codex_companion_result` with the optional `jobId` argument (defaults to the most recent finished job if omitted).
2. Present the full output verbatim without summarizing or condensing it. Preserve all details:
   - Job ID and status
   - Complete result payload: verdict, summary, findings, details, artifacts, and next steps
   - Exact file paths and line numbers as reported
   - Error messages or parse errors
   - Follow-up commands such as `/codex:status <id>` and `/codex:review`
