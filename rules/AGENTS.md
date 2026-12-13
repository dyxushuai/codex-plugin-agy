# Codex companion rules

## MCP tools

The `codex` plugin exposes eight `mcp_codex_companion_*` tools:

- `mcp_codex_companion_review` runs a Codex code review on local git changes.
- `mcp_codex_companion_adversarial_review` challenges design choices, assumptions, and failure paths on local git changes.
- `mcp_codex_companion_rescue` delegates debugging, root-cause investigation, or coding tasks to Codex.
- `mcp_codex_companion_status` lists active and recent Codex jobs or inspects one job.
- `mcp_codex_companion_result` returns stored final output for a finished job.
- `mcp_codex_companion_cancel` stops an active background job.
- `mcp_codex_companion_setup` checks Codex CLI readiness, configures sandbox mode, and toggles the stop-time review gate.
- `mcp_codex_companion_transfer` exports the current Antigravity session into a resumable Codex thread.

## When to invoke Codex

Use `mcp_codex_companion_rescue` proactively when you are stuck on a bug, need a second-opinion root-cause pass, or should hand off a substantial coding task. Do not invoke it for small edits you can finish directly.

Use `mcp_codex_companion_review` for standard diff review and `mcp_codex_companion_adversarial_review` when you want tradeoffs, invariants, and failure modes challenged.

## Result handling invariants

- Never auto-apply fixes after `mcp_codex_companion_review` or `mcp_codex_companion_adversarial_review`. Present the findings and ask the user which issues, if any, to fix before editing any file.
- Present Codex outputs faithfully with exact file paths, line numbers, severity ordering, and evidence boundaries. Keep inferences, uncertainties, and open questions distinct from observed facts.
- Never fabricate a substitute answer when a Codex call fails, returns malformed output, or reports missing setup or authentication. Report the error details and direct the user to `/codex:setup`.
