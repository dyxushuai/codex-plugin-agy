import fs from "node:fs";
import process from "node:process";

import { resolveCodexHomeScope } from "./broker-lifecycle.mjs";
import { captureProcessIdentity } from "./job-reconcile.mjs";
import { getSessionId } from "./session-context.mjs";
import {
  createJobFiles,
  finalizeJobRecord,
  readJobFile,
  resolveJobFile,
  resolveJobLogFile,
  updateActiveJobProgress
} from "./state.mjs";

export const SESSION_ID_ENV = "AGY_CODEX_SESSION_ID";

export function nowIso() {
  return new Date().toISOString();
}

function normalizeProgressEvent(value) {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return {
      message: String(value.message ?? "").trim(),
      phase: typeof value.phase === "string" && value.phase.trim() ? value.phase.trim() : null,
      threadId: typeof value.threadId === "string" && value.threadId.trim() ? value.threadId.trim() : null,
      turnId: typeof value.turnId === "string" && value.turnId.trim() ? value.turnId.trim() : null,
      transport: typeof value.transport === "string" && value.transport.trim() ? value.transport.trim() : null,
      stderrMessage: value.stderrMessage == null ? null : String(value.stderrMessage).trim(),
      logTitle: typeof value.logTitle === "string" && value.logTitle.trim() ? value.logTitle.trim() : null,
      logBody: value.logBody == null ? null : String(value.logBody).trimEnd()
    };
  }

  return {
    message: String(value ?? "").trim(),
    phase: null,
    threadId: null,
    turnId: null,
    transport: null,
    stderrMessage: String(value ?? "").trim(),
    logTitle: null,
    logBody: null
  };
}

export function appendLogLine(logFile, message) {
  const normalized = String(message ?? "").trim();
  if (!logFile || !normalized) {
    return;
  }
  fs.appendFileSync(logFile, `[${nowIso()}] ${normalized}\n`, { encoding: "utf8", mode: 0o600 });
}

export function appendLogBlock(logFile, title, body) {
  if (!logFile || !body) {
    return;
  }
  fs.appendFileSync(logFile, `\n[${nowIso()}] ${title}\n${String(body).trimEnd()}\n`, { encoding: "utf8", mode: 0o600 });
}

export function createJobLogFile(workspaceRoot, jobId, title) {
  const logFile = resolveJobLogFile(workspaceRoot, jobId);
  fs.writeFileSync(logFile, "", { encoding: "utf8", mode: 0o600 });
  if (process.platform !== "win32") {
    fs.chmodSync(logFile, 0o600);
  }
  if (title) {
    appendLogLine(logFile, `Starting ${title}.`);
  }
  return logFile;
}

export function createJobRecord(base, options = {}) {
  const env = options.env ?? process.env;
  const sessionId = options.sessionId ?? getSessionId(env);
  const brokerCodexHome =
    base?.brokerCodexHome ??
    (base?.workspaceRoot ? resolveCodexHomeScope(env, base.workspaceRoot).codexHome : null);
  return {
    ...base,
    createdAt: nowIso(),
    ...(sessionId ? { sessionId } : {}),
    ...(brokerCodexHome ? { brokerCodexHome } : {})
  };
}

export function createJobProgressUpdater(workspaceRoot, jobId) {
  let lastPhase = null;
  let lastThreadId = null;
  let lastTurnId = null;
  let lastTransport = null;

  return (event) => {
    const normalized = normalizeProgressEvent(event);
    const patch = { id: jobId };
    let changed = false;

    if (normalized.phase && normalized.phase !== lastPhase) {
      lastPhase = normalized.phase;
      patch.phase = normalized.phase;
      changed = true;
    }

    if (normalized.threadId && normalized.threadId !== lastThreadId) {
      lastThreadId = normalized.threadId;
      patch.threadId = normalized.threadId;
      changed = true;
    }

    if (normalized.turnId && normalized.turnId !== lastTurnId) {
      lastTurnId = normalized.turnId;
      patch.turnId = normalized.turnId;
      changed = true;
    }

    if (normalized.transport && normalized.transport !== lastTransport) {
      lastTransport = normalized.transport;
      patch.transport = normalized.transport;
      changed = true;
    }

    if (!changed) {
      return;
    }

    updateActiveJobProgress(workspaceRoot, jobId, patch);
  };
}

