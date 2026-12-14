import { createHash } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

import { createBrokerEndpoint, parseBrokerEndpoint } from "./broker-endpoint.mjs";
import { writeJsonAtomic } from "./fs.mjs";
import { terminateProcessTree } from "./process.mjs";
import { assertTrustedStatePaths, ensureStateDir, resolveStateDir } from "./state.mjs";
import { withAsyncLock } from "./state-lock.mjs";

export const PID_FILE_ENV = "AGY_CODEX_APP_SERVER_PID_FILE";
export const LOG_FILE_ENV = "AGY_CODEX_APP_SERVER_LOG_FILE";
const DEFINITIVE_STALE_CODES = new Set(["ENOENT", "ECONNREFUSED", "ENOTSOCK"]);

function joinRawPath(baseDir, value) {
  if (path.isAbsolute(value) || !baseDir) return value;
  return baseDir.endsWith(path.sep) || baseDir.endsWith("/") ? `${baseDir}${value}` : `${baseDir}${path.sep}${value}`;
}

function canonicalPath(value, baseDir = process.cwd()) {
  const rawPath = joinRawPath(baseDir, value);
  try {
    return fs.realpathSync.native(rawPath);
  } catch {
    let cur = rawPath;
    const tail = [];
    while (cur) {
      const idx = Math.max(cur.lastIndexOf("/"), process.platform === "win32" ? cur.lastIndexOf("\\") : -1);
      if (idx <= 0) break;
      const seg = cur.slice(idx + 1);
      cur = cur.slice(0, idx);
      if (!seg || seg === ".") continue;
      if (seg === "..") return rawPath;
      tail.unshift(seg);
      try {
        return path.join(fs.realpathSync.native(cur), ...tail);
      } catch {
        // Keep walking up until an existing ancestor is found.
      }
    }
    return path.resolve(baseDir, value);
  }
}

function resolveHomeDir(env = process.env, baseDir = process.cwd()) {
  const raw = process.platform === "win32"
    ? (typeof env?.USERPROFILE === "string" && env.USERPROFILE.length > 0 && env.USERPROFILE) ||
      (typeof env?.HOME === "string" && env.HOME.length > 0 && env.HOME) || ""
    : (typeof env?.HOME === "string" && env.HOME.length > 0 && env.HOME) || "";
  return raw ? canonicalPath(raw, baseDir) : canonicalPath(os.homedir());
}

export function resolveCodexHomeScope(env = process.env, baseDir = process.cwd()) {
  const defaultHome = canonicalPath(joinRawPath(resolveHomeDir(env, baseDir), ".codex"), baseDir);
  const raw = typeof env?.CODEX_HOME === "string" && env.CODEX_HOME.length > 0 ? env.CODEX_HOME : "";
  const codexHome = raw ? canonicalPath(raw, baseDir) : defaultHome;
  const hash = createHash("sha256").update(codexHome).digest("hex").slice(0, 12);
  return { codexHome, stateFileName: `broker-${hash}.json`, lockName: `.broker-${hash}.lock` };
}

export function resolveBrokerLockFile(cwd, env = process.env) {
  return path.join(resolveStateDir(cwd, env), resolveCodexHomeScope(env, cwd).lockName);
}

export async function withBrokerLock(cwd, fn, options = {}) {
  const env = options.env ?? process.env;
  ensureStateDir(cwd, env);
  const lockName = options.lockName ?? (options.scope ?? resolveCodexHomeScope(env, cwd)).lockName;
  return withAsyncLock(resolveStateDir(cwd, env), fn, { ...options, lockName });
}

export function createBrokerSessionDir(prefix = "agy-cxc-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function connectToEndpoint(endpoint) {
  const target = parseBrokerEndpoint(endpoint);
  return net.createConnection({ path: target.path });
}

