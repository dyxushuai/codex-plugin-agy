import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";

import { ensurePrivateDir, writeJsonAtomic } from "./fs.mjs";
import { withStateLock as withDirLock } from "./state-lock.mjs";
import { resolveWorkspaceRoot } from "./workspace.mjs";

const STATE_VERSION = 1;
const STATE_FILE_NAME = "state.json";
const JOBS_DIR_NAME = "jobs";
const TERMINAL_STATUSES = new Set(["cancelled", "completed", "failed"]);
const INDEX_OMIT_KEYS = new Set(["request", "result", "rendered"]);
export const MAX_JOBS = 50;

function isTerminalStatus(status) {
  return TERMINAL_STATUSES.has(status);
}

function toJobIndexEntry(record) {
  if (!record || typeof record !== "object") {
    return record;
  }
  return Object.fromEntries(Object.entries(record).filter(([key]) => !INDEX_OMIT_KEYS.has(key)));
}

function nowIso() {
  return new Date().toISOString();
}

function defaultState() {
  return {
    version: STATE_VERSION,
    config: {
      stopReviewGate: false,
      sandboxMode: "auto"
    },
    jobs: []
  };
}

export function resolveStateRoot(env = process.env) {
  const explicitDir = env.PLUGIN_DATA || env.AGY_CODEX_DATA_DIR;
  if (explicitDir) {
    return path.join(explicitDir, "state");
  }
  const userTag =
    typeof process.getuid === "function"
      ? `uid-${process.getuid()}`
      : String(os.userInfo().username || "user").replace(/[^a-zA-Z0-9._-]+/g, "-") || "user";
  return path.join(os.tmpdir(), `codex-plugin-agy-${userTag}`, "state");
}

export function resolveStateDir(cwd, env = process.env) {
  const workspaceRoot = resolveWorkspaceRoot(cwd);
  let canonicalWorkspaceRoot = workspaceRoot;
  try {
    canonicalWorkspaceRoot = fs.realpathSync.native(workspaceRoot);
  } catch {
    canonicalWorkspaceRoot = workspaceRoot;
  }

  const slugSource = path.basename(workspaceRoot) || "workspace";
  const slug = slugSource.replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || "workspace";
  const hash = createHash("sha256").update(canonicalWorkspaceRoot).digest("hex").slice(0, 16);
  return path.join(resolveStateRoot(env), `${slug}-${hash}`);
}

export function resolveStateFile(cwd) {
  return path.join(resolveStateDir(cwd), STATE_FILE_NAME);
}

export function resolveJobsDir(cwd) {
  return path.join(resolveStateDir(cwd), JOBS_DIR_NAME);
}

export function ensureStateDir(cwd) {
  ensurePrivateDir(resolveStateRoot(), { verifyOwner: true });
  ensurePrivateDir(resolveStateDir(cwd), { verifyOwner: true });
  ensurePrivateDir(resolveJobsDir(cwd), { verifyOwner: true });
}

export function withStateLock(cwd, fn, options = {}) {
  ensureStateDir(cwd);
  return withDirLock(resolveStateDir(cwd), fn, options);
}

function loadStateUnlocked(cwd) {
  const stateFile = resolveStateFile(cwd);
  if (!fs.existsSync(stateFile)) {
    return defaultState();
  }

  try {
    const parsed = JSON.parse(fs.readFileSync(stateFile, "utf8"));
    return {
      ...defaultState(),
      ...parsed,
      config: {
        ...defaultState().config,
        ...(parsed.config ?? {})
      },
      jobs: Array.isArray(parsed.jobs) ? parsed.jobs : []
    };
  } catch {
    return defaultState();
  }
}

export function loadState(cwd) {
  return loadStateUnlocked(cwd);
}

function isActiveJob(job) {
  return job?.status === "queued" || job?.status === "running";
}

function partitionAndPruneJobs(jobs) {
  const sorted = [...jobs].sort((left, right) =>
    String(right.updatedAt ?? "").localeCompare(String(left.updatedAt ?? ""))
  );
  const active = sorted.filter(isActiveJob);
  const terminal = sorted.filter((job) => !isActiveJob(job));
  const terminalBudget = Math.max(0, MAX_JOBS - active.length);
  const keptTerminal = terminal.slice(0, terminalBudget);
  const evicted = terminal.slice(terminalBudget);
  const retained = [...active, ...keptTerminal].sort((left, right) =>
    String(right.updatedAt ?? "").localeCompare(String(left.updatedAt ?? ""))
  );
  return { retained, evicted };
}

function removeFileIfExists(filePath) {
  if (filePath && fs.existsSync(filePath)) {
    fs.unlinkSync(filePath);
  }
}

