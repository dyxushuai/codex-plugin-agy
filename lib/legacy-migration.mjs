import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";

import { ensurePrivateDir, readJsonObjectFile, readTrustedRegularFile, verifyTrustedDir, writePrivateBytesAtomic } from "./fs.mjs";
import { isValidSandboxMode } from "./sandbox.mjs";

export const LEGACY_MIGRATION_MARKER = ".legacy-migrated";
const TERMINAL_STATUSES = new Set(["cancelled", "completed", "failed"]);
const INDEX_OMIT_KEYS = new Set(["request", "result", "rendered"]);

export function resolveLegacyStateDirFor(targetStateDir, tmpRoot = os.tmpdir()) {
  const legacyParent = path.join(tmpRoot, "codex-plugin-agy");
  return {
    legacyParent,
    legacyStateDir: path.join(legacyParent, "state", path.basename(targetStateDir))
  };
}

export function isSafeJobId(id) {
  return typeof id === "string" && /^[a-zA-Z0-9._-]+$/.test(id) && id !== "." && id !== ".." && !id.includes("..");
}

function isActiveStatus(status) {
  return status === "queued" || status === "running";
}

function sanitizeLegacyConfig(rawConfig) {
  return {
    stopReviewGate: Boolean(rawConfig?.stopReviewGate),
    sandboxMode: isValidSandboxMode(rawConfig?.sandboxMode) ? rawConfig.sandboxMode : "auto"
  };
}

export function validatePersistedState(parsed, filePath, expectedVersion = 1) {
  const bad = (reason) => new Error(`Invalid state file "${filePath}": ${reason}`);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw bad("expected a JSON object.");
  if (parsed.version !== expectedVersion) throw bad(`unsupported version ${String(parsed.version)}.`);
  if (!parsed.config || typeof parsed.config !== "object" || Array.isArray(parsed.config)) throw bad("config must be a JSON object.");
  if (typeof parsed.config.stopReviewGate !== "boolean") throw bad("config.stopReviewGate must be a boolean.");
  if (Object.hasOwn(parsed.config, "sandboxMode") && (typeof parsed.config.sandboxMode !== "string" || !isValidSandboxMode(parsed.config.sandboxMode))) {
    throw bad("invalid config.sandboxMode.");
  }
  if (!Array.isArray(parsed.jobs) || parsed.jobs.some((job) => !job || typeof job !== "object" || Array.isArray(job) || !isSafeJobId(job.id))) {
    throw bad("jobs must be an array of job objects with safe ids.");
  }
  return {
    ...parsed,
    version: expectedVersion,
    config: { stopReviewGate: parsed.config.stopReviewGate, sandboxMode: parsed.config.sandboxMode ?? "auto" },
    jobs: parsed.jobs
  };
}

function rebaseMigratedJob(job, targetJobsDir, hasLogFile, isIndex = false) {
  if (!job || typeof job !== "object" || Array.isArray(job) || !isSafeJobId(job.id)) {
    return null;
  }
  const rebased = { ...job };
  rebased.logFile = hasLogFile ? path.join(targetJobsDir, `${job.id}.log`) : null;
  if (isActiveStatus(rebased.status)) {
    rebased.migratedFromLegacy = true;
  } else {
    delete rebased.migratedFromLegacy;
  }
  if (!isIndex) {
    return rebased;
  }
  return Object.fromEntries(Object.entries(rebased).filter(([key]) => !INDEX_OMIT_KEYS.has(key)));
}

function tryReadTrustedSource(filePath) {
  try {
    return readTrustedRegularFile(filePath, { rejectGroupWorldWritable: true });
  } catch {
    return null;
  }
}

function copyMissingEntries(srcDir, dstDir, filterFn, transformBytes = null) {
  let dirTrusted = false;
  try {
    dirTrusted = verifyTrustedDir(srcDir, { verifyOwner: true, rejectGroupWorldWritable: true });
  } catch {
    return [];
  }
  if (!dirTrusted) {
    return [];
  }
  ensurePrivateDir(dstDir, { verifyOwner: true });
  const copied = [];
  for (const name of fs.readdirSync(srcDir)) {
    if (!filterFn(name)) {
      continue;
    }
    const dstPath = path.join(dstDir, name);
    if (fs.existsSync(dstPath)) {
      copied.push(name);
      continue;
    }
    const rawBytes = tryReadTrustedSource(path.join(srcDir, name));
    if (rawBytes === null) {
      continue;
    }
    const outputBytes = transformBytes ? transformBytes(name, rawBytes) : rawBytes;
    if (outputBytes === null) {
      continue;
    }
    // Destination write failures intentionally propagate so migration does not mark completion on partial writes.
    writePrivateBytesAtomic(dstPath, outputBytes);
    copied.push(name);
  }
  return copied;
}