export async function probeBrokerEndpoint(endpoint, timeoutMs = 2000, options = {}) {
  if (!endpoint) return "stale";
  const connectImpl = options.connectImpl ?? connectToEndpoint;
  const deadline = Date.now() + Math.max(0, Number(timeoutMs) || 0);
  const checkOnce = (remainingMs) =>
    new Promise((resolve) => {
      let socket;
      try {
        socket = connectImpl(endpoint);
      } catch (error) {
        resolve(!error?.code || DEFINITIVE_STALE_CODES.has(error.code) ? "stale" : "inconclusive");
        return;
      }
      let connected = false;
      let settled = false;
      let timer = null;
      const done = (outcome) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        resolve(outcome);
      };
      timer = setTimeout(() => { socket.destroy(); done("timeout"); }, Math.max(1, remainingMs));
      socket.on("connect", () => { connected = true; socket.end(); });
      socket.on("close", () => done(connected ? "ready" : "inconclusive"));
      socket.on("error", (err) => done(DEFINITIVE_STALE_CODES.has(err?.code) ? "stale" : "inconclusive"));
    });

  let sawTimeout = false;
  let sawInconclusive = false;
  while (true) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    const outcome = await checkOnce(remaining);
    if (outcome === "ready") return "ready";
    if (outcome === "timeout") { sawTimeout = true; break; }
    if (outcome === "inconclusive") sawInconclusive = true;
    if (options.shouldStop?.()) return "stale";
    const sleepMs = Math.min(50, Math.max(0, deadline - Date.now()));
    if (sleepMs <= 0) break;
    await new Promise((resolve) => setTimeout(resolve, sleepMs));
  }
  return sawTimeout ? "timeout" : sawInconclusive ? "inconclusive" : "stale";
}

export async function waitForBrokerEndpoint(endpoint, timeoutMs = 2000, options = {}) {
  return (await probeBrokerEndpoint(endpoint, timeoutMs, options)) === "ready";
}

export async function sendBrokerShutdown(endpoint, timeoutMs = 1500) {
  return new Promise((resolve) => {
    const socket = connectToEndpoint(endpoint);
    let settled = false;
    let connected = false;
    let buffer = "";
    const finish = (outcome) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(outcome);
    };
    const timer = setTimeout(() => {
      finish({ ok: false, shutdown: false, deferred: false, stale: false, reason: "timeout" });
    }, timeoutMs);
    timer.unref?.();

    socket.setEncoding("utf8");
    socket.on("connect", () => {
      connected = true;
      socket.write(`${JSON.stringify({ id: 1, method: "broker/shutdown", params: {} })}\n`);
    });
    socket.on("data", (chunk) => {
      buffer += chunk;
      const newlineIndex = buffer.indexOf("\n");
      if (newlineIndex === -1) {
        return;
      }
      const line = buffer.slice(0, newlineIndex).trim();
      if (!line) {
        buffer = buffer.slice(newlineIndex + 1);
        return;
      }
      try {
        const parsed = JSON.parse(line);
        const result = parsed?.result;
        const validEnvelope =
          Boolean(parsed) && typeof parsed === "object" && !Array.isArray(parsed) &&
          parsed.id === 1 && !("error" in parsed) &&
          Boolean(result) && typeof result === "object" && !Array.isArray(result) &&
          typeof result.shutdown === "boolean" && typeof result.deferred === "boolean" &&
          result.shutdown !== result.deferred;
        if (!validEnvelope) {
          finish({ ok: false, shutdown: false, deferred: false, stale: false, reason: "invalid-response" });
        } else if (result.shutdown) {
          finish({ ok: true, shutdown: true, deferred: false, stale: false, reason: "shutdown" });
        } else {
          finish({ ok: true, shutdown: false, deferred: true, stale: false, reason: "deferred" });
        }
      } catch {
        finish({ ok: false, shutdown: false, deferred: false, stale: false, reason: "invalid-response" });
      }
    });
    socket.on("error", (error) => {
      const stale = !connected && (error?.code === "ENOENT" || error?.code === "ECONNREFUSED");
      finish({ ok: false, shutdown: false, deferred: false, stale, reason: error?.code ?? "error" });
    });
    socket.on("close", () => finish({ ok: false, shutdown: false, deferred: false, stale: false, reason: "closed" }));
  });
}

export function spawnBrokerProcess({
  scriptPath,
  cwd,
  endpoint,
  pidFile,
  logFile,
  idleTimeoutMs = null,
  env = process.env,
  codexHome = null
}) {
  const logFd = fs.openSync(logFile, "a");
  const args = [scriptPath, "serve", "--endpoint", endpoint, "--cwd", cwd, "--pid-file", pidFile];
  if (logFile) {
    args.push("--log-file", logFile);
  }
  const sessionDir = pidFile ? path.dirname(pidFile) : null;
  if (sessionDir && path.basename(sessionDir).startsWith("agy-cxc-")) {
    args.push("--session-dir", sessionDir);
  }
  if (Number.isFinite(idleTimeoutMs)) {
    args.push("--idle-timeout-ms", String(idleTimeoutMs));
  }
  const effectiveCodexHome = codexHome ?? resolveCodexHomeScope(env, cwd).codexHome;
  const hasExplicitHome = typeof env?.CODEX_HOME === "string" && env.CODEX_HOME.length > 0;
  const childEnv = hasExplicitHome || fs.existsSync(effectiveCodexHome)
    ? { ...env, CODEX_HOME: effectiveCodexHome }
    : env;
  const child = spawn(process.execPath, args, {
    cwd,
    env: childEnv,
    detached: true,
    stdio: ["ignore", logFd, logFd]
  });
  child.unref();
  fs.closeSync(logFd);
  return child;
}

