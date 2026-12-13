import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";

import { writeJsonAtomic } from "./fs.mjs";
import { withStateLock as withDirLock } from "./state-lock.mjs";
import { resolveWorkspaceRoot } from "./workspace.mjs";

const STATE_VERSION = 1;
const STATE_FILE_NAME = "state.json";
const JOBS_DIR_NAME = "jobs";
export const MAX_JOBS = 50;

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
  const dataDir = env.PLUGIN_DATA || env.AGY_CODEX_DATA_DIR || path.join(os.tmpdir(), "codex-plugin-agy");
  return path.join(dataDir, "state");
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
  fs.mkdirSync(resolveJobsDir(cwd), { recursive: true });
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

export function upsertJob(cwd, jobPatch) {
  return updateState(cwd, (state) => {
    const timestamp = nowIso();
    const existingIndex = state.jobs.findIndex((job) => job.id === jobPatch.id);
    if (existingIndex === -1) {
      state.jobs.unshift({
        createdAt: timestamp,
        updatedAt: timestamp,
        ...jobPatch
      });
      return;
    }
    state.jobs[existingIndex] = {
      ...state.jobs[existingIndex],
      ...jobPatch,
      updatedAt: timestamp
    };
  });
}

export function updateJobIf(cwd, jobId, predicate, patchOrFn) {
  let updated = false;
  updateState(cwd, (state) => {
    const existingIndex = state.jobs.findIndex((job) => job.id === jobId);
    if (existingIndex === -1) {
      return false;
    }
    const current = state.jobs[existingIndex];
    if (!predicate(current)) {
      return false;
    }
    const patch = typeof patchOrFn === "function" ? patchOrFn(current) : patchOrFn;
    state.jobs[existingIndex] = {
      ...current,
      ...patch,
      updatedAt: nowIso()
    };
    updated = true;
    return true;
  });
  return updated;
}

export function claimQueuedJob(cwd, jobId, patch = {}) {
  return withStateLock(cwd, () => {
    const state = loadStateUnlocked(cwd);
    const existingIndex = state.jobs.findIndex((job) => job.id === jobId);
    const indexRecord = existingIndex === -1 ? null : state.jobs[existingIndex];
    const jobFile = resolveJobFile(cwd, jobId);
    let fileRecord = null;
    if (fs.existsSync(jobFile)) {
      try {
        fileRecord = readJobFile(jobFile);
      } catch {
        return null;
      }
    }

    if (!indexRecord && !fileRecord) {
      return null;
    }
    if ((indexRecord && indexRecord.status !== "queued") || (fileRecord && fileRecord.status !== "queued")) {
      return null;
    }

    const timestamp = nowIso();
    const base = { ...(indexRecord ?? {}), ...(fileRecord ?? {}) };
    const claimed = {
      ...base,
      ...patch,
      executionMode: "background",
      status: "running",
      phase: "starting",
      startedAt: timestamp,
      updatedAt: timestamp
    };

    if (existingIndex === -1) {
      state.jobs.unshift(claimed);
    } else {
      state.jobs[existingIndex] = { ...indexRecord, ...patch, executionMode: "background", status: "running", phase: "starting", startedAt: timestamp, updatedAt: timestamp };
    }
    writeJsonAtomic(jobFile, claimed);
    saveStateUnlocked(cwd, state);
    return claimed;
  });
}

export function cancelQueuedJob(cwd, jobId) {
  return withStateLock(cwd, () => {
    const state = loadStateUnlocked(cwd);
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

    const latest = { ...(indexRecord ?? {}), ...(fileRecord ?? {}) };
    if (!indexRecord && !fileRecord) {
      return { transitioned: false, job: null, previousWorkerPid: null };
    }
    if (latest.status !== "queued") {
      return { transitioned: false, job: latest, previousWorkerPid: latest.workerPid ?? latest.pid ?? null };
    }

    const previousWorkerPid = latest.workerPid ?? latest.pid ?? null;
    const completedAt = nowIso();
    const cancelledRecord = {
      ...latest,
      status: "cancelled",
      phase: "cancelled",
      workerPid: null,
      pid: null,
      errorMessage: "Cancelled by user.",
      completedAt,
      cancelledAt: completedAt,
      updatedAt: completedAt
    };

    if (existingIndex === -1) {
      state.jobs.unshift(cancelledRecord);
    } else {
      state.jobs[existingIndex] = {
        ...indexRecord,
        status: "cancelled",
        phase: "cancelled",
        workerPid: null,
        pid: null,
        errorMessage: "Cancelled by user.",
        completedAt,
        updatedAt: completedAt
      };
    }

    writeJsonAtomic(jobFile, cancelledRecord);
    saveStateUnlocked(cwd, state);
    return { transitioned: true, job: cancelledRecord, previousWorkerPid };
  });
}

export function listJobs(cwd) {
  return loadState(cwd).jobs;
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