export function migrateLegacyWorkspaceState({
  legacyParent,
  legacyStateDir,
  targetParent,
  targetStateRoot,
  targetStateDir,
  onWarning = null
}) {
  const markerPath = path.join(targetStateDir, LEGACY_MIGRATION_MARKER);
  if (fs.existsSync(markerPath)) {
    return { migrated: false, reason: "already-migrated" };
  }
  if (!fs.existsSync(legacyStateDir) && !fs.existsSync(legacyParent)) {
    return { migrated: false, reason: "absent" };
  }
  const warnUntrusted = () => {
    const msg = `[codex] Skipping untrusted legacy state at ${legacyStateDir}; run /codex:setup to verify stopReviewGate and sandboxMode.`;
    if (onWarning) onWarning(msg);
    else process.stderr.write(`${msg}\n`);
  };

  try {
    const ok =
      verifyTrustedDir(legacyParent, { verifyOwner: true, rejectGroupWorldWritable: true }) &&
      verifyTrustedDir(path.dirname(legacyStateDir), { verifyOwner: true, rejectGroupWorldWritable: true }) &&
      verifyTrustedDir(legacyStateDir, { verifyOwner: true, rejectGroupWorldWritable: true });
    if (!ok) {
      return { migrated: false, reason: "absent" };
    }
  } catch {
    warnUntrusted();
    return { migrated: false, untrusted: true };
  }

  const legacyStateFile = path.join(legacyStateDir, "state.json");
  if (!fs.existsSync(legacyStateFile)) {
    return { migrated: false, reason: "no-state-file" };
  }
  const stateBytes = tryReadTrustedSource(legacyStateFile);
  if (stateBytes === null) {
    warnUntrusted();
    return { migrated: false, untrusted: true };
  }
  let legacyParsed;
  try {
    legacyParsed = JSON.parse(stateBytes.toString("utf8"));
  } catch {
    legacyParsed = null;
  }
  if (!legacyParsed || typeof legacyParsed !== "object" || Array.isArray(legacyParsed)) {
    warnUntrusted();
    return { migrated: false, untrusted: true };
  }

  if (targetParent) ensurePrivateDir(targetParent, { verifyOwner: true });
  ensurePrivateDir(targetStateRoot, { verifyOwner: true });
  ensurePrivateDir(targetStateDir, { verifyOwner: true });
  const dstStateFile = path.join(targetStateDir, "state.json");
  const existingDest = fs.existsSync(dstStateFile) ? validatePersistedState(readJsonObjectFile(dstStateFile), dstStateFile) : null;
  const targetJobsDir = path.join(targetStateDir, "jobs");
  ensurePrivateDir(targetJobsDir, { verifyOwner: true });

  const copiedLogs = copyMissingEntries(
    path.join(legacyStateDir, "jobs"),
    targetJobsDir,
    (name) => name.endsWith(".log") && isSafeJobId(name.slice(0, -4))
  );
  const migratedLogIds = new Set(copiedLogs.map((name) => name.slice(0, -4)));

  copyMissingEntries(
    path.join(legacyStateDir, "jobs"),
    targetJobsDir,
    (name) => name.endsWith(".json") && isSafeJobId(name.slice(0, -5)),
    (name, rawBytes) => {
      const id = name.slice(0, -5);
      let parsedJob;
      try {
        parsedJob = JSON.parse(rawBytes.toString("utf8"));
      } catch {
        return null;
      }
      const hasLog = migratedLogIds.has(id) || fs.existsSync(path.join(targetJobsDir, `${id}.log`));
      const rebased = rebaseMigratedJob({ ...parsedJob, id }, targetJobsDir, hasLog, false);
      return rebased ? `${JSON.stringify(rebased, null, 2)}\n` : null;
    }
  );

  const dstActiveSession = path.join(targetStateDir, "active-session.json");
  if (!fs.existsSync(dstActiveSession)) {
    const activeBytes = fs.existsSync(path.join(legacyStateDir, "active-session.json"))
      ? tryReadTrustedSource(path.join(legacyStateDir, "active-session.json"))
      : null;
    if (activeBytes !== null) {
      writePrivateBytesAtomic(dstActiveSession, activeBytes);
    }
  }
  copyMissingEntries(path.join(legacyStateDir, "sessions"), path.join(targetStateDir, "sessions"), (n) => n.endsWith(".json"));

  const destJobs = Array.isArray(existingDest?.jobs) ? [...existingDest.jobs] : [];
  const seenIds = new Set(destJobs.map((job) => job?.id).filter(Boolean));
  for (const legacyJob of Array.isArray(legacyParsed.jobs) ? legacyParsed.jobs : []) {
    if (!legacyJob?.id || seenIds.has(legacyJob.id)) continue;
    const hasLog = isSafeJobId(legacyJob.id) && (migratedLogIds.has(legacyJob.id) || fs.existsSync(path.join(targetJobsDir, `${legacyJob.id}.log`)));
    const rebased = rebaseMigratedJob(legacyJob, targetJobsDir, hasLog, true);
    if (rebased) {
      seenIds.add(rebased.id);
      destJobs.push(rebased);
    }
  }
  const mergedState = {
    version: 1,
    config: existingDest?.config && typeof existingDest.config === "object"
      ? sanitizeLegacyConfig(existingDest.config)
      : sanitizeLegacyConfig(legacyParsed.config),
    jobs: destJobs
  };
  writePrivateBytesAtomic(dstStateFile, `${JSON.stringify(mergedState, null, 2)}\n`);
  writePrivateBytesAtomic(markerPath, `${JSON.stringify({ migratedAt: new Date().toISOString() })}\n`);
  return { migrated: true };
}

