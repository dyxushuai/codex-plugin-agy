import process from "node:process";

import {
  BROKER_BUSY_RPC_CODE,
  BROKER_ENDPOINT_ENV,
  CodexAppServerClient,
  LEGACY_BROKER_ENDPOINT_ENV
} from "./app-server.mjs";
import { getCodexAuthStatus, getCodexAvailability, getSessionRuntimeStatus } from "./codex-auth.mjs";
import { importExternalAgentSession } from "./codex-import.mjs";
import { captureTurn, collectTouchedFiles } from "./codex-turn.mjs";
import { readJsonFile } from "./fs.mjs";

export const SERVICE_NAME = "antigravity_codex_plugin";
export const TASK_THREAD_PREFIX = "Codex Companion Task";
export const TRANSFER_THREAD_PREFIX = "Codex Transfer";
export const DEFAULT_TURN_TIMEOUT_MS = 30 * 60 * 1000;
export const DEFAULT_CONTINUE_PROMPT =
  "Continue from the current thread state. Pick the next highest-value step and follow through until the task is resolved.";

function resolveTurnTimeoutMs(requested, env = process.env) {
  const candidate = requested ?? env?.AGY_CODEX_TURN_TIMEOUT_MS;
  if (candidate !== undefined && candidate !== null && candidate !== "") {
    const parsed = Number(candidate);
    if (Number.isFinite(parsed) && parsed > 0) {
      return Math.floor(parsed);
    }
  }
  return DEFAULT_TURN_TIMEOUT_MS;
}

export { getCodexAuthStatus, getCodexAvailability, getSessionRuntimeStatus, importExternalAgentSession };

function cleanCodexStderr(stderr) {
  return String(stderr ?? "")
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    .filter((line) => line && !line.startsWith("WARNING: proceeding, even though we could not update PATH:"))
    .join("\n");
}

function buildThreadParams(cwd, options = {}) {
  return {
    cwd,
    model: options.model ?? null,
    approvalPolicy: options.approvalPolicy ?? "never",
    sandbox: options.sandbox ?? "read-only",
    serviceName: SERVICE_NAME,
    ephemeral: options.ephemeral ?? true
  };
}

function buildResumeParams(threadId, cwd, options = {}) {
  return {
    threadId,
    cwd,
    model: options.model ?? null,
    approvalPolicy: options.approvalPolicy ?? "never",
    sandbox: options.sandbox ?? "read-only"
  };
}

const SANDBOX_RANK = new Map([["readonly", 0], ["workspacewrite", 1], ["dangerfullaccess", 2]]);

function normalizeSandboxRank(value) {
  const raw = value && typeof value === "object" ? (value.type ?? value.mode) : value;
  if (typeof raw !== "string") return null;
  const key = raw.trim().toLowerCase().replace(/[-_]/g, "");
  return SANDBOX_RANK.get(key) ?? null;
}

function assertEffectiveSandbox(response, requestedSandbox, contextLabel, { requireReported = false } = {}) {
  const reported = response?.sandbox ?? response?.thread?.sandbox ?? null;
  const rawActual = typeof reported === "string" ? reported : (reported && typeof reported === "object" ? (reported.type ?? reported.mode ?? null) : null);
  if (rawActual == null) {
    if (requireReported) {
      throw new Error(
        `Cannot ${contextLabel} with "${requestedSandbox}" sandbox because Codex did not report an effective sandbox mode. Retry with --fresh or update Codex.`
      );
    }
    return;
  }
  const requestedRank = normalizeSandboxRank(requestedSandbox);
  const actualRank = normalizeSandboxRank(rawActual);
  if (requestedRank !== null && (actualRank === null || actualRank !== requestedRank)) {
    throw new Error(
      `Cannot ${contextLabel} with "${requestedSandbox}" sandbox because Codex returned "${rawActual}" permissions. Retry with --fresh or match the thread's sandbox mode.`
    );
  }
}

function buildTurnInput(prompt) {
  return [{ type: "text", text: prompt, text_elements: [] }];
}

function shorten(text, limit = 56) {
  const normalized = String(text ?? "").trim().replace(/\s+/g, " ");
  if (!normalized) {
    return "";
  }
  return normalized.length <= limit ? normalized : `${normalized.slice(0, limit - 3)}...`;
}

export function buildPersistentTaskThreadName(prompt) {
  const excerpt = shorten(prompt, 56);
  return excerpt ? `${TASK_THREAD_PREFIX}: ${excerpt}` : TASK_THREAD_PREFIX;
}

export function buildTransferThreadName(prompt) {
  const excerpt = shorten(prompt, 56);
  return excerpt ? `${TRANSFER_THREAD_PREFIX}: ${excerpt}` : TRANSFER_THREAD_PREFIX;
}

function emitProgress(onProgress, message, phase = null, extra = {}) {
  if (!onProgress || !message) {
    return;
  }
  if (!phase && Object.keys(extra).length === 0) {
    onProgress(message);
    return;
  }
  onProgress({ message, phase, ...extra });
}

