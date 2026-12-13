# Codex for Antigravity

Native Antigravity plugin for running OpenAI Codex code reviews, adversarial challenge reviews, delegated rescue tasks, stop-time review gates, and session transfers.

## Prerequisites

- Node.js 20 or later
- The OpenAI Codex CLI (`@openai/codex`) installed and authenticated via `codex login`
- Antigravity CLI (`agy`)

## Installation

Install the plugin from GitHub or a local checkout:

```sh
agy plugin install https://github.com/dyxushuai/codex-plugin-agy
```

After installation, run `/codex:setup` inside Antigravity to verify your Codex CLI installation and authentication state. If `@openai/codex` is missing and `npm` is available, `/codex:setup` offers to run `npm install -g @openai/codex`.

## Slash commands

| Command | Arguments | Purpose |
| --- | --- | --- |
| `/codex:review` | `[--wait\|--background] [--base <ref>] [--scope <auto\|working-tree\|branch>]` | Run a read-only Codex code review on local git changes. |
| `/codex:adversarial-review` | `[--wait\|--background] [--base <ref>] [--scope <auto\|working-tree\|branch>] [focus]` | Challenge design choices, assumptions, and failure paths. |
| `/codex:rescue` | `[--background\|--wait] [--resume\|--fresh] [--model <model\|spark>] [--effort <level>] [--read-only\|--write] <prompt>` | Delegate debugging, diagnosis, or coding work to Codex. |
| `/codex:setup` | `[--enable-review-gate\|--disable-review-gate] [--sandbox <mode>]` | Check Codex CLI readiness and configure plugin settings. |
| `/codex:status` | `[job-id] [--wait] [--timeout-ms <ms>] [--all]` | Show active and recent Codex jobs for the repository. |
| `/codex:result` | `[job-id]` | Show the stored final output for a finished Codex job. |
| `/codex:cancel` | `[job-id]` | Cancel an active background Codex job. |
| `/codex:transfer` | `[--source <path>]` | Export the current Antigravity session into a Codex thread. |

When neither `--wait` nor `--background` is passed to `/codex:review` or `/codex:adversarial-review`, the skill inspects `git status` and `git diff --shortstat` to recommend foreground execution for small 1 to 2 file changes or background execution for larger diffs.

## MCP tools

The `companion` server defined in `mcp_config.json` exposes eight eager tools under the `codex` plugin namespace:

| Tool | Role |
| --- | --- |
| `mcp_codex_companion_review` | Runs native Codex review against local git state. |
| `mcp_codex_companion_adversarial_review` | Runs structured challenge review using `schemas/review-output.schema.json`. |
| `mcp_codex_companion_rescue` | Executes or resumes a delegated Codex task (`spark` maps to `gpt-5.3-codex-spark`). |
| `mcp_codex_companion_status` | Returns active and historical job snapshots for the workspace. |
| `mcp_codex_companion_result` | Reads the stored output payload of a completed job. |
| `mcp_codex_companion_cancel` | Terminates a running or queued background job. |
| `mcp_codex_companion_setup` | Inspects CLI/auth readiness and updates persisted plugin config. |
| `mcp_codex_companion_transfer` | Converts an Antigravity session transcript into a Codex thread. |

Plugin rules in `rules/AGENTS.md` enforce two invariants across every session. Review commands never auto-apply edits and must ask which findings to fix. When a Codex call fails or lacks authentication, the agent reports the error and points to `/codex:setup` instead of inventing a substitute answer.

## Stop-time review gate

`hooks.json` registers two lifecycle hooks:

- `codex-session` (`SessionStart`) records workspace session context and checks Codex CLI readiness and stop-gate status via `./scripts/hooks/session-start.mjs`.
- `codex-stop-review-gate` (`Stop`) invokes `./scripts/hooks/stop-review-gate.mjs` when an agent turn ends.

The stop gate is disabled by default. Enable or disable it with `/codex:setup --enable-review-gate` or `/codex:setup --disable-review-gate`. When active, the gate sends the assistant turn and `prompts/stop-review-gate.md` to Codex. Pure status, setup, or review-only turns return `ALLOW:` immediately. Turns that made direct edits return `ALLOW:` or `BLOCK:` on the first line.

## Sandbox and Proxmox LXC behavior

`/codex:setup --sandbox <auto|read-only|workspace-write|danger-full-access>` sets the Codex sandbox policy for delegated runs.

In Proxmox LXC containers, `/proc` uses `lxcfs` overmounts and a read-only `/proc/sys`, which causes `bwrap --unshare-pid --proc /proc` inside the Codex Linux sandbox to fail with `Operation not permitted`. Use `--sandbox auto` to fall back cleanly when `bwrap` cannot mount `/proc`, or set `--sandbox danger-full-access` explicitly when running inside an isolated LXC development container.

## Session transfer

Run `/codex:transfer` to convert the active Antigravity conversation into a Codex thread. The tool outputs the new Codex thread ID and the exact `codex resume <threadId>` command so you can continue in the terminal.

## Architecture

```mermaid
flowchart LR
  User["User / Slash commands"] --> Skills["skills/*/SKILL.md & rules/AGENTS.md"]
  Skills --> MCP["mcp_config.json (companion)"]
  Hooks["hooks.json (SessionStart, Stop)"] --> HookScripts["scripts/hooks/*.mjs"]
  MCP --> Server["scripts/mcp-server.mjs"]
  Server --> Codex["Local codex CLI / app-server"]
  HookScripts --> Codex
```

- `plugin.json`: plugin manifest (`codex`).
- `mcp_config.json`: stdio MCP server declaration for `companion`.
- `hooks.json`: flat `SessionStart` and `Stop` command hook registrations.
- `rules/AGENTS.md`: proactive routing and result-handling rules.
- `prompts/`: templates for adversarial review and the stop-time review gate.
- `schemas/review-output.schema.json`: JSON Schema for structured adversarial review responses.
- `skills/`: user-invocable slash-command skills plus `codex-prompting` XML prompt references.

## License and attribution

Licensed under the Apache License, Version 2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE). This plugin adapts the architecture, prompt contracts, and structured review schema of OpenAI's `codex-plugin-cc` for Antigravity's native MCP, hook, rule, and skill surfaces.
