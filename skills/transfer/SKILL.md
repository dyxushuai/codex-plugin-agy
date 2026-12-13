---
name: transfer
description: Transfer the current Antigravity session into a resumable Codex thread via mcp_codex_companion_transfer.
---

# Codex Transfer

Export the current Antigravity conversation context into a resumable Codex thread using `mcp_codex_companion_transfer`.

## Flow

1. Call `mcp_codex_companion_transfer` (passing optional `source` if the user specified `--source <path>`).
2. Present the output verbatim. Preserve the Codex session ID and the exact `codex resume <threadId>` command so the user can continue in Codex directly.
