import fs from "node:fs";
import path from "node:path";
import process from "node:process";

const LOCK_FILE_NAME = ".state.lock";
const RECLAIM_PREFIX = ".state.lock.reclaim.";
const LOCK_SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));

export function isPidAlive(pid) {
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

function tryPublishLockFile(targetPath, payloadText, token) {
  const tmpPath = `${targetPath}.${token}.tmp`;
  fs.writeFileSync(tmpPath, payloadText, "utf8");
  try {
    fs.linkSync(tmpPath, targetPath);
    return true;
  } catch (error) {
    if (error?.code === "EEXIST") {
      return false;
    }
    if (error?.code !== "EPERM" && error?.code !== "EXDEV") {
      throw error;
    }
    try {
      const fd = fs.openSync(targetPath, "wx");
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

function inspectLockEntry(targetPath, staleMs) {
  const stat = fs.statSync(targetPath);
  const raw = fs.readFileSync(targetPath, "utf8").trim();
  if (!raw) {
    const expired = Date.now() - stat.mtimeMs > staleMs;
    return {
      stale: expired,
      expired,
      key: `ino-${stat.ino}`,
      token: null,
      ino: stat.ino
    };
  }
  try {
    const meta = JSON.parse(raw);
    const createdAt = Number(meta?.createdAt);
    const token = typeof meta?.token === "string" && meta.token ? meta.token : null;
    if (Number.isFinite(createdAt)) {
      const hasValidPid = Number.isInteger(meta?.pid) && meta.pid > 0;
      const expired = Date.now() - createdAt > staleMs;
      return {
        stale: hasValidPid ? !isPidAlive(meta.pid) : expired,
        expired,
        key: token ? `tok-${token}` : `ino-${stat.ino}`,
        token,
        ino: stat.ino
      };
    }
  } catch {
    // Fall through to age-based check for corrupt lock metadata.
  }
  const expired = Date.now() - stat.mtimeMs > staleMs;
  return {
    stale: expired,
    expired,
    key: `ino-${stat.ino}`,
    token: null,
    ino: stat.ino
  };
}

function findLatestReclaimGen(stateDir, keyPrefix) {
  let maxGen = -1;
  try {
    for (const name of fs.readdirSync(stateDir)) {
      if (!name.startsWith(keyPrefix)) {
        continue;
      }
      const suffix = name.slice(keyPrefix.length);
      if (/^\d+$/.test(suffix)) {
        const gen = Number.parseInt(suffix, 10);
        if (gen > maxGen) {
          maxGen = gen;
        }
      }
    }
  } catch {
    return -1;
  }
  return maxGen;
}

function tryReclaimStaleLock(lockPath, staleMs, token, reclaimPrefix = RECLAIM_PREFIX) {
  let observed;
  try {
    observed = inspectLockEntry(lockPath, staleMs);
  } catch {
    return !fs.existsSync(lockPath);
  }
  if (!observed.stale) {
    return false;
  }

  const stateDir = path.dirname(lockPath);
  const keyPrefix = `${reclaimPrefix}${observed.key}.gen`;
  const maxGen = findLatestReclaimGen(stateDir, keyPrefix);
  if (maxGen >= 0) {
    try {
      const latestGuard = inspectLockEntry(path.join(stateDir, `${keyPrefix}${maxGen}`), staleMs);
      if (!latestGuard.stale) {
        return false;
      }
    } catch {
      return false;
    }
  }

  const nextGenPath = path.join(stateDir, `${keyPrefix}${maxGen + 1}`);
  const reclaimPayload = JSON.stringify({ pid: process.pid, createdAt: Date.now(), token });
  if (!tryPublishLockFile(nextGenPath, reclaimPayload, token)) {
    return false;
  }

  try {
    if (!fs.existsSync(lockPath)) {
      return true;
    }
    const current = inspectLockEntry(lockPath, staleMs);
    const sameIdentity = observed.token ? current.token === observed.token : current.ino === observed.ino;
    if (sameIdentity && current.stale) {
      fs.unlinkSync(lockPath);
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

function sweepStaleReclaimGuards(stateDir, staleMs, reclaimPrefix = RECLAIM_PREFIX) {
  try {
    for (const name of fs.readdirSync(stateDir)) {
      if (!name.startsWith(reclaimPrefix)) {
        continue;
      }
      const guardPath = path.join(stateDir, name);
      try {
        const entry = inspectLockEntry(guardPath, staleMs);
        if (entry.stale || entry.expired) {
          fs.unlinkSync(guardPath);
        }
      } catch {
        // Ignore concurrent or already-removed guard files.
      }
    }
  } catch {
    // Ignore unreadable directory during sweep.
  }
}

function releaseLock(lockPath, token) {
  try {
    const meta = JSON.parse(fs.readFileSync(lockPath, "utf8"));
    if (meta?.token === token) {
      fs.unlinkSync(lockPath);
    }
  } catch {
    // Lock file already removed.
  }
}

export function withStateLock(stateDir, fn, { lockName = LOCK_FILE_NAME, timeoutMs = 5000, staleMs = 15000 } = {}) {
  const lockPath = path.join(stateDir, lockName);
  const reclaimPrefix = `${lockName}.reclaim.`;
  const token = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const deadline = Date.now() + timeoutMs;

  while (true) {
    const payloadText = JSON.stringify({ pid: process.pid, createdAt: Date.now(), token });
    if (tryPublishLockFile(lockPath, payloadText, token)) {
      break;
    }

    if (tryReclaimStaleLock(lockPath, staleMs, token, reclaimPrefix)) {
      continue;
    }

    if (Date.now() >= deadline) {
      throw new Error(`Timed out waiting for state lock: ${lockPath}`);
    }
    Atomics.wait(LOCK_SLEEP_BUF, 0, 0, 10);
  }

  try {
    sweepStaleReclaimGuards(stateDir, staleMs, reclaimPrefix);
    return fn();
  } finally {
    releaseLock(lockPath, token);
  }
}

export async function withAsyncLock(stateDir, fn, { lockName = LOCK_FILE_NAME, timeoutMs = 10000, staleMs = 15000 } = {}) {
  const lockPath = path.join(stateDir, lockName);
  const reclaimPrefix = `${lockName}.reclaim.`;
  const token = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const deadline = Date.now() + timeoutMs;

  while (true) {
    const payloadText = JSON.stringify({ pid: process.pid, createdAt: Date.now(), token });
    if (tryPublishLockFile(lockPath, payloadText, token)) {
      break;
    }

    if (tryReclaimStaleLock(lockPath, staleMs, token, reclaimPrefix)) {
      continue;
    }

    if (Date.now() >= deadline) {
      throw new Error(`Timed out waiting for async lock: ${lockPath}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 15));
  }

  try {
    sweepStaleReclaimGuards(stateDir, staleMs, reclaimPrefix);
    return await fn();
  } finally {
    releaseLock(lockPath, token);
  }
}
