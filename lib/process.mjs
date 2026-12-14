import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";

export function runCommand(command, args = [], options = {}) {
  const result = spawnSync(command, args, {
    cwd: options.cwd,
    env: options.env,
    encoding: "utf8",
    input: options.input,
    maxBuffer: options.maxBuffer,
    timeout: options.timeout,
    ...(options.killSignal ? { killSignal: options.killSignal } : {}),
    stdio: options.stdio ?? "pipe",
    shell: options.shell ?? (process.platform === "win32" ? (process.env.SHELL || true) : false),
    windowsHide: true
  });

  return {
    command,
    args,
    status: result.status ?? (result.error || result.signal ? 1 : 0),
    signal: result.signal ?? null,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
    error: result.error ?? null
  };
}

export function runCommandChecked(command, args = [], options = {}) {
  const result = runCommand(command, args, options);
  if (result.error) {
    throw result.error;
  }
  if (result.status !== 0) {
    throw new Error(formatCommandFailure(result));
  }
  return result;
}

export const DEFAULT_BINARY_PROBE_TIMEOUT_MS = 5000;

export function binaryAvailable(command, versionArgs = ["--version"], options = {}) {
  const timeout = options.timeout ?? DEFAULT_BINARY_PROBE_TIMEOUT_MS;
  const killSignal = options.killSignal ?? (process.platform === "win32" ? undefined : "SIGKILL");
  const result = runCommand(command, versionArgs, {
    ...options,
    timeout,
    ...(killSignal ? { killSignal } : {})
  });
  if (result.error && /** @type {NodeJS.ErrnoException} */ (result.error).code === "ENOENT") {
    return { available: false, detail: "not found" };
  }
  if (result.error?.code === "ETIMEDOUT") {
    return { available: false, detail: `timed out after ${timeout}ms` };
  }
  if (result.error) {
    return { available: false, detail: result.error.message };
  }
  if (result.status !== 0) {
    const detail = result.stderr.trim() || result.stdout.trim() || `exit ${result.status}`;
    return { available: false, detail };
  }
  return { available: true, detail: result.stdout.trim() || result.stderr.trim() || "ok" };
}

function looksLikeMissingProcessMessage(text) {
  return /not found|no running instance|cannot find|does not exist|no such process/i.test(text);
}

export function terminateProcessTree(pid, options = {}) {
  if (!Number.isFinite(pid)) {
    return { attempted: false, delivered: false, method: null };
  }

  const platform = options.platform ?? process.platform;
  const runCommandImpl = options.runCommandImpl ?? runCommand;
  const killImpl = options.killImpl ?? process.kill.bind(process);

  if (platform === "win32") {
    const result = runCommandImpl("taskkill", ["/PID", String(pid), "/T", "/F"], {
      cwd: options.cwd,
      env: options.env
    });

    if (!result.error && result.status === 0) {
      return { attempted: true, delivered: true, method: "taskkill", result };
    }

    const combinedOutput = `${result.stderr}\n${result.stdout}`.trim();
    if (!result.error && looksLikeMissingProcessMessage(combinedOutput)) {
      return { attempted: true, delivered: false, method: "taskkill", result };
    }

    if (result.error?.code === "ENOENT") {
      try {
        killImpl(pid);
        return { attempted: true, delivered: true, method: "kill" };
      } catch (error) {
        if (error?.code === "ESRCH") {
          return { attempted: true, delivered: false, method: "kill" };
        }
        throw error;
      }
    }

    if (result.error) {
      throw result.error;
    }

    throw new Error(formatCommandFailure(result));
  }

  try {
    killImpl(-pid, "SIGTERM");
    return { attempted: true, delivered: true, method: "process-group" };
  } catch (error) {
    if (error?.code !== "ESRCH") {
      try {
        killImpl(pid, "SIGTERM");
        return { attempted: true, delivered: true, method: "process" };
      } catch (innerError) {
        if (innerError?.code === "ESRCH") {
          return { attempted: true, delivered: false, method: "process" };
        }
        throw innerError;
      }
    }

    return { attempted: true, delivered: false, method: "process-group" };
  }
}

