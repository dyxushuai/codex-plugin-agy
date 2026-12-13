import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";

import { writeJsonAtomic } from "./fs.mjs";
import { resolveWorkspaceRoot } from "./workspace.mjs";

const STATE_VERSION = 1;
const STATE_FILE_NAME = "state.json";
const LOCK_FILE_NAME = ".state.lock";
const JOBS_DIR_NAME = "jobs";
const LOCK_SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));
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

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code !== "ESRCH";
  }
}

function tryPublishLockFile(lockPath, payloadText, token) {
  const tmpPath = `${lockPath}.${token}.tmp`;
  fs.writeFileSync(tmpPath, payloadText, "utf8");
  try {
    fs.linkSync(tmpPath, lockPath);
    return true;
  } catch (error) {
    if (error?.code === "EEXIST") {
      return false;
    }
    if (error?.code !== "EPERM" && error?.code !== "EXDEV") {
      throw error;
    }
    // Fallback for filesystems without hardlink support.
    try {
      const fd = fs.openSync(lockPath, "wx");
      try {
        fs.writeFileSync(fd, payloadText, "utf8");
      } finally {
        fs.closeSync(fd);
      }
      return true;
    } catch (wxError) {
      if (wxError?.code === "EEXIST") {
        return false;
      }
      throw wxError;
    }
  } finally {
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // Temp file already cleaned up.
    }
  }
}

function tryReclaimStaleLock(lockPath, staleMs, token) {
  const reclaimPath = `${lockPath}.reclaim`;
  const reclaimPayload = JSON.stringify({ pid: process.pid, createdAt: Date.now(), token });

  try {
    const fd = fs.openSync(reclaimPath, "wx");
    try {
      fs.writeFileSync(fd, reclaimPayload, "utf8");
    } finally {
      fs.closeSync(fd);
    }
  } catch (error) {
    if (error?.code === "EEXIST") {
      try {
        const reclaimStat = fs.statSync(reclaimPath);
        if (Date.now() - reclaimStat.mtimeMs > staleMs) {
          fs.unlinkSync(reclaimPath);
        }
      } catch {
        // Ignore concurrent reclaim cleanup.
      }
      return false;
    }
    throw error;
  }

  try {
    if (!fs.existsSync(lockPath)) {
      return true;
    }
    const lockStat = fs.statSync(lockPath);
    const raw = fs.readFileSync(lockPath, "utf8").trim();
    let shouldReclaim = false;
    if (!raw) {
      shouldReclaim = Date.now() - lockStat.mtimeMs > staleMs;
    } else {
      try {
        const meta = JSON.parse(raw);
        if (Number.isFinite(meta?.createdAt)) {
          shouldReclaim = Date.now() - meta.createdAt > staleMs && !isPidAlive(meta.pid);
        } else {
          shouldReclaim = Date.now() - lockStat.mtimeMs > staleMs;
        }
      } catch {
        shouldReclaim = Date.now() - lockStat.mtimeMs > staleMs;
      }
    }

    if (shouldReclaim) {
      fs.unlinkSync(lockPath);
      return true;
    }
    return false;
  } catch {
    return false;
  } finally {
    try {
      const reclaimMeta = JSON.parse(fs.readFileSync(reclaimPath, "utf8"));
      if (reclaimMeta?.token === token) {
        fs.unlinkSync(reclaimPath);
      }
    } catch {
      // Reclaim lock already removed.
    }
  }
}

export function withStateLock(cwd, fn, { timeoutMs = 5000, staleMs = 15000 } = {}) {
  ensureStateDir(cwd);
  const lockPath = path.join(resolveStateDir(cwd), LOCK_FILE_NAME);
  const token = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const deadline = Date.now() + timeoutMs;

  while (true) {
    const payloadText = JSON.stringify({ pid: process.pid, createdAt: Date.now(), token });
    if (tryPublishLockFile(lockPath, payloadText, token)) {
      break;
    }

    if (tryReclaimStaleLock(lockPath, staleMs, token)) {
      continue;
    }

    if (Date.now() >= deadline) {
      throw new Error(`Timed out waiting for state lock: ${lockPath}`);
    }
    Atomics.wait(LOCK_SLEEP_BUF, 0, 0, 10);
  }

  try {
    return fn();
  } finally {
    try {
      const meta = JSON.parse(fs.readFileSync(lockPath, "utf8"));
      if (meta?.token === token) {
        fs.unlinkSync(lockPath);
      }
    } catch {
      // Lock file already removed.
    }
  }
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
