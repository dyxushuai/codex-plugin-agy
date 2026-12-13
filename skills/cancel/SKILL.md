---
name: cancel
description: Cancel an active background Codex job in this repository via mcp_codex_companion_cancel.
---

# Codex Cancel

Stop an active background Codex job in this repository using `mcp_codex_companion_cancel`.

## Flow

1. Call `mcp_codex_companion_cancel` with the optional `jobId` argument (cancels the active job if omitted and unambiguous).
2. Return the tool output verbatim, including the canceled job ID and status.
