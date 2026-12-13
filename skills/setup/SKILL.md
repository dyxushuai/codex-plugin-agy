---
name: setup
description: Check local Codex CLI readiness, configure sandbox mode, and toggle the stop-time review gate via mcp_codex_companion_setup. Supports --enable-review-gate, --disable-review-gate, and --sandbox.
---

# Codex Setup

Check whether the local Codex CLI is installed and authenticated, configure sandbox policy, and toggle the stop-time review gate using `mcp_codex_companion_setup`.

## Supported options

- `--enable-review-gate`: enable the stop-time Codex review gate.
- `--disable-review-gate`: disable the stop-time Codex review gate.
- `--sandbox <auto|read-only|workspace-write|danger-full-access>`: set the sandbox mode used for Codex runs.

## Flow

1. Call `mcp_codex_companion_setup` with any requested flags (`enableReviewGate`, `disableReviewGate`, `sandboxMode`).
2. If the result reports that Codex is unavailable and `npm` is available:
   - Call `ask_question` once with two options:
     - `Install Codex (Recommended)`
     - `Skip for now`
   - If the user chooses `Install Codex (Recommended)`, run `npm install -g @openai/codex` with `run_command`, then call `mcp_codex_companion_setup` again with the original flags.
   - If the user skips installation, present the original setup output.
3. If Codex is already installed or `npm` is unavailable, do not ask about installation.
4. Present the final setup output clearly. If Codex is installed but not authenticated, preserve the guidance to run `codex login`.
