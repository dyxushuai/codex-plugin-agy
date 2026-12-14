#!/usr/bin/env node

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import { resolveCodexHomeScope } from "../../lib/broker-lifecycle.mjs";
import { getCodexAvailability } from "../../lib/codex.mjs";
import { isMainModule } from "../../lib/fs.mjs";
import { interpolateTemplate, loadPromptTemplate } from "../../lib/prompts.mjs";
import { resolveSandboxPolicy } from "../../lib/sandbox.mjs";
import { getConfig, resolveAbsoluteStateEnv } from "../../lib/state.mjs";
import { extractLastAgyTurn } from "../../lib/transcript.mjs";
import { resolveWorkspaceRoot } from "../../lib/workspace.mjs";

export const STOP_REVIEW_TIMEOUT_MS = 14 * 60 * 1000;
const HOOKS_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_ROOT_DIR = path.resolve(HOOKS_DIR, "..", "..");

const FALLBACK_STOP_GATE_PROMPT = [
  "<task>",
  "Run a stop-gate review of the previous Antigravity turn.",
  "Only review direct code edits made in the immediately previous turn.",
  "Return ALLOW immediately if no blocking issues remain in those edits.",
  "",
  "{{ASSISTANT_RESPONSE_BLOCK}}",
  "</task>",
  "",
  "Return your first line as either:",
  "- ALLOW: <short reason>",
  "- BLOCK: <short reason>"
].join("\n");

function readHookInput() {
  const raw = fs.readFileSync(0, "utf8").trim();
  if (!raw) {
    return {};
  }
  return JSON.parse(raw);
}

export function buildStopGatePrompt(rootDir, { userRequest = "", lastAssistantMessage = "" } = {}) {
  let template;
  try {
    template = loadPromptTemplate(rootDir, "stop-review-gate");
  } catch {
    template = FALLBACK_STOP_GATE_PROMPT;
  }

  const parts = [];
  if (userRequest) {
    parts.push(`Previous user request:\n${userRequest}`);
  }
  if (lastAssistantMessage) {
    parts.push(`Previous Antigravity response:\n${lastAssistantMessage}`);
  }
  const responseBlock = parts.join("\n\n");

  return interpolateTemplate(template, {
    ASSISTANT_RESPONSE_BLOCK: responseBlock
  });
}

export function parseStopReviewOutput(rawOutput) {
  const text = String(rawOutput ?? "").trim();
  if (!text) {
    return {
      ok: false,
      reason:
        "The stop-time Codex review task returned no final output. Run /codex:review --wait manually or disable the gate."
    };
  }

  const firstLine = text.split(/\r?\n/, 1)[0].trim();
  if (firstLine.startsWith("ALLOW:")) {
    return { ok: true, reason: null };
  }
  if (firstLine.startsWith("BLOCK:")) {
    const reason = firstLine.slice("BLOCK:".length).trim() || text;
    return {
      ok: false,
      reason: `Codex stop-time review found issues that still need fixes before stopping: ${reason}`
    };
  }

  return {
    ok: false,
    reason:
      "The stop-time Codex review task returned an unexpected answer. Run /codex:review --wait manually or disable the gate."
  };
}

function stateReadFailure(error) {
  const detail = error instanceof Error ? error.message : String(error);
  return {
    decision: "continue",
    reason: `Codex stop-time review gate could not read workspace state/config (${detail}). Inspect or repair state.json before stopping.`
  };
}

