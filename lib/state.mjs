import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";

import { ensurePrivateDir, readJsonObjectFile, verifyTrustedDir, writeJsonAtomic } from "./fs.mjs";
import { captureProcessIdentity, reconcileAbandonedActiveJob } from "./job-reconcile.mjs";
import {
  isSafeJobId,
  LEGACY_MIGRATION_MARKER,
  migrateLegacyWorkspaceState,
  reconcileLegacyActiveJob,
  resolveLegacyStateDirFor,
  validatePersistedState
} from "./legacy-migration.mjs";
import { withStateLock as withDirLock } from "./state-lock.mjs";
import { resolveWorkspaceRoot } from "./workspace.mjs";

const STATE_VERSION = 1;
const STATE_FILE_NAME = "state.json";
const JOBS_DIR_NAME = "jobs";
const TERMINAL_STATUSES = new Set(["cancelled", "completed", "failed"]);
const INDEX_OMIT_KEYS = new Set(["request", "result", "rendered"]);
export const MAX_JOBS = 50;

const isTerminalStatus = (status) => TERMINAL_STATUSES.has(status);
const nowIso = () => new Date().toISOString();
const toJobIndexEntry = (record) => (!record || typeof record !== "object"
  ? record
  : Object.fromEntries(Object.entries(record).filter(([key]) => !INDEX_OMIT_KEYS.has(key))));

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

export function resolveFallbackParent(env = process.env) {
  if (env.PLUGIN_DATA || env.AGY_CODEX_DATA_DIR) {
    return null;
  }
  const userTag =
    typeof process.getuid === "function"
      ? `uid-${process.getuid()}`
      : String(os.userInfo().username || "user").replace(/[^a-zA-Z0-9._-]+/g, "-") || "user";
  return path.join(os.tmpdir(), `codex-plugin-agy-${userTag}`);
}

export function resolveStateRoot(env = process.env) {
  const explicitDir = env.PLUGIN_DATA || env.AGY_CODEX_DATA_DIR;
  return path.join(explicitDir ? path.resolve(explicitDir) : resolveFallbackParent(env), "state");
}