export function createProgressReporter({ stderr = false, logFile = null, onEvent = null } = {}) {
  if (!stderr && !logFile && !onEvent) {
    return null;
  }

  return (eventOrMessage) => {
    const event = normalizeProgressEvent(eventOrMessage);
    const stderrMessage = event.stderrMessage ?? event.message;
    if (stderr && stderrMessage) {
      process.stderr.write(`[codex] ${stderrMessage}\n`);
    }
    appendLogLine(logFile, event.message);
    appendLogBlock(logFile, event.logTitle, event.logBody);
    onEvent?.(event);
  };
}

export { readJobFile, resolveJobFile, resolveJobLogFile };

export async function runTrackedJob(job, runner, options = {}) {
  const executionMode = options.executionMode ?? job.executionMode ?? "foreground";
  const workerPid = executionMode === "background" ? process.pid : null;
  const runningRecord = {
    ...job,
    executionMode,
    status: "running",
    startedAt: job.startedAt ?? nowIso(),
    phase: "starting",
    workerPid,
    pid: workerPid,
    ...(!options.alreadyClaimed ? { owner: captureProcessIdentity(process.pid, "foreground") } : {}),
    logFile: options.logFile ?? job.logFile ?? null
  };
  if (!options.alreadyClaimed) {
    createJobFiles(job.workspaceRoot, job.id, runningRecord);
  }

  try {
    const execution = await runner();
    const completionStatus = execution.exitStatus === 0 ? "completed" : "failed";
    const completedAt = nowIso();
    const defaultResumable = job.jobClass === "task" && job.kind === "task";
    const final = finalizeJobRecord(job.workspaceRoot, job.id, ({ indexRecord, fileRecord, merged }) => {
      const resumable =
        typeof execution.resumable === "boolean"
          ? execution.resumable
          : (merged.resumable ?? defaultResumable);
      const hasCancelIntent =
        Boolean(merged.cancelRequestedAt) ||
        (Array.isArray(merged.cancelTokens) && merged.cancelTokens.length > 0);
      const cancelledByIntent = hasCancelIntent && execution.turnStatus === "interrupted";
      const finalStatus = cancelledByIntent ? "cancelled" : completionStatus;
      const finalPhase = finalStatus === "completed" ? "done" : finalStatus;
      const cancelFields = cancelledByIntent ? { errorMessage: "Cancelled by user.", cancelledAt: completedAt } : {};
      return {
        fileRecord: {
          ...merged,
          ...cancelFields,
          status: finalStatus,
          threadId: execution.threadId ?? null,
          turnId: execution.turnId ?? null,
          resumable,
          workerPid: null,
          pid: null,
          phase: finalPhase,
          completedAt,
          updatedAt: completedAt,
          result: execution.payload,
          rendered: execution.rendered
        },
        indexRecord: {
          ...(indexRecord ?? fileRecord),
          ...(cancelledByIntent ? { errorMessage: "Cancelled by user." } : {}),
          executionMode,
          status: finalStatus,
          threadId: execution.threadId ?? null,
          turnId: execution.turnId ?? null,
          resumable,
          summary: execution.summary,
          phase: finalPhase,
          workerPid: null,
          pid: null,
          completedAt,
          updatedAt: completedAt
        }
      };
    });
    if (final.status === "cancelled") {
      if (final.transitioned) {
        appendLogLine(options.logFile ?? job.logFile ?? null, "Cancelled by user.");
      }
      return execution;
    }
    appendLogBlock(options.logFile ?? job.logFile ?? null, "Final output", execution.rendered);
    return execution;
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    const completedAt = nowIso();
    finalizeJobRecord(job.workspaceRoot, job.id, ({ indexRecord, fileRecord, merged }) => ({
      fileRecord: {
        ...merged,
        status: "failed",
        phase: "failed",
        errorMessage,
        workerPid: null,
        pid: null,
        completedAt,
        updatedAt: completedAt,
        logFile: options.logFile ?? job.logFile ?? merged.logFile ?? null
      },
      indexRecord: {
        ...(indexRecord ?? fileRecord),
        status: "failed",
        phase: "failed",
        workerPid: null,
        pid: null,
        errorMessage,
        completedAt,
        updatedAt: completedAt
      }
    }));
    throw error;
  }
}
