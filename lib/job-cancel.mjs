import { interruptAppServerTurn } from "./codex.mjs";
import { readStoredJob, resolveCancelableJob } from "./job-control.mjs";
import { terminateProcessTree, verifyWorkerProcess } from "./process.mjs";
import { cancelQueuedJob, listJobs, upsertJob, writeJobFile } from "./state.mjs";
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
    const atomic = cancelQueuedJob(workspaceRoot, job.id);
    if (atomic.transitioned) {
      if (atomic.previousWorkerPid) {
        terminateVerifiedPid(atomic.previousWorkerPid, job, verifyWorkerFn, terminateFn, false);
      }
      appendLogLine(job.logFile, "Cancelled by user.");
      return buildCancelResult(atomic.job, executionMode, { attempted: false, interrupted: false });
    }
    if (atomic.job) {
      existing = atomic.job;
      if (existing.status === "cancelled" || existing.status === "completed" || existing.status === "failed") {
        throw new Error(`Job ${job.id} is already ${existing.status}.`);
      }
    }
  }

  const threadId = existing.threadId ?? job.threadId ?? null;
  const turnId = existing.turnId ?? job.turnId ?? null;
  const interrupt = await interruptFn(cwd, { threadId, turnId });
  if (interrupt.attempted) {
    appendLogLine(
      job.logFile,
      interrupt.interrupted
        ? `Requested Codex turn interrupt for ${turnId} on ${threadId}.`
        : `Codex turn interrupt failed${interrupt.detail ? `: ${interrupt.detail}` : "."}`
    );
  }

  const fresh = readLatestJobRecord(workspaceRoot, job.id) ?? existing;
  executionMode = fresh.executionMode ?? executionMode;

  if (executionMode === "foreground") {
    if (!interrupt.interrupted) {
      throw new Error(
        `Cannot cancel foreground job ${job.id}: ${interrupt.detail || "Codex turn interrupt was not acknowledged."}`
      );
    }
  } else {
    if (fresh.status === "queued") {
      const atomicAfter = cancelQueuedJob(workspaceRoot, job.id);
      if (atomicAfter.transitioned) {
        if (atomicAfter.previousWorkerPid) {
          terminateVerifiedPid(atomicAfter.previousWorkerPid, job, verifyWorkerFn, terminateFn, interrupt.interrupted);
        }
        appendLogLine(job.logFile, "Cancelled by user.");
        return buildCancelResult(atomicAfter.job, executionMode, interrupt);
      }
    }

    const latestAfter = readLatestJobRecord(workspaceRoot, job.id) ?? fresh;
    const candidatePid = latestAfter.workerPid ?? latestAfter.pid ?? null;
    if (candidatePid != null) {
      terminateVerifiedPid(candidatePid, job, verifyWorkerFn, terminateFn, interrupt.interrupted);
    } else if (!interrupt.interrupted && latestAfter.status === "running") {
      throw new Error(`Cannot cancel running background job ${job.id}: missing worker PID and turn interrupt failed.`);
    }
  }

  appendLogLine(job.logFile, "Cancelled by user.");

  const completedAt = nowIso();
  const nextJob = {
    ...fresh,
    status: "cancelled",
    phase: "cancelled",
    workerPid: null,
    pid: null,
    completedAt,
    errorMessage: "Cancelled by user."
  };

  writeJobFile(workspaceRoot, job.id, { ...fresh, ...nextJob, cancelledAt: completedAt });
  upsertJob(workspaceRoot, {
    id: job.id,
    status: "cancelled",
    phase: "cancelled",
    workerPid: null,
    pid: null,
    errorMessage: "Cancelled by user.",
    completedAt
  });

  return buildCancelResult(nextJob, executionMode, interrupt);
}
