import fs from "node:fs";
import net from "node:net";
import process from "node:process";
import { spawn } from "node:child_process";
import readline from "node:readline";

import { parseBrokerEndpoint } from "./broker-endpoint.mjs";
import { ensureBrokerSession, loadBrokerSession } from "./broker-lifecycle.mjs";
import { terminateProcessTree } from "./process.mjs";

const PLUGIN_MANIFEST_URL = new URL("../plugin.json", import.meta.url);
const PLUGIN_MANIFEST = JSON.parse(fs.readFileSync(PLUGIN_MANIFEST_URL, "utf8"));

export const BROKER_ENDPOINT_ENV = "AGY_CODEX_APP_SERVER_ENDPOINT";
export const LEGACY_BROKER_ENDPOINT_ENV = "CODEX_COMPANION_APP_SERVER_ENDPOINT";
export const BROKER_BUSY_RPC_CODE = -32001;
export const DEFAULT_RPC_TIMEOUT_MS = 60_000;

function resolveRpcTimeoutMs(requested, env = process.env) {
  if (requested === null || requested === 0 || requested === Infinity) {
    return null;
  }
  const candidate = requested ?? env?.AGY_CODEX_RPC_TIMEOUT_MS;
  if (candidate !== undefined && candidate !== null && candidate !== "") {
    const parsed = Number(candidate);
    if (Number.isFinite(parsed) && parsed > 0) {
      return Math.floor(parsed);
    }
  }
  return DEFAULT_RPC_TIMEOUT_MS;
}

function createAbortError(signal) {
  const reason = signal?.reason;
  if (reason instanceof Error) return reason;
  return new Error(typeof reason === "string" && reason.trim() ? reason : "Codex request aborted.");
}

