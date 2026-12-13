#!/usr/bin/env node

import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import { getCodexAvailability } from "../../lib/codex.mjs";
import { recordSessionContext } from "../../lib/session-context.mjs";
import { getConfig } from "../../lib/state.mjs";
import { resolveWorkspaceRoot } from "../../lib/workspace.mjs";

function readHookInput() {
  const raw = fs.readFileSync(0, "utf8").trim();
  if (!raw) {
    return {};
  }
  return JSON.parse(raw);
}

export function evaluateSessionStart(input = {}, options = {}) {
  const cwd = input.cwd || input.workspacePaths?.[0] || process.cwd();
  const workspaceRoot = resolveWorkspaceRoot(cwd);

  recordSessionContext(workspaceRoot, {
    conversationId: input.conversationId ?? null,
    transcriptPath: input.transcriptPath ?? null,
    artifactDirectoryPath: input.artifactDirectoryPath ?? null,
    workspacePaths: input.workspacePaths ?? [cwd]
  });

  const config = options.getConfigImpl ? options.getConfigImpl(workspaceRoot) : getConfig(workspaceRoot);
  const availability = options.getAvailabilityImpl
    ? options.getAvailabilityImpl(workspaceRoot)
    : getCodexAvailability(workspaceRoot);

  const gateEnabled = Boolean(config.stopReviewGate);
  let notice = null;

  if (gateEnabled && !availability.available) {
    notice = "Codex stop-time review gate is enabled, but Codex CLI is unavailable; install @openai/codex and run /codex:setup.";
  } else if (!availability.available) {
    notice = "Codex CLI is not installed or unavailable; install @openai/codex and run /codex:setup.";
  } else if (gateEnabled) {
    notice = "Codex stop-time review gate is enabled for this workspace; code edits will be reviewed before stopping.";
  }

  if (!notice) {
    return {};
  }

  return {
    injectSteps: [
      {
        systemMessage: {
          systemMessage: notice
        }
      }
    ]
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const input = readHookInput();
    const output = evaluateSessionStart(input);
    process.stdout.write(`${JSON.stringify(output)}\n`);
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.stdout.write("{}\n");
  }
}
