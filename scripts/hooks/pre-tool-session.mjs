#!/usr/bin/env node

import fs from "node:fs";
import process from "node:process";

import { isMainModule } from "../../lib/fs.mjs";
import { recordSessionContext, resolveSessionContext } from "../../lib/session-context.mjs";
import { resolveWorkspaceRoot } from "../../lib/workspace.mjs";

function requiresBoundSession(toolName, args = {}, transcriptPath = null) {
  if (toolName === "mcp_codex_companion_result" || toolName === "mcp_codex_companion_cancel") return true;
  if (toolName === "mcp_codex_companion_status") return !args.all;
  if (toolName === "mcp_codex_companion_rescue") return Boolean(args.resume || args.background);
  if (toolName === "mcp_codex_companion_review" || toolName === "mcp_codex_companion_adversarial_review") {
    return Boolean(args.background);
  }
  if (toolName === "mcp_codex_companion_transfer") {
    return !args.source && !args.transcriptPath && !transcriptPath;
  }
  return false;
}

export function evaluatePreToolSession(input = {}) {
  const { conversationId, transcriptPath, workspacePaths, toolCall } = input;
  const args = toolCall?.args ?? {};
  const hostSessionId = typeof conversationId === "string" ? conversationId.trim() : "";
  if (!hostSessionId && requiresBoundSession(toolCall?.name, args, transcriptPath)) {
    return {
      decision: "deny",
      reason: "Missing Antigravity conversationId for session-scoped Codex tool."
    };
  }
  const overwrite = {};
  if (hostSessionId) {
    const cwd = input.cwd || workspacePaths?.[0] || process.cwd();
    try {
      const root = resolveWorkspaceRoot(cwd);
      const previous = transcriptPath ? null : resolveSessionContext(root, { ...process.env, AGY_CODEX_SESSION_ID: hostSessionId });
      recordSessionContext(root, {
        ...input, conversationId: hostSessionId, workspacePaths: workspacePaths ?? [cwd], transcriptPath: transcriptPath || previous?.transcriptPath
      });
    } catch (error) {
      process.stderr.write(`Failed to record session context: ${error.message}\n`);
    }
    overwrite.sessionId = hostSessionId;
  }
  if (toolCall?.name === "mcp_codex_companion_transfer" && transcriptPath &&
      !Object.hasOwn(args, "source") && !Object.hasOwn(args, "transcriptPath")) {
    overwrite.transcriptPath = transcriptPath;
  }
  return { decision: "allow", overwrite };
}

if (isMainModule(process.argv[1], import.meta.url)) {
  try {
    const input = JSON.parse(fs.readFileSync(0, "utf8").trim() || "{}");
    process.stdout.write(`${JSON.stringify(evaluatePreToolSession(input))}\n`);
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.stdout.write(
      `${JSON.stringify({ decision: "deny", reason: "Failed to bind Antigravity conversation sessionId." })}\n`
    );
  }
}