export function reconcileLegacyActiveJob(targetStateDir, entry, { commit = false, tmpRoot = os.tmpdir() } = {}) {
  if (!entry?.migratedFromLegacy || !isSafeJobId(entry?.id)) {
    return null;
  }
  const { legacyParent, legacyStateDir } = resolveLegacyStateDirFor(targetStateDir, tmpRoot);
  const legacyJobsDir = path.join(legacyStateDir, "jobs");
  try {
    const trusted =
      verifyTrustedDir(legacyParent, { verifyOwner: true, rejectGroupWorldWritable: true }) &&
      verifyTrustedDir(path.dirname(legacyStateDir), { verifyOwner: true, rejectGroupWorldWritable: true }) &&
      verifyTrustedDir(legacyStateDir, { verifyOwner: true, rejectGroupWorldWritable: true }) &&
      verifyTrustedDir(legacyJobsDir, { verifyOwner: true, rejectGroupWorldWritable: true });
    if (!trusted) return null;
  } catch {
    return null;
  }
  const legacyJobFile = path.join(legacyJobsDir, `${entry.id}.json`);
  if (!fs.existsSync(legacyJobFile)) return null;
  const rawBytes = tryReadTrustedSource(legacyJobFile);
  if (rawBytes === null) return null;
  let parsed;
  try {
    parsed = JSON.parse(rawBytes.toString("utf8"));
  } catch {
    return null;
  }
  if (!parsed || !TERMINAL_STATUSES.has(parsed.status)) {
    return null;
  }
  const targetJobsDir = path.join(targetStateDir, "jobs");
  const targetLogFile = path.join(targetJobsDir, `${entry.id}.log`);
  const legacyLogFile = path.join(legacyJobsDir, `${entry.id}.log`);
  let hasTargetLog = fs.existsSync(targetLogFile);
  if (commit) {
    ensurePrivateDir(targetJobsDir, { verifyOwner: true });
    if (fs.existsSync(legacyLogFile)) {
      const logBytes = tryReadTrustedSource(legacyLogFile);
      if (logBytes !== null) {
        writePrivateBytesAtomic(targetLogFile, logBytes);
        hasTargetLog = true;
      }
    }
  } else if (!hasTargetLog && fs.existsSync(legacyLogFile)) {
    hasTargetLog = tryReadTrustedSource(legacyLogFile) !== null;
  }
  const rebased = rebaseMigratedJob({ ...parsed, id: entry.id }, targetJobsDir, hasTargetLog, false);
  if (commit && rebased) {
    writePrivateBytesAtomic(path.join(targetJobsDir, `${entry.id}.json`), `${JSON.stringify(rebased, null, 2)}\n`);
  }
  return rebased;
}
