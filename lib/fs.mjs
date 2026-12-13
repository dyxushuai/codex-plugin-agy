import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";

export function ensureAbsolutePath(cwd, maybePath) {
  return path.isAbsolute(maybePath) ? maybePath : path.resolve(cwd, maybePath);
}

export function createTempDir(prefix = "codex-plugin-agy-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

export function readJsonFile(filePath) {
  return JSON.parse(fs.readFileSync(filePath, "utf8"));
}

export function writeJsonFile(filePath, value) {
  fs.writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

export function verifyTrustedDir(dirPath, { verifyOwner = true, requirePrivateMode = false } = {}) {
  if (process.platform === "win32") {
    return fs.existsSync(dirPath);
  }
  let stat;
  try {
    stat = fs.lstatSync(dirPath);
  } catch (error) {
    if (error?.code === "ENOENT") {
      return false;
    }
    throw error;
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error(`Refusing to use non-directory state path: ${dirPath}`);
  }
  if (verifyOwner && typeof process.getuid === "function" && stat.uid !== process.getuid()) {
    throw new Error(`Refusing to use state directory owned by another user: ${dirPath}`);
  }
  if (requirePrivateMode && (stat.mode & 0o077) !== 0) {
    throw new Error(`Refusing to use state directory with unsafe permissions: ${dirPath}`);
  }
  return true;
}

export function ensurePrivateDir(dirPath, { verifyOwner = false } = {}) {
  verifyTrustedDir(dirPath, { verifyOwner });
  fs.mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  verifyTrustedDir(dirPath, { verifyOwner });
  if (process.platform !== "win32") {
    fs.chmodSync(dirPath, 0o700);
  }
  return dirPath;
}

function readTrustedRegularFile(filePath) {
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);
  let fd = null;
  try {
    fd = fs.openSync(filePath, flags);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) {
      return null;
    }
    if (process.platform !== "win32" && typeof process.getuid === "function" && stat.uid !== process.getuid()) {
      return null;
    }
    return fs.readFileSync(fd);
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close error.
      }
    }
  }
}

function writePrivateBytesAtomic(targetPath, data) {
  const dir = path.dirname(targetPath);
  const tmpPath = path.join(dir, `.${path.basename(targetPath)}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`);
  try {
    fs.writeFileSync(tmpPath, data, { mode: 0o600 });
    if (process.platform !== "win32") {
      fs.chmodSync(tmpPath, 0o600);
    }
    fs.renameSync(tmpPath, targetPath);
  } catch (error) {
    try {
      if (fs.existsSync(tmpPath)) {
        fs.unlinkSync(tmpPath);
      }
    } catch {
      // Ignore temp cleanup failure.
    }
    throw error;
  }
}

function copyTrustedEntries(srcDir, dstDir, filterFn) {
  try {
    if (!verifyTrustedDir(srcDir, { verifyOwner: true })) {
      return;
    }
  } catch {
    return;
  }
  ensurePrivateDir(dstDir, { verifyOwner: true });
  for (const name of fs.readdirSync(srcDir)) {
    if (!filterFn(name)) {
      continue;
    }
    const srcFile = path.join(srcDir, name);
    try {
      const bytes = readTrustedRegularFile(srcFile);
      if (bytes !== null) {
        writePrivateBytesAtomic(path.join(dstDir, name), bytes);
      }
    } catch {
      // Skip unreadable or symlink entries during migration.
    }
  }
}

export function migrateLegacyWorkspaceState({
  legacyParent,
  legacyStateDir,
  targetParent,
  targetStateRoot,
  targetStateDir,
  onWarning = null
}) {
  if (fs.existsSync(path.join(targetStateDir, "state.json"))) {
    return { migrated: false, reason: "already-present" };
  }
  if (!fs.existsSync(legacyStateDir) && !fs.existsSync(legacyParent)) {
    return { migrated: false, reason: "absent" };
  }
  const warnUntrusted = () => {
    const msg = `[codex] Skipping untrusted legacy state at ${legacyStateDir}; run /codex:setup to verify stopReviewGate and sandboxMode.`;
    if (onWarning) {
      onWarning(msg);
    } else {
      process.stderr.write(`${msg}\n`);
    }
  };
  try {
    const parentOk = verifyTrustedDir(legacyParent, { verifyOwner: true });
    const rootOk = verifyTrustedDir(path.dirname(legacyStateDir), { verifyOwner: true });
    const dirOk = verifyTrustedDir(legacyStateDir, { verifyOwner: true });
    if (!parentOk || !rootOk || !dirOk) {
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
  let stateBytes = null;
  try {
    stateBytes = readTrustedRegularFile(legacyStateFile);
  } catch {
    stateBytes = null;
  }
  if (stateBytes === null) {
    warnUntrusted();
    return { migrated: false, untrusted: true };
  }
  if (targetParent) {
    ensurePrivateDir(targetParent, { verifyOwner: true });
  }
  ensurePrivateDir(targetStateRoot, { verifyOwner: true });
  ensurePrivateDir(targetStateDir, { verifyOwner: true });
  ensurePrivateDir(path.join(targetStateDir, "jobs"), { verifyOwner: true });
  writePrivateBytesAtomic(path.join(targetStateDir, "state.json"), stateBytes);
  const activeSessionBytes = (() => {
    try {
      return fs.existsSync(path.join(legacyStateDir, "active-session.json"))
        ? readTrustedRegularFile(path.join(legacyStateDir, "active-session.json"))
        : null;
    } catch {
      return null;
    }
  })();
  if (activeSessionBytes !== null) {
    writePrivateBytesAtomic(path.join(targetStateDir, "active-session.json"), activeSessionBytes);
  }
  copyTrustedEntries(path.join(legacyStateDir, "jobs"), path.join(targetStateDir, "jobs"), (n) => n.endsWith(".json") || n.endsWith(".log"));
  copyTrustedEntries(path.join(legacyStateDir, "sessions"), path.join(targetStateDir, "sessions"), (n) => n.endsWith(".json"));
  return { migrated: true };
}

export function writeJsonAtomic(filePath, value) {
  const dir = path.dirname(filePath);
  ensurePrivateDir(dir);
  const tempPath = path.join(dir, `.${path.basename(filePath)}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`);
  try {
    fs.writeFileSync(tempPath, `${JSON.stringify(value, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    if (process.platform !== "win32") {
      fs.chmodSync(tempPath, 0o600);
    }
    fs.renameSync(tempPath, filePath);
  } catch (error) {
    try {
      if (fs.existsSync(tempPath)) {
        fs.unlinkSync(tempPath);
      }
    } catch {
      // Ignore cleanup failure for failed atomic write temp file.
    }
    throw error;
  }
}

export function safeReadFile(filePath) {
  return fs.existsSync(filePath) ? fs.readFileSync(filePath, "utf8") : "";
}

export function isProbablyText(buffer) {
  const sample = buffer.subarray(0, Math.min(buffer.length, 4096));
  for (const value of sample) {
    if (value === 0) {
      return false;
    }
  }
  return true;
}

export function readStdinIfPiped() {
  if (process.stdin.isTTY) {
    return "";
  }
  return fs.readFileSync(0, "utf8");
}
