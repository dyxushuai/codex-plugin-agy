import crypto from "node:crypto";

import { interruptAppServerTurn } from "./codex.mjs";
import { readStoredJob, resolveCancelableJob } from "./job-control.mjs";
import { terminateProcessTree, verifyWorkerProcess } from "./process.mjs";
import { cancelQueuedJob, finalizeJobRecord, listJobs, updateActiveJobProgress } from "./state.mjs";
import { appendLogLine, nowIso } from "./tracked-jobs.mjs";

function readLatestJobRecord(workspaceRoot, jobId) {
  const indexRecord = listJobs(workspaceRoot).find((entry) => entry.id === jobId) ?? null;
  const fileRecord = readStoredJob(workspaceRoot, jobId) ?? null;
  if (!indexRecord && !fileRecord) {
    return null;
  }
  return { ...(indexRecord ?? {}), ...(fileRecord ?? {}) };
}

function buildCancelResult(nextJob, executionMode, interrupt) {
  return {
    nextJob,
    payload: {
      jobId: nextJob.id,
      status: "cancelled",
      title: nextJob.title,
      executionMode,
      turnInterruptAttempted: interrupt.attempted,
      turnInterrupted: interrupt.interrupted
    }
  };
}

function terminateVerifiedPid(pid, job, verifyWorkerFn, terminateFn, interruptAcknowledged) {
  const verification = verifyWorkerFn(pid, job.id);
  if (verification.verified && verification.alive) {
    terminateFn(pid);
    appendLogLine(job.logFile, `Terminated background worker PID ${pid}.`);
    return;
  }
  if (!interruptAcknowledged && verification.alive) {
    throw new Error(`Refusing to terminate PID ${pid} for ${job.id}: ${verification.reason}.`);
  }
}

export async function executeCancelJob({
  cwd,
  jobId = "",
  interruptFn = interruptAppServerTurn,
  verifyWorkerFn = verifyWorkerProcess,
  terminateFn = terminateProcessTree
} = {}) {
  const { workspaceRoot, job } = resolveCancelableJob(cwd, String(jobId ?? "").trim(), { env: process.env });
  let existing = readLatestJobRecord(workspaceRoot, job.id) ?? job;
  let executionMode = existing.executionMode ?? job.executionMode ?? (existing.workerPid ? "background" : "foreground");

  if (executionMode === "background" && existing.status === "queued") {
    const atomic = cancelQueuedJob(workspaceRoot, job.id, (latest) => {
      const queuedPid = latest.workerPid ?? latest.pid ?? null;
      if (queuedPid != null) {
        terminateVerifiedPid(queuedPid, job, verifyWorkerFn, terminateFn, false);
      }
    });
    if (atomic.transitioned) {
      appendLogLine(job.logFile, "Cancelled by user.");
      return buildCancelResult(atomic.job, executionMode, { attempted: false, interrupted: false });
    }
    if (atomic.job) {
      existing = atomic.job;
      const terminalStatus = atomic.status;
      if (terminalStatus === "cancelled" || terminalStatus === "completed" || terminalStatus === "failed") {
        throw new Error(`Job ${job.id} is already ${terminalStatus}.`);
      }
    }
  }

  const cancelToken = crypto.randomUUID();
  const cancelRequestedAt = nowIso();
  const marked = updateActiveJobProgress(workspaceRoot, job.id, (merged) => {
    const tokens = Array.isArray(merged.cancelTokens) ? merged.cancelTokens : [];
    return {
      cancelRequestedAt: merged.cancelRequestedAt ?? cancelRequestedAt,
      cancelTokens: [...tokens, cancelToken]
    };
  });
  if (!marked.transitioned && marked.status) {
    throw new Error(`Job ${job.id} is already ${marked.status}.`);
  }
  const latestExisting = marked.job ?? existing;
  const threadId = latestExisting.threadId ?? job.threadId ?? null;
  const turnId = latestExisting.turnId ?? job.turnId ?? null;
  const interruptCwd = latestExisting.workspaceRoot ?? workspaceRoot;
  const interruptEnv =
    typeof latestExisting.brokerCodexHome === "string" && latestExisting.brokerCodexHome.length > 0
      ? { ...process.env, CODEX_HOME: latestExisting.brokerCodexHome }
      : process.env;

  let interrupt;
  let committed;
  try {
    interrupt = await interruptFn(interruptCwd, { threadId, turnId, env: interruptEnv });
    if (interrupt.attempted) {
      appendLogLine(
        job.logFile,
        interrupt.interrupted
          ? `Requested Codex turn interrupt for ${turnId} on ${threadId}.`
          : `Codex turn interrupt failed${interrupt.detail ? `: ${interrupt.detail}` : "."}`
      );
    }

    committed = finalizeJobRecord(workspaceRoot, job.id, ({ indexRecord, fileRecord, merged }) => {
      const mode = merged.executionMode ?? executionMode;
      if (mode === "foreground") {
        if (!interrupt.interrupted) {
          throw new Error(
            `Cannot cancel foreground job ${job.id}: ${interrupt.detail || "Codex turn interrupt was not acknowledged."}`
          );
        }
      } else {
        const isBrokerBacked =
          merged.transport === "broker" || (!merged.transport && interrupt.transport === "broker");
        if (isBrokerBacked && !interrupt.interrupted) {
          throw new Error(
            `Cannot confirm cancellation for broker-backed job ${job.id}: ${interrupt.detail || "Codex turn interrupt was not acknowledged."}`
          );
        }
        const candidatePid = merged.workerPid ?? merged.pid ?? null;
        if (candidatePid != null) {
          terminateVerifiedPid(candidatePid, job, verifyWorkerFn, terminateFn, interrupt.interrupted);
        } else if (!interrupt.interrupted && merged.status === "running") {
          throw new Error(`Cannot cancel running background job ${job.id}: missing worker PID and turn interrupt failed.`);
        }
      }

      const completedAt = nowIso();
      const cancelPatch = {
        status: "cancelled",
        phase: "cancelled",
        workerPid: null,
        pid: null,
        errorMessage: "Cancelled by user.",
        completedAt,
        updatedAt: completedAt
      };
      return {
        fileRecord: { ...merged, ...cancelPatch, cancelledAt: completedAt },
        indexRecord: { ...(indexRecord ?? fileRecord), ...cancelPatch }
      };
    });

    if (!committed.transitioned) {
      const matchesOurIntent =
        interrupt.interrupted ||
        (Array.isArray(committed.job?.cancelTokens) && committed.job.cancelTokens.includes(cancelToken));
      if (committed.status === "cancelled" && matchesOurIntent) {
        const latest = committed.job ?? readLatestJobRecord(workspaceRoot, job.id) ?? latestExisting;
        return buildCancelResult(latest, latest.executionMode ?? executionMode, interrupt);
      }
      throw new Error(`Job ${job.id} already finished with status "${committed.status ?? "unknown"}".`);
    }
  } catch (error) {
    updateActiveJobProgress(workspaceRoot, job.id, (merged) => {
      const remaining = (Array.isArray(merged.cancelTokens) ? merged.cancelTokens : []).filter((t) => t !== cancelToken);
      return {
        cancelTokens: remaining,
        cancelRequestedAt: remaining.length > 0 ? (merged.cancelRequestedAt ?? cancelRequestedAt) : null
      };
    });
    throw error;
  }

  appendLogLine(job.logFile, "Cancelled by user.");
  return buildCancelResult(committed.job, committed.job.executionMode ?? executionMode, interrupt);
}