export function resolveAbsoluteStateEnv(env = process.env) {
  return {
    ...(env.PLUGIN_DATA ? { PLUGIN_DATA: path.resolve(env.PLUGIN_DATA) } : {}),
    ...(env.AGY_CODEX_DATA_DIR ? { AGY_CODEX_DATA_DIR: path.resolve(env.AGY_CODEX_DATA_DIR) } : {})
  };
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

export function resolveJobsDir(cwd, env = process.env) {
  return path.join(resolveStateDir(cwd, env), JOBS_DIR_NAME);
}

export function assertTrustedStatePaths(cwd, env = process.env) {
  const fallbackParent = resolveFallbackParent(env);
  if (fallbackParent) {
    verifyTrustedDir(fallbackParent, { verifyOwner: true });
  }
  verifyTrustedDir(resolveStateRoot(env), { verifyOwner: true });
  verifyTrustedDir(resolveStateDir(cwd, env), { verifyOwner: true });
}

export function ensureStateDir(cwd, env = process.env) {
  const fallbackParent = resolveFallbackParent(env);
  if (fallbackParent) {
    ensurePrivateDir(fallbackParent, { verifyOwner: true });
  }
  ensurePrivateDir(resolveStateRoot(env), { verifyOwner: true });
  ensurePrivateDir(resolveStateDir(cwd, env), { verifyOwner: true });
  ensurePrivateDir(resolveJobsDir(cwd, env), { verifyOwner: true });
}

function needsLegacyMigration(cwd, env = process.env) {
  const fallbackParent = resolveFallbackParent(env);
  if (!fallbackParent) {
    return false;
  }
  const stateDir = resolveStateDir(cwd, env);
  if (fs.existsSync(path.join(stateDir, LEGACY_MIGRATION_MARKER))) {
    return false;
  }
  const { legacyParent, legacyStateDir } = resolveLegacyStateDirFor(stateDir);
  return fs.existsSync(legacyStateDir) || fs.existsSync(legacyParent);
}

function runLegacyMigrationInLock(cwd, env = process.env) {
  const fallbackParent = resolveFallbackParent(env);
  if (!fallbackParent) {
    return;
  }
  const stateDir = resolveStateDir(cwd, env);
  const { legacyParent, legacyStateDir } = resolveLegacyStateDirFor(stateDir);
  migrateLegacyWorkspaceState({
    legacyParent,
    legacyStateDir,
    targetParent: fallbackParent,
    targetStateRoot: resolveStateRoot(env),
    targetStateDir: stateDir
  });
}

export function withStateLock(cwd, fn, options = {}) {
  const migrate = needsLegacyMigration(cwd);
  ensureStateDir(cwd);
  return withDirLock(
    resolveStateDir(cwd),
    () => {
      if (migrate) {
        runLegacyMigrationInLock(cwd);
      }
      return fn();
    },
    options
  );
}

function loadStateUnlocked(cwd) {
  assertTrustedStatePaths(cwd);
  const stateFile = resolveStateFile(cwd);
  if (!fs.existsSync(stateFile)) {
    return defaultState();
  }

  return validatePersistedState(readJsonObjectFile(stateFile), stateFile, STATE_VERSION);
}

export function loadState(cwd) {
  assertTrustedStatePaths(cwd);
  if (needsLegacyMigration(cwd)) {
    return withStateLock(cwd, () => loadStateUnlocked(cwd));
  }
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

  writeJsonAtomic(resolveStateFile(cwd), nextState);
  const jobsDir = resolveJobsDir(cwd);
  for (const job of evicted) {
    if (!isSafeJobId(job?.id)) continue;
    for (const candidate of [path.join(jobsDir, `${job.id}.json`), path.join(jobsDir, `${job.id}.log`)]) {
      if (path.dirname(candidate) === jobsDir) removeFileIfExists(candidate);
    }
  }
  return nextState;
}

export function saveState(cwd, state) {
  return withStateLock(cwd, () => {
    loadStateUnlocked(cwd);
    return saveStateUnlocked(cwd, state);
  });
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
  if (existingIndex === -1) state.jobs.unshift(projected);
  else state.jobs[existingIndex] = projected;
}

export function upsertJob(cwd, jobPatch) {
  return updateState(cwd, (state) => {
    const timestamp = nowIso();
    const indexPatch = toJobIndexEntry(jobPatch);
    const existingIndex = state.jobs.findIndex((job) => job.id === indexPatch.id);
    const merged = existingIndex === -1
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
    try { fileRecord = readJobFile(jobFile); } catch { fileRecord = null; }
  }
  return { existingIndex, indexRecord, jobFile, fileRecord };
}

function resolveEffectiveStatus(indexRecord, fileRecord) {
  const statuses = [indexRecord?.status, fileRecord?.status].filter(Boolean);
  for (const terminal of TERMINAL_STATUSES) {
    if (statuses.includes(terminal)) return terminal;
  }
  return statuses.includes("running") ? "running" : (statuses[0] ?? null);
}

function transitionJobRecord(cwd, jobId, predicate, buildNext) {
  return withStateLock(cwd, () => {
    const state = loadStateUnlocked(cwd);
    const stateDir = resolveStateDir(cwd);
    let { existingIndex, indexRecord, jobFile, fileRecord } = readJobPair(cwd, state, jobId);
    if (indexRecord?.migratedFromLegacy && (!fileRecord || !isTerminalStatus(fileRecord.status))) {
      fileRecord = reconcileLegacyActiveJob(stateDir, indexRecord, { commit: true }) ?? fileRecord;
    }
    if (!fileRecord || !isTerminalStatus(fileRecord.status)) {
      fileRecord = reconcileAbandonedActiveJob(stateDir, indexRecord ?? fileRecord, fileRecord, { commit: true }) ?? fileRecord;
    }
    if (fileRecord && isTerminalStatus(fileRecord.status) && (!indexRecord || !isTerminalStatus(indexRecord.status))) {
      putIndexEntry(state, jobId, { ...(indexRecord ?? {}), ...fileRecord }, existingIndex);
      saveStateUnlocked(cwd, state);
      return { transitioned: false, healed: true, job: fileRecord, status: fileRecord.status };
    }
    const merged = !indexRecord && !fileRecord ? null : { ...(indexRecord ?? {}), ...(fileRecord ?? {}) };
    if (!predicate({ indexRecord, fileRecord, merged })) {
      return { transitioned: false, job: merged, status: resolveEffectiveStatus(indexRecord, fileRecord) };
    }
    const next = buildNext({ indexRecord, fileRecord, merged });
    putIndexEntry(state, jobId, next.indexRecord, existingIndex);
    writeJsonAtomic(jobFile, next.fileRecord);
    saveStateUnlocked(cwd, state);
    return { transitioned: true, job: next.fileRecord, status: next.fileRecord.status };
  });
}

function bothQueued({ indexRecord, fileRecord }) {
  return Boolean(indexRecord || fileRecord) && (!indexRecord || indexRecord.status === "queued") && (!fileRecord || fileRecord.status === "queued");
}

function bothActive({ indexRecord, fileRecord }) {
  return Boolean(indexRecord || fileRecord) && (!indexRecord || isActiveJob(indexRecord)) && (!fileRecord || isActiveJob(fileRecord));
}

function patchBoth(indexRecord, fileRecord, merged, patch, extraFile = {}) {
  return {
    fileRecord: { ...merged, ...patch, ...extraFile },
    indexRecord: { ...(indexRecord ?? fileRecord), ...patch }
  };
}

export function publishQueuedWorkerPid(cwd, jobId, workerPid, owner = null) {
  return transitionJobRecord(cwd, jobId, bothQueued, ({ indexRecord, fileRecord, merged }) =>
    patchBoth(indexRecord, fileRecord, merged, { workerPid, pid: workerPid, ...(owner ? { owner } : {}), updatedAt: nowIso() })
  );
}

export function claimQueuedJob(cwd, jobId, patch = {}) {
  const res = transitionJobRecord(cwd, jobId, bothQueued, ({ indexRecord, fileRecord, merged }) => {
    const ts = nowIso();
    return patchBoth(indexRecord, fileRecord, merged, {
      ...patch,
      owner: captureProcessIdentity(process.pid, "worker"),
      executionMode: "background",
      status: "running",
      phase: "starting",
      startedAt: ts,
      updatedAt: ts
    });
  });
  return res.transitioned ? res.job : null;
}

export function cancelQueuedJob(cwd, jobId, beforeCommit = null) {
  return transitionJobRecord(cwd, jobId, bothQueued, ({ indexRecord, fileRecord, merged }) => {
    beforeCommit?.(merged);
    const ts = nowIso();
    return patchBoth(indexRecord, fileRecord, merged, {
      status: "cancelled", phase: "cancelled", workerPid: null, pid: null, errorMessage: "Cancelled by user.", completedAt: ts, updatedAt: ts
    }, { cancelledAt: ts });
  });
}

export function updateActiveJobProgress(cwd, jobId, patch) {
  return transitionJobRecord(cwd, jobId, bothActive, ({ indexRecord, fileRecord, merged }) => {
    const resolved = typeof patch === "function" ? patch(merged) : patch;
    return patchBoth(indexRecord, fileRecord, merged, { ...resolved, updatedAt: nowIso() });
  });
}

export function finalizeJobRecord(cwd, jobId, buildFinal) {
  return transitionJobRecord(cwd, jobId, bothActive, buildFinal);
}

function findStaleActiveFileRecord(cwd, entry, commit = false) {
  if (!isActiveJob(entry) || !entry?.id) return null;
  const stateDir = resolveStateDir(cwd);
  const jobFile = resolveJobFile(cwd, entry.id);
  let fileRecord = null;
  if (fs.existsSync(jobFile)) {
    try { fileRecord = readJobFile(jobFile); } catch { fileRecord = null; }
  }
  if (fileRecord && isTerminalStatus(fileRecord.status)) return fileRecord;
  const legacy = entry.migratedFromLegacy ? reconcileLegacyActiveJob(stateDir, entry, { commit }) : null;
  return legacy ?? reconcileAbandonedActiveJob(stateDir, entry, fileRecord, { commit });
}

export function listJobs(cwd) {
  const jobs = loadState(cwd).jobs;
  if (!jobs.some((entry) => findStaleActiveFileRecord(cwd, entry, false) !== null)) {
    return jobs;
  }
  return withStateLock(cwd, () => {
    const state = loadStateUnlocked(cwd);
    let dirty = false;
    state.jobs = state.jobs.map((entry) => {
      const terminalFile = findStaleActiveFileRecord(cwd, entry, true);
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

function assertSafeJobId(jobId) {
  if (!isSafeJobId(jobId)) throw new Error(`Invalid job id "${jobId}".`);
}

export function resolveJobLogFile(cwd, jobId) {
  assertSafeJobId(jobId);
  ensureStateDir(cwd);
  return path.join(resolveJobsDir(cwd), `${jobId}.log`);
}

export function resolveJobFile(cwd, jobId) {
  assertSafeJobId(jobId);
  ensureStateDir(cwd);
  return path.join(resolveJobsDir(cwd), `${jobId}.json`);
}
