import fs from "node:fs";
import path from "node:path";
import process from "node:process";

import { writeJsonAtomic } from "./fs.mjs";
import { verifyWorkerProcess } from "./process.mjs";

export function readProcStartTime(pid, procStatPath = `/proc/${pid}/stat`) {
  if (process.platform !== "linux" || !Number.isInteger(pid) || pid <= 1) {
    return null;
  }
  try {
    const raw = fs.readFileSync(procStatPath, "utf8");
    const closeParen = raw.lastIndexOf(")");
    if (closeParen === -1) {
      return null;
    }
    const fields = raw.slice(closeParen + 2).trim().split(/\s+/);
    // Index 19 after "(comm) " corresponds to field 22 (starttime) in /proc/<pid>/stat.
    return typeof fields[19] === "string" && /^\d+$/.test(fields[19]) ? fields[19] : null;
  } catch {
    return null;
  }
}

export function isPidAlive(pid, killImpl = process.kill.bind(process)) {
  if (!Number.isInteger(pid) || pid <= 1) {
    return false;
  }
  try {
    killImpl(pid, 0);
    return true;
  } catch (error) {
    return error?.code !== "ESRCH";
  }
}

export function captureProcessIdentity(pid = process.pid, kind = "foreground") {
  return {
    pid,
    startTime: readProcStartTime(pid),
    kind
  };
}

function isSimpleOwnerDead(owner, options = {}) {
  const { pid, startTime } = owner;
  if (pid === process.pid) {
    return false;
  }
  if (process.platform === "linux") {
    const current = readProcStartTime(pid, options.procStatPath);
    if (!current) {
      return true;
    }
    if (startTime != null && current !== startTime) {
      return true;
    }
    return false;
  }
  return !isPidAlive(pid, options.killImpl);
}

export function isOwnerProcessDead(entry, options = {}) {
  const owner = entry?.owner;
  if (!owner || typeof owner !== "object" || !Number.isInteger(owner.pid) || owner.pid <= 1) {
    return false;
  }
  if (owner.pid === process.pid) {
    return false;
  }

  if (owner.kind === "worker") {
    const check = verifyWorkerProcess(owner.pid, entry.id, options);
    if (!check.alive || check.reason === "pid-reused") {
      return true;
    }
    if (owner.startTime != null) {
      const current = readProcStartTime(owner.pid, options.procStatPath);
      if (!current || current !== owner.startTime) {
        return true;
      }
    }
    return false;
  }

  if (owner.kind === "foreground") {
    return isSimpleOwnerDead(owner, options);
  }

  if (owner.kind === "launcher") {
    if (entry.status === "queued" && entry.workerPid == null && entry.pid == null) {
      return isSimpleOwnerDead(owner, options);
    }
    return false;
  }

  return false;
}

export function reconcileAbandonedActiveJob(stateDir, entry, fileRecord, { commit = false, now = new Date().toISOString() } = {}) {
  const candidate = fileRecord ? { ...entry, ...fileRecord } : entry;
  if (!candidate || (candidate.status !== "queued" && candidate.status !== "running")) {
    return null;
  }
  if (!isOwnerProcessDead(candidate)) {
    return null;
  }

  const brokerNote =
    candidate.transport === "broker"
      ? "; any shared broker turn was interrupted on disconnect."
      : ".";
  const failedRecord = {
    ...candidate,
    status: "failed",
    phase: "failed",
    workerPid: null,
    pid: null,
    completedAt: now,
    updatedAt: now,
    errorMessage: `Job owner process (PID ${candidate.owner.pid}) exited unexpectedly before completion${brokerNote}`
  };

  if (commit && candidate.id) {
    writeJsonAtomic(path.join(stateDir, "jobs", `${candidate.id}.json`), failedRecord);
  }
  return failedRecord;
}
