---
name: rescue
description: Delegate debugging, root-cause investigation, or coding tasks to Codex via mcp_codex_companion_rescue. Supports --background, --wait, --resume, --fresh, --model, --effort, --read-only, and --write.
---

# Codex Rescue

Delegate investigation, diagnosis, or implementation tasks to Codex through `mcp_codex_companion_rescue`.

## Flags and defaults

- `--background` / `--wait`: execution mode control. Default to foreground (`wait`) when neither flag is supplied. Strip these flags from the task prompt text.
- `--resume` / `--fresh`: thread continuation control. Strip these flags from the task prompt text.
- `--model <model|spark>`: map `spark` to `gpt-5.3-codex-spark`. Leave unset unless the user explicitly requested a model.
- `--effort <none|minimal|low|medium|high|xhigh>`: leave unset unless the user explicitly requested a reasoning effort.
- `--read-only` / `--write`: default to write-capable (`write: true`) unless the user passed `--read-only` or explicitly asked only for read-only diagnosis, review, or research without edits. Whenever read-only mode is requested (`--read-only` or read-only intent), pass BOTH `write: false` and `sandbox: "read-only"` so restricted hosts refuse rather than silently elevating to `danger-full-access`.

## Thread continuation check

1. If the user did not supply a task prompt, ask what Codex should investigate or fix and stop.
2. If the user passed `--resume`, pass `resume: true` without asking.
3. If the user passed `--fresh`, pass `fresh: true` without asking.
4. If neither `--resume` nor `--fresh` was supplied:
   - Call `mcp_codex_companion_status` first to inspect recent rescue jobs in this repository.
   - If a resumable rescue job or thread exists, call `ask_question` once with two options:
     - `Continue current Codex thread`
     - `Start a new Codex thread`
   - Put `Continue current Codex thread (Recommended)` first when the user's wording is a follow-up (such as "continue", "keep going", "resume", "apply the top fix", or "dig deeper"). Otherwise put `Start a new Codex thread (Recommended)` first.
   - If no resumable thread exists, start a fresh run without asking.

## Prompt shaping and invocation

- You may read the `codex-prompting` skill to structure the forwarded prompt with XML blocks before calling `mcp_codex_companion_rescue`. Do not inspect the repository, read code files, or solve the task yourself.
- Call `mcp_codex_companion_rescue` once with the structured prompt and resolved flags.
- Return the tool output verbatim without paraphrasing, summarizing, or adding commentary.
- If `mcp_codex_companion_rescue` fails or reports Codex is missing or unauthenticated, do not fabricate a substitute answer. Report the error details and direct the user to `/codex:setup`.