function resolveBrokerStateFile(cwd, env = process.env, scope = null) {
  return path.join(resolveStateDir(cwd, env), (scope ?? resolveCodexHomeScope(env, cwd)).stateFileName);
}

export function loadBrokerSession(cwd, env = process.env, scope = null) {
  assertTrustedStatePaths(cwd, env);
  const resolvedScope = scope ?? resolveCodexHomeScope(env, cwd);
  const stateFile = resolveBrokerStateFile(cwd, env, resolvedScope);
  if (!fs.existsSync(stateFile)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(stateFile, "utf8"));
    if (typeof parsed?.codexHome !== "string" || parsed.codexHome !== resolvedScope.codexHome) return null;
    return parsed;
  } catch {
    return null;
  }
}

function saveBrokerSessionUnlocked(cwd, session, env = process.env, scope = null) {
  ensureStateDir(cwd, env);
  const resolvedScope = scope ?? resolveCodexHomeScope(env, cwd);
  writeJsonAtomic(resolveBrokerStateFile(cwd, env, resolvedScope), { codexHome: resolvedScope.codexHome, ...session });
}

function clearBrokerSessionUnlocked(cwd, env = process.env, scope = null) {
  try {
    fs.unlinkSync(resolveBrokerStateFile(cwd, env, scope));
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
}

export function saveBrokerSession(cwd, session, env = process.env) {
  saveBrokerSessionUnlocked(cwd, session, env);
}

export function clearBrokerSession(cwd, env = process.env) {
  clearBrokerSessionUnlocked(cwd, env);
}

export async function clearBrokerSessionIfMatching(cwd, endpoint, options = {}) {
  const env = options.env ?? process.env;
  const scope = resolveCodexHomeScope(env, cwd);
  if (!endpoint || !fs.existsSync(resolveBrokerStateFile(cwd, env, scope))) return false;
  return withBrokerLock(
    cwd,
    async () => {
      const existing = loadBrokerSession(cwd, env, scope);
      if (existing?.endpoint !== endpoint) return false;
      clearBrokerSessionUnlocked(cwd, env, scope);
      return true;
    },
    { ...options, env, scope }
  );
}

export async function cleanupBrokerSessionIfMatching(cwd, expectedSession, options = {}) {
  if (!expectedSession?.endpoint) return false;
  const env = options.env ?? process.env;
  const scope = resolveCodexHomeScope(env, cwd);
  return withBrokerLock(
    cwd,
    async () => {
      const current = loadBrokerSession(cwd, env, scope);
      if (current?.endpoint !== expectedSession.endpoint) return false;
      teardownBrokerSession({
        endpoint: expectedSession.endpoint ?? null,
        pidFile: expectedSession.pidFile ?? null,
        logFile: expectedSession.logFile ?? null,
        sessionDir: expectedSession.sessionDir ?? null,
        pid: null,
        killProcess: null
      });
      clearBrokerSessionUnlocked(cwd, env, scope);
      return true;
    },
    { ...options, env, scope }
  );
}

async function probeExistingBroker(endpoint, timeoutMs = 150, options = {}) {
  if (!endpoint) return "stale";
  try {
    return await probeBrokerEndpoint(endpoint, timeoutMs, options);
  } catch (error) {
    return !error?.code || DEFINITIVE_STALE_CODES.has(error.code) ? "stale" : "inconclusive";
  }
}

async function waitForExit(exitPromise, timeoutMs) {
  let timer = null;
  try {
    await Promise.race([exitPromise, new Promise((resolve) => { timer = setTimeout(resolve, timeoutMs); })]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function terminateSpawnedBroker(child, childExitPromise, isExited, options = {}) {
  if (isExited() || !Number.isInteger(child?.pid)) return;
  try {
    if (options.killProcess) options.killProcess(child.pid);
    else terminateProcessTree(child.pid);
  } catch { /* ignore already-exited */ }

  await waitForExit(childExitPromise, options.shutdownWaitMs ?? 1000);
  if (isExited() || process.platform === "win32") return;
  try {
    process.kill(-child.pid, "SIGKILL");
  } catch (error) {
    if (error?.code !== "ESRCH") {
      try { process.kill(child.pid, "SIGKILL"); } catch { /* ignore */ }
    }
  }
  await waitForExit(childExitPromise, 250);
}

export async function ensureBrokerSession(cwd, options = {}) {
  const env = options.env ?? process.env;
  const scope = resolveCodexHomeScope(env, cwd);
  const existingProbeMs = options.existingProbeTimeoutMs ?? 150;
  const probeFn = options.probeExistingBroker ?? probeExistingBroker;
  const existing = loadBrokerSession(cwd, env, scope);
  if (existing) {
    const probe = await probeFn(existing.endpoint, existingProbeMs);
    if (probe === "ready") return existing;
    if (probe !== "stale") return null;
  }

  return withBrokerLock(
    cwd,
    async () => {
      const latest = loadBrokerSession(cwd, env, scope);
      if (latest) {
        const probe = await probeFn(latest.endpoint, existingProbeMs);
        if (probe === "ready") return latest;
        if (probe !== "stale") return null;
        teardownBrokerSession({
          endpoint: latest.endpoint ?? null,
          pidFile: latest.pidFile ?? null,
          logFile: latest.logFile ?? null,
          sessionDir: latest.sessionDir ?? null,
          pid: latest.pid ?? null,
          killProcess: options.killProcess ?? null
        });
        clearBrokerSessionUnlocked(cwd, env, scope);
      }

      const sessionDir = createBrokerSessionDir();
      const endpoint = (options.createBrokerEndpoint ?? createBrokerEndpoint)(sessionDir, options.platform);
      const pidFile = path.join(sessionDir, "broker.pid");
      const logFile = path.join(sessionDir, "broker.log");
      const scriptPath =
        options.scriptPath ?? fileURLToPath(new URL("../scripts/app-server-broker.mjs", import.meta.url));

      const child = spawnBrokerProcess({
        scriptPath, cwd, endpoint, pidFile, logFile,
        idleTimeoutMs: options.idleTimeoutMs ?? null,
        env,
        codexHome: scope.codexHome
      });

      let childExited = child.exitCode !== null || child.signalCode !== null;
      const childExitPromise = childExited
        ? Promise.resolve()
        : new Promise((resolve) => {
            const onDone = () => { childExited = true; resolve(); };
            child.once("exit", onDone);
            child.once("error", onDone);
          });

      const ready = await waitForBrokerEndpoint(endpoint, options.timeoutMs ?? 2000, {
        shouldStop: () => childExited || Boolean(options.signal?.aborted)
      });
      if (!ready) {
        await terminateSpawnedBroker(child, childExitPromise, () => childExited, options);
        teardownBrokerSession({ endpoint, pidFile, logFile, sessionDir, pid: null, killProcess: null });
        return null;
      }

      const session = {
        codexHome: scope.codexHome,
        endpoint,
        pidFile,
        logFile,
        sessionDir,
        pid: child.pid ?? null
      };
      saveBrokerSessionUnlocked(cwd, session, env, scope);
      return session;
    },
    { ...(options.lockOptions ?? {}), env, scope }
  );
}

export function teardownBrokerSession({ endpoint = null, pidFile, logFile, sessionDir = null, pid = null, killProcess = null }) {
  if (Number.isFinite(pid) && killProcess) {
    try { killProcess(pid); } catch { /* ignore */ }
  }
  if (pidFile && fs.existsSync(pidFile)) fs.unlinkSync(pidFile);
  if (logFile && fs.existsSync(logFile)) fs.unlinkSync(logFile);
  if (endpoint) {
    try {
      const target = parseBrokerEndpoint(endpoint);
      if (target.kind === "unix" && fs.existsSync(target.path)) fs.unlinkSync(target.path);
    } catch { /* ignore */ }
  }
  const resolvedSessionDir = sessionDir ?? (pidFile ? path.dirname(pidFile) : logFile ? path.dirname(logFile) : null);
  if (resolvedSessionDir && fs.existsSync(resolvedSessionDir)) {
    try { fs.rmdirSync(resolvedSessionDir); } catch { /* ignore */ }
  }
}