async function withAppServer(cwd, fn, options = {}) {
  const env = options.env ?? process.env;
  const signal = options.signal ?? null;
  if (signal?.aborted) {
    throw signal.reason instanceof Error ? signal.reason : new Error(String(signal.reason || "Codex request aborted."));
  }
  let client = null;
  try {
    client = await CodexAppServerClient.connect(cwd, { env, signal });
    const result = await fn(client);
    await client.close();
    return result;
  } catch (error) {
    const brokerRequested =
      client?.transport === "broker" ||
      Boolean(env?.[BROKER_ENDPOINT_ENV] || env?.[LEGACY_BROKER_ENDPOINT_ENV]);
    const shouldRetryDirect =
      (client?.transport === "broker" && error?.rpcCode === BROKER_BUSY_RPC_CODE) ||
      (brokerRequested && (error?.code === "ENOENT" || error?.code === "ECONNREFUSED"));

    if (client) {
      await client.close({ force: Boolean(signal?.aborted) }).catch(() => {});
      client = null;
    }

    if (signal?.aborted || !shouldRetryDirect) {
      throw error;
    }

    const directClient = await CodexAppServerClient.connect(cwd, { disableBroker: true, env, signal });
    try {
      return await fn(directClient);
    } finally {
      await directClient.close({ force: Boolean(signal?.aborted) });
    }
  }
}

async function startThread(client, cwd, options = {}) {
  const reqOpts = options.signal ? { signal: options.signal } : {};
  const response = await client.request("thread/start", buildThreadParams(cwd, options), reqOpts);
  assertEffectiveSandbox(response, options.sandbox ?? "read-only", "start thread");
  const threadId = response.thread.id;
  if (options.threadName) {
    try {
      await client.request("thread/name/set", { threadId, name: options.threadName }, reqOpts);
    } catch (err) {
      const msg = String(err?.message ?? err ?? "");
      if (!msg.includes("unknown variant") && !msg.includes("unknown method")) {
        throw err;
      }
    }
  }
  return response;
}

async function resumeThread(client, threadId, cwd, options = {}) {
  const reqOpts = options.signal ? { signal: options.signal } : {};
  const requestedSandbox = options.sandbox ?? "read-only";
  const response = await client.request("thread/resume", buildResumeParams(threadId, cwd, options), reqOpts);
  assertEffectiveSandbox(response, requestedSandbox, `resume thread ${threadId}`, {
    requireReported: normalizeSandboxRank(requestedSandbox) === 0
  });
  return response;
}

function buildResultStatus(turnState) {
  return turnState.finalTurn?.status === "completed" ? 0 : 1;
}

export async function interruptAppServerTurn(cwd, { threadId, turnId, env = process.env } = {}) {
  if (!threadId || !turnId) {
    return { attempted: false, interrupted: false, transport: null, detail: "missing threadId or turnId" };
  }

  const availability = getCodexAvailability(cwd);
  if (!availability.available) {
    return { attempted: false, interrupted: false, transport: null, detail: availability.detail };
  }

  let client = null;
  try {
    client = await CodexAppServerClient.connect(cwd, { reuseExistingBroker: true, env });
    await client.request("turn/interrupt", { threadId, turnId }, { timeoutMs: 10_000 });
    return {
      attempted: true,
      interrupted: true,
      transport: client.transport,
      detail: `Interrupted ${turnId} on ${threadId}.`
    };
  } catch (error) {
    return {
      attempted: true,
      interrupted: false,
      transport: client?.transport ?? null,
      detail: error instanceof Error ? error.message : String(error)
    };
  } finally {
    await client?.close().catch(() => {});
  }
}

export async function runAppServerReview(cwd, options = {}) {
  const availability = getCodexAvailability(cwd);
  if (!availability.available) {
    throw new Error(
      "Codex CLI is not installed or is missing required runtime support. Install it with `npm install -g @openai/codex`, then rerun `/codex:setup`."
    );
  }

  return withAppServer(cwd, async (client) => {
    emitProgress(options.onProgress, "Starting Codex review thread.", "starting", { transport: client.transport });
    const thread = await startThread(client, cwd, {
      model: options.model,
      sandbox: options.sandbox ?? "read-only",
      ephemeral: true,
      threadName: options.threadName,
      signal: options.signal ?? null
    });
    const sourceThreadId = thread.thread.id;
    emitProgress(options.onProgress, `Thread ready (${sourceThreadId}).`, "starting", {
      threadId: sourceThreadId,
      transport: client.transport
    });
    const delivery = options.delivery ?? "inline";
    const turnTimeoutMs = resolveTurnTimeoutMs(options.turnTimeoutMs);

    const turnState = await captureTurn(
      client,
      sourceThreadId,
      () =>
        client.request(
          "review/start",
          { threadId: sourceThreadId, delivery, target: options.target },
          { signal: options.signal ?? null, timeoutMs: turnTimeoutMs }
        ),
      {
        onProgress: options.onProgress,
        turnTimeoutMs,
        signal: options.signal ?? null,
        onResponse(response, state) {
          if (response.reviewThreadId) {
            state.threadIds.add(response.reviewThreadId);
            if (delivery === "detached") {
              state.threadId = response.reviewThreadId;
            }
          }
        }
      }
    );

    const baseStatus = buildResultStatus(turnState);
    const reviewText = turnState.reviewText || "";
    const missingReviewOutput = baseStatus === 0 && !reviewText.trim();
    return {
      status: missingReviewOutput ? 1 : baseStatus,
      transport: client.transport,
      threadId: turnState.threadId,
      sourceThreadId,
      turnId: turnState.turnId,
      reviewText,
      reasoningSummary: turnState.reasoningSummary,
      turn: turnState.finalTurn,
      error:
        turnState.error ??
        (missingReviewOutput ? { message: "Codex review completed without returning review output." } : null),
      stderr: cleanCodexStderr(client.stderr)
    };
  }, { env: options.env, signal: options.signal ?? null });
}

