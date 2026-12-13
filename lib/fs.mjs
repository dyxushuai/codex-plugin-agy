import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

export function isMainModule(argv1, metaUrl) {
  if (!argv1) return false;
  const modulePath = fileURLToPath(metaUrl);
  try {
    return fs.realpathSync(argv1) === fs.realpathSync(modulePath);
  } catch {
    return path.resolve(argv1) === path.resolve(modulePath);
  }
}

export function ensureAbsolutePath(cwd, maybePath) {
  return path.isAbsolute(maybePath) ? maybePath : path.resolve(cwd, maybePath);
}

export function createTempDir(prefix = "codex-plugin-agy-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

export function readJsonFile(filePath) {
  return JSON.parse(fs.readFileSync(filePath, "utf8"));
}

export function readJsonObjectFile(filePath) {
  try {
    const parsed = readJsonFile(filePath);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("Expected a JSON object.");
    }
    return parsed;
  } catch (cause) {
    const detail = cause instanceof SyntaxError ? "Invalid JSON." : cause.message;
    throw new Error(`Cannot load ${filePath}: ${detail} Check permissions or repair the file.`, { cause });
  }
}

export function writeJsonFile(filePath, value) {
  fs.writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

export function verifyTrustedDir(dirPath, { verifyOwner = true, requirePrivateMode = false, rejectGroupWorldWritable = false } = {}) {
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
  if (rejectGroupWorldWritable && (stat.mode & 0o022) !== 0) {
    throw new Error(`Refusing to use group/world-writable state directory: ${dirPath}`);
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

export function readTrustedRegularFile(filePath, { rejectGroupWorldWritable = false } = {}) {
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);
  let fd = null;
  try {
    fd = fs.openSync(filePath, flags);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) {
      return null;
    }
    if (process.platform !== "win32") {
      if (typeof process.getuid === "function" && stat.uid !== process.getuid()) {
        return null;
      }
      if (rejectGroupWorldWritable && (stat.mode & 0o022) !== 0) {
        return null;
      }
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

export function writePrivateBytesAtomic(targetPath, data) {
  const dir = path.dirname(targetPath);
  const tmpPath = path.join(dir, `.${path.basename(targetPath)}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`);
  try {
    fs.writeFileSync(tmpPath, data, { encoding: "utf8", mode: 0o600 });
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
      // Ignore cleanup failure for failed atomic write temp file.
    }
    throw error;
  }
}

export function writeJsonAtomic(filePath, value) {
  ensurePrivateDir(path.dirname(filePath));
  writePrivateBytesAtomic(filePath, `${JSON.stringify(value, null, 2)}\n`);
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