function saveStateUnlocked(cwd, state) {
  ensureStateDir(cwd);
  const { retained, evicted } = partitionAndPruneJobs(state.jobs ?? []);
  const nextState = {
    version: STATE_VERSION,
    config: {
      ...defaultState().config,
      ...(state.config ?? {})
    },
    jobs: retained
  };

  for (const job of evicted) {
    removeFileIfExists(resolveJobFile(cwd, job.id));
    removeFileIfExists(job.logFile);
  }

  writeJsonAtomic(resolveStateFile(cwd), nextState);
  return nextState;
}

export function saveState(cwd, state) {
  return withStateLock(cwd, () => saveStateUnlocked(cwd, state));
}

export function updateState(cwd, mutate) {
  return withStateLock(cwd, () => {
    const state = loadStateUnlocked(cwd);
    const result = mutate(state);
    if (result === false) {
      return state;
    }
    return saveStateUnlocked(cwd, state);
  });
}

export function generateJobId(prefix = "job") {
  const random = Math.random().toString(36).slice(2, 8);
  return `${prefix}-${Date.now().toString(36)}-${random}`;
}

function putIndexEntry(state, jobId, entry, existingIndex = state.jobs.findIndex((job) => job.id === jobId)) {
  const projected = toJobIndexEntry(entry);
  if (existingIndex === -1) {
    state.jobs.unshift(projected);
  } else {
    state.jobs[existingIndex] = projected;
  }
}

export function upsertJob(cwd, jobPatch) {
  return updateState(cwd, (state) => {
    const timestamp = nowIso();
    const indexPatch = toJobIndexEntry(jobPatch);
    const existingIndex = state.jobs.findIndex((job) => job.id === indexPatch.id);
    const merged =
      existingIndex === -1
        ? { createdAt: timestamp, updatedAt: timestamp, ...indexPatch }
        : { ...state.jobs[existingIndex], ...indexPatch, updatedAt: timestamp };
    putIndexEntry(state, indexPatch.id, merged, existingIndex);
  });
}

export function createJobFiles(cwd, jobId, fileRecord, indexRecord = fileRecord) {
  return withStateLock(cwd, () => {
    const state = loadStateUnlocked(cwd);
    const timestamp = nowIso();
    putIndexEntry(state, jobId, { createdAt: timestamp, updatedAt: timestamp, ...indexRecord, id: jobId });
    writeJsonAtomic(resolveJobFile(cwd, jobId), fileRecord);
    saveStateUnlocked(cwd, state);
    return fileRecord;
  });
}

function readJobPair(cwd, state, jobId) {
  const existingIndex = state.jobs.findIndex((job) => job.id === jobId);
  const indexRecord = existingIndex === -1 ? null : state.jobs[existingIndex];
  const jobFile = resolveJobFile(cwd, jobId);
  let fileRecord = null;
  if (fs.existsSync(jobFile)) {
    try {
      fileRecord = readJobFile(jobFile);
    } catch {
      fileRecord = null;
    }
  }
  return { existingIndex, indexRecord, jobFile, fileRecord };
}

function resolveEffectiveStatus(indexRecord, fileRecord) {
  const statuses = [indexRecord?.status, fileRecord?.status].filter(Boolean);
  for (const terminal of ["cancelled", "completed", "failed"]) {
    if (statuses.includes(terminal)) {
      return terminal;
    }
  }
  if (statuses.includes("running")) {
    return "running";
  }
  return statuses[0] ?? null;
}

function transitionJobRecord(cwd, jobId, predicate, buildNext) {
  return withStateLock(cwd, () => {
    const state = loadStateUnlocked(cwd);
    const { existingIndex, indexRecord, jobFile, fileRecord } = readJobPair(cwd, state, jobId);

    if (fileRecord && isTerminalStatus(fileRecord.status) && (!indexRecord || !isTerminalStatus(indexRecord.status))) {
      putIndexEntry(state, jobId, { ...(indexRecord ?? {}), ...fileRecord }, existingIndex);
      saveStateUnlocked(cwd, state);
      return { transitioned: false, healed: true, job: fileRecord, status: fileRecord.status };
    }

    const merged = !indexRecord && !fileRecord ? null : { ...(indexRecord ?? {}), ...(fileRecord ?? {}) };
    const effectiveStatus = resolveEffectiveStatus(indexRecord, fileRecord);

    if (!predicate({ indexRecord, fileRecord, merged })) {
      return { transitioned: false, job: merged, status: effectiveStatus };
    }

    const next = buildNext({ indexRecord, fileRecord, merged });
    const nextFile = next.fileRecord;
    putIndexEntry(state, jobId, next.indexRecord, existingIndex);

    writeJsonAtomic(jobFile, nextFile);
    saveStateUnlocked(cwd, state);
    return { transitioned: true, job: nextFile, status: nextFile.status };
  });
}