export async function runAppServerTurn(cwd, options = {}) {
  const availability = getCodexAvailability(cwd);
  if (!availability.available) {
    throw new Error(
      "Codex CLI is not installed or is missing required runtime support. Install it with `npm install -g @openai/codex`, then rerun `/codex:setup`."
    );
  }

  return withAppServer(cwd, async (client) => {
    let threadId;
    if (options.resumeThreadId) {
      emitProgress(options.onProgress, `Resuming thread ${options.resumeThreadId}.`, "starting", {
        transport: client.transport
      });
      const response = await resumeThread(client, options.resumeThreadId, cwd, {
        model: options.model,
        sandbox: options.sandbox ?? "read-only",
        ephemeral: false,
        signal: options.signal ?? null
      });
      threadId = response.thread.id;
    } else {
      emitProgress(options.onProgress, "Starting Codex task thread.", "starting", { transport: client.transport });
      const response = await startThread(client, cwd, {
        model: options.model,
        sandbox: options.sandbox ?? "read-only",
        ephemeral: options.persistThread ? false : true,
        threadName: options.threadName ?? null,
        signal: options.signal ?? null
      });
      threadId = response.thread.id;
    }

    emitProgress(options.onProgress, `Thread ready (${threadId}).`, "starting", {
      threadId,
      transport: client.transport
    });
    const prompt = options.prompt?.trim() || options.defaultPrompt || "";
    if (!prompt) {
      throw new Error("A prompt is required for this Codex run.");
    }
    const turnTimeoutMs = resolveTurnTimeoutMs(options.turnTimeoutMs);

    const turnState = await captureTurn(
      client,
      threadId,
      () =>
        client.request(
          "turn/start",
          {
            threadId,
            input: buildTurnInput(prompt),
            model: options.model ?? null,
            effort: options.effort ?? null,
            outputSchema: options.outputSchema ?? null
          },
          { signal: options.signal ?? null, timeoutMs: turnTimeoutMs }
        ),
      { onProgress: options.onProgress, turnTimeoutMs, signal: options.signal ?? null }
    );

    return {
      status: buildResultStatus(turnState),
      transport: client.transport,
      threadId,
      turnId: turnState.turnId,
      finalMessage: turnState.lastAgentMessage,
      reasoningSummary: turnState.reasoningSummary,
      turn: turnState.finalTurn,
      error: turnState.error,
      stderr: cleanCodexStderr(client.stderr),
      fileChanges: turnState.fileChanges,
      touchedFiles: collectTouchedFiles(turnState.fileChanges),
      commandExecutions: turnState.commandExecutions
    };
  }, { env: options.env, signal: options.signal ?? null });
}

export async function findLatestTaskThread(cwd, options = {}) {
  const availability = getCodexAvailability(cwd);
  if (!availability.available) {
    throw new Error(
      "Codex CLI is not installed or is missing required runtime support. Install it with `npm install -g @openai/codex`, then rerun `/codex:setup`."
    );
  }

  return withAppServer(cwd, async (client) => {
    const reqOpts = options.signal ? { signal: options.signal } : {};
    const response = await client.request("thread/list", {
      cwd,
      limit: 20,
      sortKey: "updated_at",
      sourceKinds: ["appServer"],
      searchTerm: TASK_THREAD_PREFIX
    }, reqOpts);

    return (
      response.data.find((thread) => typeof thread.name === "string" && thread.name.startsWith(TASK_THREAD_PREFIX)) ??
      null
    );
  }, { env: options.env, signal: options.signal ?? null });
}

export function parseStructuredOutput(rawOutput, fallback = {}) {
  if (!rawOutput) {
    const fallbackError =
      typeof fallback.failureMessage === "string" && fallback.failureMessage.trim()
        ? fallback.failureMessage.trim()
        : "Codex did not return a final structured message.";
    return {
      parsed: null,
      parseError: fallbackError,
      rawOutput: rawOutput ?? "",
      ...fallback
    };
  }

  try {
    return { parsed: JSON.parse(rawOutput), parseError: null, rawOutput, ...fallback };
  } catch (error) {
    return { parsed: null, parseError: error.message, rawOutput, ...fallback };
  }
}

export function readOutputSchema(schemaPath) {
  return readJsonFile(schemaPath);
}
