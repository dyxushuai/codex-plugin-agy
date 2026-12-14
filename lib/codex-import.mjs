import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";

import { CodexAppServerClient } from "./app-server.mjs";
import { resolveCodexHomeScope } from "./broker-lifecycle.mjs";
import { getCodexAvailability } from "./codex-auth.mjs";
import { readJsonFile } from "./fs.mjs";
import { resolveWorkspaceRoot } from "./workspace.mjs";

const EXTERNAL_AGENT_IMPORT_COMPLETED = "externalAgentConfig/import/completed";
const EXTERNAL_AGENT_IMPORT_TIMEOUT_MS = 2 * 60 * 1000;
const POST_EXIT_DRAIN_MS = 250;

function createAbortError(signal) {
  const reason = signal?.reason;
  if (reason instanceof Error) return reason;
  return new Error(typeof reason === "string" && reason.trim() ? reason : "Codex transfer aborted.");
}

function cleanCodexStderr(stderr) {
  return String(stderr ?? "")
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    .filter((line) => line && !line.startsWith("WARNING: proceeding, even though we could not update PATH:"))
    .join("\n");
}

function sourceContentSha256(sourcePath) {
  return crypto.createHash("sha256").update(fs.readFileSync(sourcePath)).digest("hex");
}

function importedThreadIdForSource(sourcePath, codexHome) {
  const ledgerPath = path.join(codexHome, "external_agent_session_imports.json");
  if (!fs.existsSync(ledgerPath)) {
    return null;
  }
  const ledger = readJsonFile(ledgerPath);
  const canonicalSource = fs.realpathSync(sourcePath);
  const contentSha256 = sourceContentSha256(canonicalSource);
  const records = Array.isArray(ledger?.records) ? ledger.records : [];
  const match = records
    .filter(
      (record) =>
        record?.source_path === canonicalSource &&
        record?.content_sha256 === contentSha256 &&
        typeof record?.imported_thread_id === "string"
    )
    .at(-1);
  return match?.imported_thread_id ?? null;
}

function externalAgentSessionMigration(sourcePath, cwd) {
  return {
    migrationItems: [
      {
        itemType: "SESSIONS",
        description: `Transfer Claude session ${path.basename(sourcePath)}`,
        cwd: null,
        details: {
          plugins: [],
          sessions: [{ path: sourcePath, cwd, title: null }],
          mcpServers: [],
          hooks: [],
          subagents: [],
          commands: []
        }
      }
    ]
  };
}

export async function requestExternalAgentSessionImport(client, params, options = {}) {
  const signal = options.signal ?? null;
  if (signal?.aborted) {
    throw createAbortError(signal);
  }
  const previousHandler = client.notificationHandler;
  const timeoutMs = options.timeoutMs ?? EXTERNAL_AGENT_IMPORT_TIMEOUT_MS;
  const rl = client.readline ?? null;
  const stdout = client.proc?.stdout ?? null;
  let exited = Boolean(client.exitResolved);
  let stdoutDrained = !rl || Boolean(rl.closed || stdout?.readableEnded || stdout?.destroyed);
  let timeout = null;
  let drainTimer = null;
  let onAbort = null;
  let settled = false;
  let resolveCompleted;
  let rejectCompleted;
  const completed = new Promise((resolve, reject) => {
    resolveCompleted = () => {
      if (settled) return;
      settled = true;
      resolve();
    };
    rejectCompleted = (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    };
  });
  void completed.catch(() => {});

  const failOnExit = () => {
    if (settled) return;
    const stderr = cleanCodexStderr(client.stderr);
    const detail = client.exitError?.message || "Codex app-server exited before completing the Claude session import.";
    rejectCompleted(new Error(stderr && !detail.includes(stderr) ? `${detail}\n${stderr}` : detail));
  };
  const onReadlineClose = () => {
    stdoutDrained = true;
    if (drainTimer) {
      clearTimeout(drainTimer);
      drainTimer = null;
    }
    if (exited) failOnExit();
  };

  client.setNotificationHandler((message) => {
    if (message.method === EXTERNAL_AGENT_IMPORT_COMPLETED) {
      resolveCompleted();
      return;
    }
    previousHandler?.(message);
  });
  timeout = setTimeout(() => {
    rejectCompleted(new Error("Timed out waiting for Codex to finish importing the Claude session."));
  }, timeoutMs);
  if (signal) {
    onAbort = () => rejectCompleted(createAbortError(signal));
    signal.addEventListener("abort", onAbort, { once: true });
  }
  if (rl && !stdoutDrained) {
    rl.once("close", onReadlineClose);
  }
  if (client.exitPromise) {
    const onExit = () => {
      exited = true;
      if (settled) return;
      const isTransportError = Boolean(client.exitError && !client.hasProcessExited?.());
      if (stdoutDrained || isTransportError) {
        failOnExit();
        return;
      }
      const drainMs = Math.max(0, options.exitDrainMs ?? POST_EXIT_DRAIN_MS);
      drainTimer = setTimeout(failOnExit, drainMs);
    };
    void client.exitPromise.then(onExit, onExit);
  }

  try {
    await client.request("externalAgentConfig/import", params, { signal });
    await completed;
  } finally {
    settled = true;
    clearTimeout(timeout);
    clearTimeout(drainTimer);
    rl?.off?.("close", onReadlineClose);
    if (signal && onAbort) {
      signal.removeEventListener("abort", onAbort);
    }
    client.setNotificationHandler(previousHandler ?? null);
  }
}