function bothQueued({ indexRecord, fileRecord }) {
  if (!indexRecord && !fileRecord) {
    return false;
  }
  if (indexRecord && indexRecord.status !== "queued") {
    return false;
  }
  if (fileRecord && fileRecord.status !== "queued") {
    return false;
  }
  return true;
}

function bothActive({ indexRecord, fileRecord }) {
  if (!indexRecord && !fileRecord) {
    return false;
  }
  const active = (status) => status === "queued" || status === "running";
  if (indexRecord && !active(indexRecord.status)) {
    return false;
  }
  if (fileRecord && !active(fileRecord.status)) {
    return false;
  }
  return true;
}

export function publishQueuedWorkerPid(cwd, jobId, workerPid) {
  return transitionJobRecord(
    cwd,
    jobId,
    bothQueued,
    ({ indexRecord, fileRecord, merged }) => {
      const timestamp = nowIso();
      return {
        fileRecord: { ...merged, workerPid, pid: workerPid, updatedAt: timestamp },
        indexRecord: { ...(indexRecord ?? fileRecord), workerPid, pid: workerPid, updatedAt: timestamp }
      };
    }
  );
}

export function claimQueuedJob(cwd, jobId, patch = {}) {
  const result = transitionJobRecord(
    cwd,
    jobId,
    bothQueued,
    ({ indexRecord, fileRecord, merged }) => {
      const timestamp = nowIso();
      const transitionPatch = {
        ...patch,
        executionMode: "background",
        status: "running",
        phase: "starting",
        startedAt: timestamp,
        updatedAt: timestamp
      };
      return {
        fileRecord: { ...merged, ...transitionPatch },
        indexRecord: { ...(indexRecord ?? fileRecord), ...transitionPatch }
      };
    }
  );
  return result.transitioned ? result.job : null;
}

export function cancelQueuedJob(cwd, jobId, beforeCommit = null) {
  return transitionJobRecord(
    cwd,
    jobId,
    bothQueued,
    ({ indexRecord, fileRecord, merged }) => {
      beforeCommit?.(merged);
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
    }
  );
}

export function updateActiveJobProgress(cwd, jobId, patch) {
  return transitionJobRecord(cwd, jobId, bothActive, ({ indexRecord, fileRecord, merged }) => {
    const timestamp = nowIso();
    const progressPatch = { ...patch, updatedAt: timestamp };
    return {
      fileRecord: { ...merged, ...progressPatch },
      indexRecord: { ...(indexRecord ?? fileRecord), ...progressPatch }
    };
  });
}

export function finalizeJobRecord(cwd, jobId, buildFinal) {
  return transitionJobRecord(cwd, jobId, bothActive, buildFinal);
}

function findStaleActiveFileRecord(cwd, entry) {
  if (!isActiveJob(entry) || !entry?.id) {
    return null;
  }
  const jobFile = resolveJobFile(cwd, entry.id);
  if (!fs.existsSync(jobFile)) {
    return null;
  }
  try {
    const fileRecord = readJobFile(jobFile);
    return fileRecord && isTerminalStatus(fileRecord.status) ? fileRecord : null;
  } catch {
    return null;
  }
}

export function listJobs(cwd) {
  const jobs = loadState(cwd).jobs;
  if (!jobs.some((entry) => findStaleActiveFileRecord(cwd, entry) !== null)) {
    return jobs;
  }
  return withStateLock(cwd, () => {
    const state = loadStateUnlocked(cwd);
    let dirty = false;
    state.jobs = state.jobs.map((entry) => {
      const terminalFile = findStaleActiveFileRecord(cwd, entry);
      if (!terminalFile) {
        return entry;
      }
      dirty = true;
      return toJobIndexEntry({ ...entry, ...terminalFile });
    });
    return dirty ? saveStateUnlocked(cwd, state).jobs : state.jobs;
  });
}

export function setConfig(cwd, key, value) {
  return updateState(cwd, (state) => {
    state.config = {
      ...state.config,
      [key]: value
    };
  });
}

export function getConfig(cwd) {
  return loadState(cwd).config;
}

export function writeJobFile(cwd, jobId, payload) {
  ensureStateDir(cwd);
  const jobFile = resolveJobFile(cwd, jobId);
  writeJsonAtomic(jobFile, payload);
  return jobFile;
}

export function readJobFile(jobFile) {
  return JSON.parse(fs.readFileSync(jobFile, "utf8"));
}

export function resolveJobLogFile(cwd, jobId) {
  ensureStateDir(cwd);
  return path.join(resolveJobsDir(cwd), `${jobId}.log`);
}

export function resolveJobFile(cwd, jobId) {
  ensureStateDir(cwd);
  return path.join(resolveJobsDir(cwd), `${jobId}.json`);
}
