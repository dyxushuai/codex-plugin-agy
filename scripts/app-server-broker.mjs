#!/usr/bin/env node

import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import process from "node:process";

import { parseArgs } from "../lib/args.mjs";
import { BROKER_BUSY_RPC_CODE, CodexAppServerClient } from "../lib/app-server.mjs";
import { parseBrokerEndpoint } from "../lib/broker-endpoint.mjs";
import { clearBrokerSessionIfMatching } from "../lib/broker-lifecycle.mjs";

const STREAMING_METHODS = new Set(["turn/start", "review/start", "thread/compact/start"]);
const DEFAULT_IDLE_TIMEOUT_MS = 30 * 60 * 1000;
const DEFAULT_ORPHAN_DRAIN_MS = 5000;
const DEFAULT_STREAM_START_TIMEOUT_MS = 60_000;

function buildStreamThreadIds(method, params, result) {
  const threadIds = new Set();
  if (params?.threadId) {
    threadIds.add(params.threadId);
  }
  if (method === "review/start" && result?.reviewThreadId) {
    threadIds.add(result.reviewThreadId);
  }
  return threadIds;
}

function buildJsonRpcError(code, message, data) {
  return data === undefined ? { code, message } : { code, message, data };
}

function send(socket, message) {
  if (socket.destroyed) {
    return;
  }
  socket.write(`${JSON.stringify(message)}\n`);
}

function writePidFile(pidFile) {
  if (!pidFile) {
    return;
  }
  fs.mkdirSync(path.dirname(pidFile), { recursive: true });
  fs.writeFileSync(pidFile, `${process.pid}\n`, "utf8");
}

function parseDurationMs(rawValue, flagName, fallback) {
  if (rawValue === undefined) {
    return fallback;
  }
  const parsed = Number(rawValue);
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw new Error(`Invalid ${flagName} value: ${rawValue}`);
  }
  return Math.floor(parsed);
}