export async function importExternalAgentSession(cwd, options = {}) {
  if (options.signal?.aborted) {
    throw createAbortError(options.signal);
  }
  const workspaceRoot = resolveWorkspaceRoot(cwd);
  const baseEnv = options.env ?? process.env;
  const { codexHome } = resolveCodexHomeScope(baseEnv, workspaceRoot);
  const hasExplicitHome = typeof baseEnv?.CODEX_HOME === "string" && baseEnv.CODEX_HOME.length > 0;
  const childEnv = hasExplicitHome || fs.existsSync(codexHome) ? { ...baseEnv, CODEX_HOME: codexHome } : baseEnv;
  const availability = getCodexAvailability(workspaceRoot);
  if (!availability.available) {
    throw new Error(
      "Codex CLI is not installed or is missing required runtime support. Install it with `npm install -g @openai/codex`, then rerun `/codex:setup`."
    );
  }
  if (!options.sourcePath) {
    throw new Error("A Claude session source path is required.");
  }

  const client = await CodexAppServerClient.connect(workspaceRoot, {
    disableBroker: true,
    env: childEnv,
    signal: options.signal ?? null
  });
  try {
    options.onProgress?.({ message: "Importing Claude session into Codex.", phase: "transferring" });
    try {
      await requestExternalAgentSessionImport(client, externalAgentSessionMigration(options.sourcePath, workspaceRoot), {
        signal: options.signal ?? null,
        timeoutMs: options.timeoutMs
      });
    } catch (error) {
      if (error?.rpcCode === -32601) {
        throw new Error(
          "This Codex version does not support external session import. Update Codex with `npm install -g @openai/codex@latest`, then retry.",
          { cause: error }
        );
      }
      throw error;
    }
    if (options.signal?.aborted) {
      throw createAbortError(options.signal);
    }
    const threadId = importedThreadIdForSource(options.sourcePath, codexHome);
    if (!threadId) {
      const stderr = cleanCodexStderr(client.stderr);
      throw new Error(
        `Codex reported that the Claude import completed, but did not record an imported thread.${stderr ? `\n${stderr}` : " Check the Codex app-server logs for the underlying import error."}`
      );
    }
    options.onProgress?.({ message: `Claude session imported (${threadId}).`, phase: "completed", threadId });
    return {
      threadId,
      stderr: cleanCodexStderr(client.stderr)
    };
  } finally {
    await client.close({ force: Boolean(options.signal?.aborted) }).catch(() => {});
  }
}
