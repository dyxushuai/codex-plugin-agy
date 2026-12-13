import fs from "node:fs";
import path from "node:path";
import process from "node:process";

const LOCK_FILE_NAME = ".state.lock";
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
    // Fallback for filesystems without hardlink support.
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
    return {
      stale: Date.now() - stat.mtimeMs > staleMs,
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
      return {
        stale: Date.now() - createdAt > staleMs && !isPidAlive(meta.pid),
        key: token ? `tok-${token}` : `ino-${stat.ino}`,
        token,
        ino: stat.ino
      };
    }
  } catch {
    // Fall through to age-based check for corrupt lock metadata.
  }
  return {
    stale: Date.now() - stat.mtimeMs > staleMs,
    key: `ino-${stat.ino}`,
    token: null,
    ino: stat.ino
  };
}

function tryReclaimStaleLock(lockPath, staleMs, token) {
  let observed;
  try {
    observed = inspectLockEntry(lockPath, staleMs);
  } catch {
    return !fs.existsSync(lockPath);
  }
  if (!observed.stale) {
    return false;
  }

  const reclaimPath = `${lockPath}.reclaim.${observed.key}`;
  const reclaimPayload = JSON.stringify({ pid: process.pid, createdAt: Date.now(), token });

  if (!tryPublishLockFile(reclaimPath, reclaimPayload, token)) {
    // Only clean up an abandoned reclaim guard whose owning PID is dead.
    try {
      const guard = inspectLockEntry(reclaimPath, staleMs);
      if (guard.stale) {
        fs.unlinkSync(reclaimPath);
      }
    } catch {
      // Guard already cleared by another process.
    }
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
  } finally {
    try {
      const guardMeta = JSON.parse(fs.readFileSync(reclaimPath, "utf8"));
      if (guardMeta?.token === token) {
        fs.unlinkSync(reclaimPath);
      }
    } catch {
      // Reclaim guard already removed.
    }
  }
}

export function withStateLock(stateDir, fn, { timeoutMs = 5000, staleMs = 15000 } = {}) {
  const lockPath = path.join(stateDir, LOCK_FILE_NAME);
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