async function main() {
  const [subcommand, ...argv] = process.argv.slice(2);
  if (subcommand !== "serve") {
    throw new Error(
      "Usage: node scripts/app-server-broker.mjs serve --endpoint <value> [--cwd <path>] [--pid-file <path>] [--idle-timeout-ms <ms>]"
    );
  }

  const { options } = parseArgs(argv, {
    valueOptions: ["cwd", "pid-file", "log-file", "session-dir", "endpoint", "idle-timeout-ms", "orphan-drain-ms", "stream-start-timeout-ms"]
  });

  if (!options.endpoint) {
    throw new Error("Missing required --endpoint.");
  }

  const cwd = options.cwd ? path.resolve(process.cwd(), options.cwd) : process.cwd();
  const endpoint = String(options.endpoint);
  const listenTarget = parseBrokerEndpoint(endpoint);
  const pidFile = options["pid-file"] ? path.resolve(options["pid-file"]) : null;
  const logFile = options["log-file"] ? path.resolve(options["log-file"]) : null;
  const rawSessionDir = options["session-dir"]
    ? path.resolve(options["session-dir"])
    : (pidFile && path.basename(path.dirname(pidFile)).startsWith("agy-cxc-") ? path.dirname(pidFile) : null);
  const idleTimeoutMs = parseDurationMs(options["idle-timeout-ms"], "--idle-timeout-ms", DEFAULT_IDLE_TIMEOUT_MS);
  const orphanDrainMs = parseDurationMs(options["orphan-drain-ms"], "--orphan-drain-ms", DEFAULT_ORPHAN_DRAIN_MS);
  const streamStartTimeoutMs = parseDurationMs(
    options["stream-start-timeout-ms"],
    "--stream-start-timeout-ms",
    DEFAULT_STREAM_START_TIMEOUT_MS
  );
  writePidFile(pidFile);

  const appClient = await CodexAppServerClient.connect(cwd, { disableBroker: true });
  let requestSeq = 0;
  let activeRequest = null;
  let activeStream = null;
  let idleTimer = null;
  let shuttingDown = false;
  let shutdownPromise = null;
  let serverClosePromise = null;
  const sockets = new Set();
  const closeServerOnce = (server) =>
    (serverClosePromise ??= server.listening ? new Promise((r) => server.close(() => r())) : Promise.resolve());

  function clearIdleTimer() {
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
  }

  function clearRequestDrainTimer(req) {
    if (req?.drainTimer) {
      clearTimeout(req.drainTimer);
      req.drainTimer = null;
    }
  }

  async function shutdown(server, { forceCloseSockets = false, skipClearSession = false } = {}) {
    if (shutdownPromise) return shutdownPromise;
    shuttingDown = true;
    clearIdleTimer();
    closeServerOnce(server);
    shutdownPromise = (async () => {
      clearRequestDrainTimer(activeRequest);
      if (activeStream?.drainTimer) {
        clearTimeout(activeStream.drainTimer);
        activeStream.drainTimer = null;
      }
      for (const socket of sockets) {
        if (forceCloseSockets) socket.destroy();
        else socket.end();
      }
      if (!forceCloseSockets && sockets.size > 0) {
        setTimeout(() => { for (const s of sockets) s.destroy(); }, 100).unref?.();
      }
      await appClient.close().catch(() => {});
      await closeServerOnce(server);
      for (const targetFile of [listenTarget.kind === "unix" ? listenTarget.path : null, pidFile, logFile]) {
        if (targetFile && fs.existsSync(targetFile)) {
          try { fs.unlinkSync(targetFile); } catch { /* ignore cleanup race */ }
        }
      }
      if (rawSessionDir && fs.existsSync(rawSessionDir)) {
        try { fs.rmdirSync(rawSessionDir); } catch { /* ignore non-empty or missing */ }
      }
      if (!skipClearSession) {
        try { await clearBrokerSessionIfMatching(cwd, endpoint); } catch { /* best-effort */ }
      }
    })();
    return shutdownPromise;
  }

  function scheduleIdleShutdown(server) {
    clearIdleTimer();
    if (idleTimeoutMs <= 0 || shuttingDown) {
      return;
    }
    if (sockets.size > 0 || activeRequest || activeStream) {
      return;
    }
    idleTimer = setTimeout(async () => {
      idleTimer = null;
      if (sockets.size === 0 && !activeRequest && !activeStream) {
        await shutdown(server);
        process.exit(0);
      }
    }, idleTimeoutMs);
  }

  function clearActiveStream(server, stream = activeStream) {
    if (!stream || activeStream !== stream) {
      return;
    }
    if (stream.drainTimer) {
      clearTimeout(stream.drainTimer);
      stream.drainTimer = null;
    }
    activeStream = null;
    scheduleIdleShutdown(server);
  }

  function interruptOrphanedStream(server, stream) {
    if (!stream || stream.interruptSent || activeStream !== stream) {
      return;
    }
    stream.interruptSent = true;
    if (orphanDrainMs > 0) {
      stream.drainTimer = setTimeout(async () => {
        if (activeStream !== stream || shuttingDown) {
          return;
        }
        await shutdown(server, { forceCloseSockets: true });
        process.exit(1);
      }, orphanDrainMs);
    }
    if (stream.threadId && stream.turnId) {
      const interruptTimeout = orphanDrainMs > 0 ? Math.min(orphanDrainMs, 4000) : 4000;
      appClient
        .request("turn/interrupt", { threadId: stream.threadId, turnId: stream.turnId }, { timeoutMs: interruptTimeout })
        .catch(async () => {
          if (activeStream === stream && !shuttingDown) {
            await shutdown(server, { forceCloseSockets: true });
            process.exit(1);
          }
        });
    }
  }

  function handleSocketDisconnect(server, socket) {
    sockets.delete(socket);
    if (activeRequest?.socket === socket) {
      const orphanedReq = activeRequest;
      orphanedReq.disconnected = true;
      orphanedReq.socket = null;
      if (orphanedReq.isStreaming && orphanDrainMs > 0 && !orphanedReq.drainTimer) {
        orphanedReq.drainTimer = setTimeout(async () => {
          if (activeRequest !== orphanedReq || shuttingDown) {
            return;
          }
          await shutdown(server, { forceCloseSockets: true });
          process.exit(1);
        }, orphanDrainMs);
      }
    }
    if (activeStream?.socket === socket) {
      activeStream.socket = null;
      activeStream.orphaned = true;
      interruptOrphanedStream(server, activeStream);
    }
    scheduleIdleShutdown(server);
  }

  function routeNotification(server, message) {
    if (message.method === "turn/started" && activeStream) {
      activeStream.turnId = activeStream.turnId ?? message.params?.turn?.id ?? null;
      activeStream.threadId = activeStream.threadId ?? message.params?.threadId ?? null;
    }
    const target =
      (activeRequest && !activeRequest.disconnected ? activeRequest.socket : null) ??
      (activeStream && !activeStream.orphaned ? activeStream.socket : null);
    if (target) {
      send(target, message);
    }
    if (message.method !== "turn/completed") return;
    const threadId = message.params?.threadId;
    if (!activeStream && activeRequest?.isStreaming) {
      if (!threadId || threadId === activeRequest.params.threadId) activeRequest.streamCompleted = true;
      else activeRequest.completedThreadIds.add(threadId);
    } else if (activeStream && (!threadId || activeStream.threadIds.has(threadId))) {
      const finished = activeStream;
      clearActiveStream(server, finished);
      if (activeRequest?.token === finished.token) activeRequest = null;
    }
  }

  const server = net.createServer((socket) => {
    if (shuttingDown) {
      socket.destroy();
      return;
    }
    sockets.add(socket);
    clearIdleTimer();
    socket.setEncoding("utf8");
    let buffer = "";

    socket.on("data", async (chunk) => {
      buffer += chunk;
      let newlineIndex = buffer.indexOf("\n");
      while (newlineIndex !== -1) {
        const line = buffer.slice(0, newlineIndex);
        buffer = buffer.slice(newlineIndex + 1);
        newlineIndex = buffer.indexOf("\n");

        if (!line.trim()) {
          continue;
        }

        let message;
        try {
          message = JSON.parse(line);
        } catch (error) {
          send(socket, { id: null, error: buildJsonRpcError(-32700, `Invalid JSON: ${error.message}`) });
          continue;
        }

        if (shuttingDown) {
          if (message.id !== undefined) {
            send(socket, {
              id: message.id,
              error: buildJsonRpcError(BROKER_BUSY_RPC_CODE, "Shared Codex broker is shutting down.")
            });
          }
          continue;
        }

        if (message.id !== undefined && message.method === "initialize") {
          send(socket, { id: message.id, result: { userAgent: "codex-plugin-agy-broker" } });
          continue;
        }

        if (message.method === "initialized" && message.id === undefined) {
          continue;
        }

        if (message.id !== undefined && message.method === "broker/shutdown") {
          const otherBusy =
            sockets.size > 1 ||
            (activeRequest && activeRequest.socket !== socket) ||
            (activeStream && activeStream.socket !== socket);
          if (otherBusy) {
            send(socket, { id: message.id, result: { shutdown: false, deferred: true, reason: "busy" } });
            continue;
          }
          shuttingDown = true;
          clearIdleTimer();
          closeServerOnce(server);
          try { await clearBrokerSessionIfMatching(cwd, endpoint); } catch {}
          send(socket, { id: message.id, result: { shutdown: true, deferred: false } });
          await shutdown(server, { skipClearSession: true });
          process.exit(0);
        }

        if (message.id === undefined) {
          continue;
        }

        const allowInterruptDuringActiveStream =
          message?.method === "turn/interrupt" &&
          activeStream &&
          !activeStream.orphaned &&
          activeStream.socket !== socket &&
          !activeRequest;

        if (
          ((activeRequest && activeRequest.socket !== socket) || (activeStream && activeStream.socket !== socket)) &&
          !allowInterruptDuringActiveStream
        ) {
          send(socket, {
            id: message.id,
            error: buildJsonRpcError(BROKER_BUSY_RPC_CODE, "Shared Codex broker is busy.")
          });
          continue;
        }

        if (allowInterruptDuringActiveStream) {
          try {
            const result = await appClient.request(message.method, message.params ?? {});
            send(socket, { id: message.id, result });
          } catch (error) {
            send(socket, { id: message.id, error: buildJsonRpcError(error.rpcCode ?? -32000, error.message) });
          }
          continue;
        }

        const isStreaming = STREAMING_METHODS.has(message.method);
        const token = ++requestSeq;
        const req = {
          token,
          socket,
          method: message.method,
          params: message.params ?? {},
          isStreaming,
          completedThreadIds: new Set(),
          streamCompleted: false,
          disconnected: false,
          drainTimer: null
        };
        activeRequest = req;

        try {
          const timeoutOpt = isStreaming ? { timeoutMs: streamStartTimeoutMs } : {};
          const result = await appClient.request(message.method, req.params, timeoutOpt);
          clearRequestDrainTimer(req);
          if (activeRequest?.token === token) {
            activeRequest = null;
          }
          const orphaned = req.disconnected || socket.destroyed || !sockets.has(socket);
          if (!orphaned) send(socket, { id: message.id, result });

          const threadIds = buildStreamThreadIds(message.method, req.params, result);
          const completed = req.streamCompleted || [...threadIds].some((id) => req.completedThreadIds.has(id));
          const inProgress = !result?.turn?.status || result.turn.status === "inProgress";
          if (isStreaming && inProgress && !completed) {
            const reviewThreadId = message.method === "review/start" && result?.reviewThreadId;
            activeStream = {
              token, socket: orphaned ? null : socket, orphaned, threadIds,
              threadId: reviewThreadId || req.params.threadId || null,
              turnId: result?.turn?.id ?? null, interruptSent: false, drainTimer: null
            };
            if (orphaned) interruptOrphanedStream(server, activeStream);
          } else {
            scheduleIdleShutdown(server);
          }
        } catch (error) {
          clearRequestDrainTimer(req);
          if (activeRequest?.token === token) {
            activeRequest = null;
          }
          if (!req.disconnected && !socket.destroyed && sockets.has(socket)) {
            send(socket, { id: message.id, error: buildJsonRpcError(error.rpcCode ?? -32000, error.message) });
          }
          if (isStreaming && /timed out/i.test(error?.message || "") && !shuttingDown) {
            await shutdown(server, { forceCloseSockets: true });
            process.exit(1);
          }
          scheduleIdleShutdown(server);
        }
      }
    });

    socket.on("close", () => handleSocketDisconnect(server, socket));
    socket.on("error", () => handleSocketDisconnect(server, socket));
  });

  appClient.setNotificationHandler((message) => routeNotification(server, message));

  process.on("SIGTERM", async () => {
    await shutdown(server);
    process.exit(0);
  });

  process.on("SIGINT", async () => {
    await shutdown(server);
    process.exit(0);
  });

  server.listen(listenTarget.path, () => {
    scheduleIdleShutdown(server);
  });

  appClient.exitPromise.then(async () => {
    if (shuttingDown) {
      return;
    }
    await shutdown(server, { forceCloseSockets: true });
    process.exit(1);
  });
}

main().catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
});