async function awaitBounded(promise, timeoutMs) {
  let timer = null;
  try {
    await Promise.race([promise, new Promise((r) => { timer = setTimeout(r, timeoutMs); })]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

const DEFAULT_CLIENT_INFO = { title: "Codex for Antigravity", name: "Antigravity", version: PLUGIN_MANIFEST.version ?? "0.1.0" };
const DEFAULT_CAPABILITIES = {
  experimentalApi: false,
  requestAttestation: false,
  optOutNotificationMethods: ["item/agentMessage/delta", "item/reasoning/summaryTextDelta", "item/reasoning/summaryPartAdded", "item/reasoning/textDelta"]
};

function buildJsonRpcError(code, message, data) {
  return data === undefined ? { code, message } : { code, message, data };
}

function createProtocolError(message, data) {
  const error = /** @type {Error & { data?: unknown, rpcCode?: number }} */ (new Error(message));
  error.data = data;
  if (data?.code !== undefined) {
    error.rpcCode = data.code;
  }
  return error;
}

class AppServerClientBase {
  constructor(cwd, options = {}) {
    this.cwd = cwd;
    this.options = options;
    this.pending = new Map();
    this.nextId = 1;
    this.stderr = "";
    this.closed = false;
    this.exitError = null;
    this.exitResolved = false;
    this.notificationHandler = null;
    this.lineBuffer = "";
    this.transport = "unknown";

    this.exitPromise = new Promise((resolve) => {
      this.resolveExit = resolve;
    });
  }

  setNotificationHandler(handler) {
    this.notificationHandler = handler;
  }

  request(method, params, options = {}) {
    if (this.closed) {
      throw new Error("codex app-server client is closed.");
    }

    const signal = options.signal ?? null;
    if (signal?.aborted) {
      return Promise.reject(createAbortError(signal));
    }

    const id = this.nextId;
    this.nextId += 1;
    const timeoutMs = resolveRpcTimeoutMs(options.timeoutMs, this.options?.env ?? process.env);

    return new Promise((resolve, reject) => {
      let timer = null;
      const onAbort = () => {
        const entry = this.pending.get(id);
        if (!entry) {
          return;
        }
        this.pending.delete(id);
        entry.cleanup();
        reject(createAbortError(signal));
      };
      const cleanup = () => {
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        if (signal && onAbort) {
          signal.removeEventListener("abort", onAbort);
        }
      };

      if (timeoutMs != null) {
        timer = setTimeout(() => {
          const entry = this.pending.get(id);
          if (!entry) {
            return;
          }
          this.pending.delete(id);
          entry.cleanup();
          reject(new Error(`codex app-server request "${method}" timed out after ${timeoutMs}ms.`));
        }, timeoutMs);
      }

      if (signal) {
        signal.addEventListener("abort", onAbort, { once: true });
      }

      this.pending.set(id, { resolve, reject, method, cleanup });
      try {
        this.sendMessage({ id, method, params });
      } catch (error) {
        this.pending.delete(id);
        cleanup();
        reject(error);
      }
    });
  }

  notify(method, params = {}) {
    if (this.closed) {
      return;
    }
    this.sendMessage({ method, params });
  }

  handleChunk(chunk) {
    this.lineBuffer += chunk;
    let newlineIndex = this.lineBuffer.indexOf("\n");
    while (newlineIndex !== -1) {
      const line = this.lineBuffer.slice(0, newlineIndex);
      this.lineBuffer = this.lineBuffer.slice(newlineIndex + 1);
      this.handleLine(line);
      newlineIndex = this.lineBuffer.indexOf("\n");
    }
  }

  handleLine(line) {
    if (!line.trim()) {
      return;
    }

    let message;
    try {
      message = JSON.parse(line);
    } catch (error) {
      this.handleExit(createProtocolError(`Failed to parse codex app-server JSONL: ${error.message}`, { line }));
      return;
    }

    if (message.id !== undefined && message.method) {
      this.handleServerRequest(message);
      return;
    }

    if (message.id !== undefined) {
      const pending = this.pending.get(message.id);
      if (!pending) {
        return;
      }
      this.pending.delete(message.id);
      pending.cleanup?.();

      if (message.error) {
        pending.reject(
          createProtocolError(message.error.message ?? `codex app-server ${pending.method} failed.`, message.error)
        );
      } else {
        pending.resolve(message.result ?? {});
      }
      return;
    }

    if (message.method && this.notificationHandler) {
      this.notificationHandler(message);
    }
  }

  handleServerRequest(message) {
    this.sendMessage({
      id: message.id,
      error: buildJsonRpcError(-32601, `Unsupported server request: ${message.method}`)
    });
  }

  handleExit(error) {
    if (this.exitResolved) {
      return;
    }

    this.exitResolved = true;
    this.exitError = error ?? null;

    for (const pending of this.pending.values()) {
      pending.cleanup?.();
      pending.reject(this.exitError ?? new Error("codex app-server connection closed."));
    }
    this.pending.clear();
    this.resolveExit(undefined);
  }

  sendMessage(_message) {
    throw new Error("sendMessage must be implemented by subclasses.");
  }
}

class SpawnedCodexAppServerClient extends AppServerClientBase {
  constructor(cwd, options = {}) {
    super(cwd, options);
    this.transport = "direct";
    this.processExited = false;
    this.processExitPromise = new Promise((resolve) => {
      this.resolveProcessExit = resolve;
    });
  }

  markProcessExited() {
    if (this.processExited) return;
    this.processExited = true;
    this.resolveProcessExit(undefined);
  }

  hasProcessExited() {
    return !this.proc || this.processExited || this.proc.exitCode != null || this.proc.signalCode != null;
  }

  async initialize() {
    const spawnImpl = this.options.spawnImpl ?? spawn;
    this.proc = spawnImpl("codex", ["app-server"], {
      cwd: this.cwd,
      env: this.options.env ?? process.env,
      stdio: ["pipe", "pipe", "pipe"],
      shell: process.platform === "win32" ? (process.env.SHELL || true) : false,
      windowsHide: true
    });

    this.proc.stdout.setEncoding("utf8");
    this.proc.stderr.setEncoding("utf8");
    for (const stream of [this.proc.stdin, this.proc.stdout, this.proc.stderr]) {
      stream?.on?.("error", (error) => this.handleExit(error));
    }

    this.proc.stderr.on("data", (chunk) => {
      this.stderr += chunk;
    });

    this.proc.on("error", (error) => {
      if (!this.proc?.pid || this.proc.exitCode != null || this.proc.signalCode != null) {
        this.markProcessExited();
      }
      this.handleExit(error);
    });

    this.proc.on("exit", (code, signal) => {
      this.markProcessExited();
      const stderr = this.stderr.trim();
      const detail =
        code === 0
          ? null
          : createProtocolError(
              `codex app-server exited unexpectedly (${signal ? `signal ${signal}` : `exit ${code}`}).${stderr ? `\n${stderr}` : ""}`
            );
      this.handleExit(detail);
    });

    this.readline = readline.createInterface({ input: this.proc.stdout });
    this.readline.on("line", (line) => {
      this.handleLine(line);
    });

    await this.request(
      "initialize",
      { clientInfo: this.options.clientInfo ?? DEFAULT_CLIENT_INFO, capabilities: this.options.capabilities ?? DEFAULT_CAPABILITIES },
      { signal: this.options.signal ?? null }
    );
    this.notify("initialized", {});
  }

  async close({ force = false, graceMs = 500 } = {}) {
    if (this.closed) {
      if (!this.hasProcessExited()) await awaitBounded(this.processExitPromise, graceMs);
      return;
    }

    this.closed = true;
    this.readline?.close();
    if (!this.proc) return;

    const killChild = (sig) => {
      try {
        if (process.platform === "win32") terminateProcessTree(this.proc.pid);
        else this.proc.kill(sig);
      } catch {
        // Ignore already-exited child during close.
      }
    };

    try { this.proc.stdin?.end?.(); } catch { /* ignore */ }
    if (!force && !this.hasProcessExited()) await awaitBounded(this.processExitPromise, 50);
    if (this.hasProcessExited()) return;

    killChild("SIGTERM");
    await awaitBounded(this.processExitPromise, graceMs);
    if (!this.hasProcessExited() && process.platform !== "win32") {
      killChild("SIGKILL");
      await awaitBounded(this.processExitPromise, 200);
    }
  }

  sendMessage(message) {
    const line = `${JSON.stringify(message)}\n`;
    const stdin = this.proc?.stdin;
    if (!stdin || stdin.destroyed || stdin.writableEnded) {
      throw new Error("codex app-server stdin is not available.");
    }
    stdin.write(line, (error) => {
      if (error) this.handleExit(error);
    });
  }
}

class BrokerCodexAppServerClient extends AppServerClientBase {
  constructor(cwd, options = {}) {
    super(cwd, options);
    this.transport = "broker";
    this.endpoint = options.brokerEndpoint;
  }

  async initialize() {
    const signal = this.options.signal ?? null;
    if (signal?.aborted) throw createAbortError(signal);
    await new Promise((resolve, reject) => {
      const socket = (this.socket = net.createConnection({ path: parseBrokerEndpoint(this.endpoint).path }));
      let done = false;
      const finish = (fn, arg) => {
        if (done) return;
        done = true;
        signal?.removeEventListener("abort", onAbort);
        fn(arg);
      };
      const onAbort = () => {
        const err = createAbortError(signal);
        socket.destroy(err);
        finish(reject, err);
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      socket.setEncoding("utf8");
      socket.on("connect", () => finish(resolve));
      socket.on("data", (chunk) => this.handleChunk(chunk));
      socket.on("error", (error) => { if (!this.exitResolved) finish(reject, error); this.handleExit(error); });
      socket.on("close", () => this.handleExit(this.exitError));
    });

    await this.request(
      "initialize",
      { clientInfo: this.options.clientInfo ?? DEFAULT_CLIENT_INFO, capabilities: this.options.capabilities ?? DEFAULT_CAPABILITIES },
      { signal }
    );
    this.notify("initialized", {});
  }

  async close({ force = false, graceMs = 250 } = {}) {
    if (!this.closed) {
      this.closed = true;
      if (this.socket) {
        if (force || this.exitError) this.socket.destroy();
        else this.socket.end();
      }
    }
    await awaitBounded(this.exitPromise, graceMs);
    if (!this.exitResolved && this.socket && !this.socket.destroyed) {
      this.socket.destroy();
      await awaitBounded(this.exitPromise, 50);
    }
  }

  sendMessage(message) {
    const line = `${JSON.stringify(message)}\n`;
    const socket = this.socket;
    if (!socket || socket.destroyed || socket.writableEnded) {
      throw new Error("codex app-server broker connection is not connected.");
    }
    socket.write(line);
  }
}

export class CodexAppServerClient {
  static async connect(cwd, options = {}) {
    const signal = options.signal ?? null;
    if (signal?.aborted) throw createAbortError(signal);
    let brokerEndpoint = null;
    if (!options.disableBroker) {
      const env = options.env ?? process.env;
      brokerEndpoint =
        options.brokerEndpoint ?? env?.[BROKER_ENDPOINT_ENV] ?? env?.[LEGACY_BROKER_ENDPOINT_ENV] ?? null;
      if (!brokerEndpoint && options.reuseExistingBroker) brokerEndpoint = loadBrokerSession(cwd, env)?.endpoint ?? null;
      if (!brokerEndpoint && !options.reuseExistingBroker) {
        brokerEndpoint = (await ensureBrokerSession(cwd, { env, signal }))?.endpoint ?? null;
      }
      if (signal?.aborted) throw createAbortError(signal);
    }
    const client = brokerEndpoint
      ? new BrokerCodexAppServerClient(cwd, { ...options, brokerEndpoint })
      : new SpawnedCodexAppServerClient(cwd, options);
    try {
      await client.initialize();
      return client;
    } catch (error) {
      await client.close({ force: true }).catch(() => {});
      throw error;
    }
  }
}
