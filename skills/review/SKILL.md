---
name: review
description: Run a Codex code review against local git state via mcp_codex_companion_review. Supports --wait, --background, --base <ref>, and --scope <auto|working-tree|branch>.
---

# Codex Review

Run a Codex code review against local git changes using `mcp_codex_companion_review`.

## Core constraints

- This command is review-only.
- Do not fix issues, apply patches, or suggest that you are about to make changes.
- Return the Codex review output verbatim without paraphrasing, summarizing, or adding commentary before or after it.
- Ask the user which findings, if any, to fix before editing any file.
- Native review does not support staged-only review, unstaged-only review, or custom focus instructions. Direct users who need custom focus text to `/codex:adversarial-review`.

## Execution mode

1. If the user passed `--wait`, run in the foreground (`background: false`) without asking.
2. If the user passed `--background`, run in the background (`background: true`) without asking.
3. If neither `--wait` nor `--background` is present, estimate the change size first with `run_command`:
   - For working-tree or `auto` review, run `git status --short --untracked-files=all`, `git diff --shortstat --cached`, and `git diff --shortstat`.
   - For `auto` review on a clean working tree (when those three commands are empty), also check `git diff --shortstat <base>...HEAD` (resolving `<base>` in order: `refs/remotes/origin/HEAD`, then `main`, `origin/main`, `master`, `origin/master`, `trunk`, `origin/trunk`) because `auto` falls back to a branch diff when the working tree is clean.
   - For `--base <ref>` or `--scope branch`, run `git diff --shortstat <base>...HEAD`.
   - Treat untracked files or directories as reviewable work even when `git diff --shortstat` is empty.
   - Only conclude there is nothing to review when the relevant scope is empty; when in doubt, run the review.
   - Recommend waiting only when the scoped change is clearly tiny (roughly 1 to 2 files total with no broader directory-sized change). Otherwise recommend running in the background.
4. Call `ask_question` once with two options, placing the recommended option first with `(Recommended)`:
   - `Wait for results`
   - `Run in background`

## Invocation

Call `mcp_codex_companion_review` with the resolved parameters (`background: false` for `--wait`, `background: true` for `--background`, optional `base`, optional `scope`) while preserving the user's flags and intent.

- In foreground mode, return the tool output verbatim.
- In background mode, return the background job output verbatim and remind the user to check `/codex:status` if the tool output does not already include it.
- If Codex is missing or unauthenticated, report the error and direct the user to `/codex:setup`.