export function evaluateStopReviewGate(input = {}, options = {}) {
  const terminationReason = input.terminationReason ?? "";
  if (terminationReason && terminationReason !== "NO_TOOL_CALL") {
    return {};
  }

  if (input.continuationActive === true) {
    return {};
  }

  const cwd = input.cwd || input.workspacePaths?.[0] || process.cwd();
  const workspaceRoot = resolveWorkspaceRoot(cwd);
  const rootDir = options.rootDir ?? DEFAULT_ROOT_DIR;
  let config;
  try {
    config = (options.getConfigImpl ?? getConfig)(workspaceRoot);
  } catch (error) {
    return stateReadFailure(error);
  }

  if (!config.stopReviewGate) {
    return {};
  }

  const transcriptPath = input.transcriptPath ?? null;
  let lastTurn = { userRequest: "", lastAssistantMessage: "", toolNames: [], hadMutatingTool: true, evidenceComplete: false };
  if (transcriptPath && fs.existsSync(transcriptPath)) {
    try {
      lastTurn = extractLastAgyTurn(transcriptPath);
    } catch {
      lastTurn = { userRequest: "", lastAssistantMessage: "", toolNames: [], hadMutatingTool: true, evidenceComplete: false };
    }
    if (lastTurn.evidenceComplete && !lastTurn.hadMutatingTool) {
      return {};
    }
  }

  const availability = options.getAvailabilityImpl
    ? options.getAvailabilityImpl(workspaceRoot)
    : getCodexAvailability(workspaceRoot);

  if (!availability.available) {
    const detail = availability.detail ? ` (${availability.detail})` : "";
    return {
      decision: "continue",
      reason: `Codex stop-time review gate is enabled, but Codex CLI is unavailable${detail}. Run /codex:setup to install Codex or /codex:setup --disable-review-gate to disable the gate.`
    };
  }

  const { codexHome } = resolveCodexHomeScope(process.env, workspaceRoot);
  let sandboxPolicy;
  try {
    sandboxPolicy = options.resolveSandboxImpl
      ? options.resolveSandboxImpl({ configured: config.sandboxMode, env: process.env, write: false, codexHome })
      : resolveSandboxPolicy({ configured: config.sandboxMode, env: process.env, write: false, codexHome });
  } catch (error) {
    return {
      decision: "continue",
      reason: error instanceof Error ? error.message : String(error)
    };
  }

  const prompt = buildStopGatePrompt(rootDir, {
    userRequest: lastTurn.userRequest,
    lastAssistantMessage: lastTurn.lastAssistantMessage
  });
  const companionScript = path.join(rootDir, "scripts", "codex-companion.mjs");
  const hasExplicitHome = typeof process.env.CODEX_HOME === "string" && process.env.CODEX_HOME.length > 0;
  const childEnv = {
    ...process.env,
    ...resolveAbsoluteStateEnv(process.env),
    ...(input.conversationId ? { AGY_CODEX_SESSION_ID: input.conversationId } : {}),
    ...(hasExplicitHome || fs.existsSync(codexHome) ? { CODEX_HOME: codexHome } : {})
  };
  const spawnImpl = options.spawnSyncImpl ?? spawnSync;
  const result = spawnImpl(
    process.execPath,
    [companionScript, "task", "--json", "--ephemeral", "--job-kind", "stop-gate", "--sandbox", sandboxPolicy.sandbox],
    {
      cwd: workspaceRoot,
      env: childEnv,
      input: prompt,
      encoding: "utf8",
      timeout: STOP_REVIEW_TIMEOUT_MS
    }
  );

  if (result.error?.code === "ETIMEDOUT") {
    return {
      decision: "continue",
      reason:
        `The stop-time Codex review task timed out after ${Math.round(STOP_REVIEW_TIMEOUT_MS / 60000)} minutes. Run /codex:review --wait manually or disable the gate.`
    };
  }

  if (result.error || result.status !== 0) {
    let payloadDetail = "";
    if (result.stdout) {
      try {
        const parsed = JSON.parse(result.stdout);
        payloadDetail = String(parsed?.errorMessage || parsed?.error || parsed?.rawOutput || "").trim();
      } catch { /* ignore */ }
    }
    const detail = String(result.error?.message || payloadDetail || result.stderr || result.stdout || "").trim();
    return {
      decision: "continue",
      reason: detail
        ? `The stop-time Codex review task failed: ${detail}`
        : "The stop-time Codex review task failed. Run /codex:review --wait manually or disable the gate."
    };
  }

  let parsedOutput;
  try {
    const payload = JSON.parse(result.stdout);
    parsedOutput = parseStopReviewOutput(payload?.rawOutput);
  } catch {
    return {
      decision: "continue",
      reason:
        "The stop-time Codex review task returned invalid JSON. Run /codex:review --wait manually or disable the gate."
    };
  }

  if (parsedOutput.ok) {
    return {};
  }

  return {
    decision: "continue",
    reason: parsedOutput.reason
  };
}

if (isMainModule(process.argv[1], import.meta.url)) {
  try {
    const input = readHookInput();
    const output = evaluateStopReviewGate(input);
    process.stdout.write(`${JSON.stringify(output)}\n`);
  } catch (error) {
    process.stdout.write(`${JSON.stringify(stateReadFailure(error))}\n`);
  }
}
