---
name: codex-prompting
description: Compose compact XML-structured Codex and GPT-5.4 prompts for coding, review, diagnosis, and research tasks inside Antigravity.
---

# Codex Prompting

Use this skill when invoking `mcp_codex_companion_rescue` or shaping a GPT-5.4 prompt for coding, diagnosis, or research.

Prompt Codex like an operator, not a collaborator. Keep prompts compact and block-structured with XML tags. State the task, the output contract, the follow-through defaults, and the small set of extra constraints that matter.

## Core rules

- Prefer one clear task per Codex run. Split unrelated asks into separate runs.
- Tell Codex what done looks like. Do not assume it will infer the desired end state.
- Add explicit grounding and verification rules for any task where unsupported guesses would hurt quality.
- Prefer better prompt contracts over raising reasoning effort or adding long natural-language explanations.
- Use XML tags consistently so the prompt has stable internal structure.

## Default prompt recipe

- `<task>`: the concrete job and the relevant repository or failure context.
- `<structured_output_contract>` or `<compact_output_contract>`: exact shape, ordering, and brevity requirements.
- `<default_follow_through_policy>`: what Codex should do by default instead of asking routine questions.
- `<verification_loop>` or `<completeness_contract>`: required for debugging, implementation, or risky fixes.
- `<grounding_rules>` or `<citation_rules>`: required for review, research, or anything that could drift into unsupported claims.

## When to add blocks

- Coding or debugging: add `completeness_contract`, `verification_loop`, and `missing_context_gating`.
- Review or adversarial review: add `grounding_rules`, `structured_output_contract`, and `dig_deeper_nudge`.
- Research or recommendation tasks: add `research_mode` and `citation_rules`.
- Write-capable tasks: add `action_safety` so Codex stays narrow and avoids unrelated refactors.

## Choosing the right tool

- Use `mcp_codex_companion_review` or `mcp_codex_companion_adversarial_review` for reviewing local git changes. Those commands already carry the review contract.
- Use `mcp_codex_companion_rescue` for diagnosis, planning, research, or implementation where you control the prompt directly.
- When continuing an existing Codex thread (`resume: true`), send only the delta instruction unless the direction changed materially.

## Prompt assembly checklist

1. Define the exact task and scope in `<task>`.
2. Choose the smallest output contract that keeps the answer easy to use.
3. Decide whether Codex should keep going by default or stop for missing high-risk details.
4. Add verification, grounding, and safety tags only where the task needs them.
5. Remove redundant instructions before sending the prompt.

## References

- Reusable XML blocks: [references/prompt-blocks.md](references/prompt-blocks.md)
- End-to-end prompt templates: [references/codex-prompt-recipes.md](references/codex-prompt-recipes.md)
- Failure modes to avoid: [references/codex-prompt-antipatterns.md](references/codex-prompt-antipatterns.md)