export function formatCommandFailure(result) {
  const parts = [`${result.command} ${result.args.join(" ")}`.trim()];
  if (result.signal) {
    parts.push(`signal=${result.signal}`);
  } else {
    parts.push(`exit=${result.status}`);
  }
  const stderr = (result.stderr || "").trim();
  const stdout = (result.stdout || "").trim();
  if (stderr) {
    parts.push(stderr);
  } else if (stdout) {
    parts.push(stdout);
  }
  return parts.join(": ");
}

const ALLOWED_NODE_PREFIX_FLAGS = new Set(["--no-warnings", "--enable-source-maps"]);

function isNodeExecutable(argv0) {
  const base = path.basename(String(argv0 || "")).toLowerCase().replace(/\.exe$/, "");
  const currentBase = path.basename(process.execPath).toLowerCase().replace(/\.exe$/, "");
  return base === "node" || base === "nodejs" || (Boolean(currentBase) && base === currentBase);
}

function matchesWorkerArgv(args, jobId) {
  if (!Array.isArray(args) || args.length < 4 || !isNodeExecutable(args[0])) {
    return false;
  }

  const scriptIdx = args.findIndex(
    (arg, index) =>
      index >= 1 &&
      /(?:^|[\\/])scripts[\\/]codex-companion\.mjs$/.test(String(arg))
  );
  if (scriptIdx === -1) {
    return false;
  }

  for (let i = 1; i < scriptIdx; i += 1) {
    if (!ALLOWED_NODE_PREFIX_FLAGS.has(String(args[i]))) {
      return false;
    }
  }

  if (args[scriptIdx + 1] !== "task-worker") {
    return false;
  }

  let jobIdCount = 0;
  let seenJobId = null;
  let cwdCount = 0;

  for (let i = scriptIdx + 2; i < args.length; i += 1) {
    const token = String(args[i]);
    if (token === "--") {
      return false;
    }
    if (token === "--job-id") {
      if (i + 1 >= args.length || !String(args[i + 1])) {
        return false;
      }
      seenJobId = String(args[i + 1]);
      jobIdCount += 1;
      i += 1;
      continue;
    }
    if (token.startsWith("--job-id=")) {
      const value = token.slice("--job-id=".length);
      if (!value) {
        return false;
      }
      seenJobId = value;
      jobIdCount += 1;
      continue;
    }
    if (token === "--cwd") {
      if (i + 1 >= args.length || cwdCount >= 1 || !String(args[i + 1])) {
        return false;
      }
      cwdCount += 1;
      i += 1;
      continue;
    }
    if (token.startsWith("--cwd=")) {
      if (cwdCount >= 1 || !token.slice("--cwd=".length)) {
        return false;
      }
      cwdCount += 1;
      continue;
    }
    return false;
  }

  return jobIdCount === 1 && seenJobId === jobId;
}

export function verifyWorkerProcess(pid, jobId, options = {}) {
  if (!Number.isInteger(pid) || pid <= 1 || pid === process.pid) {
    return { alive: false, verified: false, reason: "invalid-pid" };
  }

  const platform = options.platform ?? process.platform;
  if (platform === "linux") {
    const procCmdlinePath = options.procCmdlinePath ?? `/proc/${pid}/cmdline`;
    let rawCmdline;
    try {
      rawCmdline = fs.readFileSync(procCmdlinePath, "utf8");
    } catch (error) {
      if (error?.code === "ENOENT") {
        return { alive: false, verified: false, reason: "not-running" };
      }
      return { alive: true, verified: false, reason: error?.message ?? "unreadable-proc" };
    }

    const trimmed = rawCmdline.endsWith("\0") ? rawCmdline.slice(0, -1) : rawCmdline;
    const args = trimmed.length === 0 ? [] : trimmed.split("\0");
    return matchesWorkerArgv(args, jobId)
      ? { alive: true, verified: true, reason: "proc-cmdline-matched" }
      : { alive: true, verified: false, reason: "pid-reused" };
  }

  // Non-Linux platforms lack exact NUL-delimited argv[] without native bindings; fail closed when alive.
  const killImpl = options.killImpl ?? process.kill.bind(process);
  try {
    killImpl(pid, 0);
    return { alive: true, verified: false, reason: "identity-unverifiable-on-platform" };
  } catch (error) {
    return error?.code === "ESRCH"
      ? { alive: false, verified: false, reason: "not-running" }
      : { alive: true, verified: false, reason: "identity-unverifiable-on-platform" };
  }
}
