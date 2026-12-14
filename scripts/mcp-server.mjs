#!/usr/bin/env node

import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import readline from "node:readline";

import {
  actionAdversarialReview,
  actionCancel,
  actionResult,
  actionReview,
  actionSetup,
  actionStatus,
  actionTask,
  actionTransfer
} from "../lib/actions.mjs";
import {
  cleanupBrokerSessionIfMatching,
  loadBrokerSession,
  resolveCodexHomeScope,
  sendBrokerShutdown
} from "../lib/broker-lifecycle.mjs";
import { isMainModule } from "../lib/fs.mjs";
import { getSessionId, runWithSessionContext } from "../lib/session-context.mjs";
import { resolveWorkspaceRoot } from "../lib/workspace.mjs";

const PLUGIN_MANIFEST = JSON.parse(
  fs.readFileSync(new URL("../plugin.json", import.meta.url), "utf8")
);

export const MCP_TOOLS = [
  {
    name: "review",
    description: "Run an independent Codex code review on working-tree changes or a branch diff.",
    inputSchema: {
      type: "object",
      properties: {
        sessionId: { type: "string" },
        cwd: { type: "string", description: "Working directory or repository path." },
        base: { type: "string", description: "Base Git ref to diff against." },
        scope: { type: "string", enum: ["auto", "working-tree", "branch"], description: "Review scope." },
        model: { type: "string", description: "Optional Codex model override." },
        sandbox: { type: "string", enum: ["auto", "read-only", "workspace-write", "danger-full-access"] },
        background: { type: "boolean", description: "Run detached in the background and return a job ID." }
      }
    }
  },
  {
    name: "adversarial_review",
    description: "Run a skeptical adversarial Codex review producing structured findings.",
    inputSchema: {
      type: "object",
      properties: {
        sessionId: { type: "string" },
        cwd: { type: "string" },
        base: { type: "string" },
        scope: { type: "string", enum: ["auto", "working-tree", "branch"] },
        focusText: { type: "string", description: "Optional risk or area focus." },
        model: { type: "string" },
        sandbox: { type: "string", enum: ["auto", "read-only", "workspace-write", "danger-full-access"] },
        background: { type: "boolean" }
      }
    }
  },
  {
    name: "rescue",
    description: "Delegate an investigation, diagnosis, or fix task to Codex.",
    inputSchema: {
      type: "object",
      properties: {
        sessionId: { type: "string" },
        cwd: { type: "string" },
        prompt: { type: "string", description: "Task instructions for Codex." },
        write: { type: "boolean", description: "Allow workspace edits instead of read-only mode." },
        resume: { type: "boolean", description: "Resume the latest Codex task thread." },
        fresh: { type: "boolean", description: "Force a new thread." },
        model: { type: "string" },
        effort: { type: "string", enum: ["none", "minimal", "low", "medium", "high", "xhigh"] },
        sandbox: { type: "string", enum: ["auto", "read-only", "workspace-write", "danger-full-access"] },
        background: { type: "boolean" }
      }
    }
  },
  {
    name: "status",
    description: "Check active and recent Codex jobs for this workspace.",
    inputSchema: {
      type: "object",
      properties: {
        sessionId: { type: "string" },
        cwd: { type: "string" },
        jobId: { type: "string" },
        all: { type: "boolean" },
        wait: { type: "boolean" },
        timeoutMs: { type: "number" },
        pollIntervalMs: { type: "number" }
      }
    }
  },
  {
    name: "result",
    description: "Retrieve the stored output of a completed Codex job.",
    inputSchema: {
      type: "object",
      properties: {
        sessionId: { type: "string" },
        cwd: { type: "string" },
        jobId: { type: "string" }
      }
    }
  },
  {
    name: "cancel",
    description: "Cancel an active Codex background job and interrupt its turn.",
    inputSchema: {
      type: "object",
      properties: {
        sessionId: { type: "string" },
        cwd: { type: "string" },
        jobId: { type: "string" }
      }
    }
  },
  {
    name: "setup",
    description: "Inspect Codex readiness, sandbox policy, and configure the stop-time review gate.",
    inputSchema: {
      type: "object",
      properties: {
        cwd: { type: "string" },
        enableReviewGate: { type: "boolean" },
        disableReviewGate: { type: "boolean" },
        sandboxMode: { type: "string", enum: ["auto", "read-only", "workspace-write", "danger-full-access"] }
      }
    }
  },
  {
    name: "transfer",
    description: "Transfer an Antigravity or Claude session transcript into a persistent Codex thread.",
    inputSchema: {
      type: "object",
      properties: {
        sessionId: { type: "string" },
        transcriptPath: { type: "string" },
        cwd: { type: "string" },
        source: { type: "string", description: "Optional path to a .jsonl transcript." }
      }
    }
  }
];

const MCP_TOOL_MAP = new Map(MCP_TOOLS.map((tool) => [tool.name, tool]));

function requiresMcpSessionId(name, args = {}, transcriptPath = null) {
  if (name === "result" || name === "cancel") return true;
  if (name === "status") return !args.all;
  if (name === "rescue") return Boolean(args.resume || args.background);
  if (name === "review" || name === "adversarial_review") return Boolean(args.background);
  if (name === "transfer") return !args.source && !transcriptPath;
  return false;
}
const MCP_SHUTDOWN_DRAIN_MS = 3000;
// Leave time for direct app-server close (50 ms EOF + 500 ms TERM + 200 ms KILL).
const MCP_ESCALATION_DRAIN_MS = 1000;

function validateToolArguments(toolDef, rawArgs) {
  const input = rawArgs === undefined || rawArgs === null ? {} : rawArgs;
  if (typeof input !== "object" || Array.isArray(input)) {
    throw new Error(`Invalid arguments for tool "${toolDef.name}": expected an object.`);
  }
  const properties = toolDef.inputSchema?.properties ?? {};
  const sanitized = {};
  for (const [key, spec] of Object.entries(properties)) {
    if (!Object.hasOwn(input, key) || input[key] === undefined) {
      continue;
    }
    const val = input[key];
    if (spec.type === "boolean" && typeof val !== "boolean") {
      throw new Error(`Invalid argument "${key}" for tool "${toolDef.name}": expected boolean, got ${typeof val}.`);
    }
    if (spec.type === "string") {
      if (typeof val !== "string") {
        throw new Error(`Invalid argument "${key}" for tool "${toolDef.name}": expected string, got ${typeof val}.`);
      }
      if (key === "sessionId") {
        const trimmed = val.trim();
        if (!trimmed) {
          throw new Error(`Invalid argument "sessionId" for tool "${toolDef.name}": must be a non-empty string.`);
        }
        sanitized[key] = trimmed;
        continue;
      }
      if (Array.isArray(spec.enum) && !spec.enum.includes(val)) {
        throw new Error(
          `Invalid argument "${key}" for tool "${toolDef.name}": "${val}" must be one of ${spec.enum.join(", ")}.`
        );
      }
    }
    if (spec.type === "number" && (typeof val !== "number" || !Number.isFinite(val))) {
      throw new Error(`Invalid argument "${key}" for tool "${toolDef.name}": expected finite number.`);
    }
    sanitized[key] = val;
  }
  return sanitized;
}

function buildJsonRpcResponse(id, result) {
  return { jsonrpc: "2.0", id, result };
}

function buildJsonRpcError(id, code, message, data) {
  return {
    jsonrpc: "2.0",
    id,
    error: data === undefined ? { code, message } : { code, message, data }
  };
}

export function createMcpServer({
  actions = {
    review: actionReview,
    adversarial_review: actionAdversarialReview,
    rescue: actionTask,
    status: actionStatus,
    result: actionResult,
    cancel: actionCancel,
    setup: actionSetup,
    transfer: actionTransfer
  },
  onWorkspaceTouched = null
} = {}) {
  const activeControllers = new Map();

  function cancelAll(reason = "MCP server shutting down.") {
    for (const controller of activeControllers.values()) {
      controller.abort(new Error(reason));
    }
  }

  async function dispatchToolCall(name, args = {}, options = {}) {
    const fn = actions[name];
    const toolDef = MCP_TOOL_MAP.get(name);
    if (!fn) {
      return {
        content: [{ type: "text", text: `Unknown tool: ${name}` }],
        isError: true
      };
    }

    try {
      const { sessionId, transcriptPath, ...validatedArgs } = toolDef ? validateToolArguments(toolDef, args) : (args ?? {});
      if (requiresMcpSessionId(name, validatedArgs, transcriptPath) && !(sessionId ?? getSessionId())) {
        throw new Error(
          `Missing conversation sessionId for MCP tool "${name}". Ensure the PreToolUse session hook is enabled or pass sessionId explicitly (or all: true for status).`
        );
      }
      const effectiveCwd = validatedArgs.cwd ? path.resolve(process.cwd(), validatedArgs.cwd) : process.cwd();
      const workspaceRoot = resolveWorkspaceRoot(effectiveCwd);
      onWorkspaceTouched?.(workspaceRoot, resolveCodexHomeScope(process.env, workspaceRoot).codexHome);
      const callArgs = options.signal
        ? { ...validatedArgs, cwd: effectiveCwd, signal: options.signal }
        : { ...validatedArgs, cwd: effectiveCwd };
      const outcome = await runWithSessionContext({ sessionId, transcriptPath }, () => fn(callArgs));
      return {
        content: [{ type: "text", text: outcome.rendered ?? "" }],
        structuredContent: outcome.payload,
        isError: Boolean(outcome.exitStatus && outcome.exitStatus !== 0)
      };
    } catch (error) {
      return {
        content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }],
        isError: true
      };
    }
  }

  async function handleMessage(message) {
    if (!message || typeof message !== "object") {
      return buildJsonRpcError(null, -32600, "Invalid Request");
    }

    const { id, method, params } = message;

    if (id === undefined) {
      if (method === "notifications/cancelled" && params?.requestId !== undefined) {
        const controller = activeControllers.get(params.requestId);
        controller?.abort(new Error(params.reason || "Request cancelled by MCP client."));
      }
      return null;
    }

    switch (method) {
      case "initialize":
        return buildJsonRpcResponse(id, {
          protocolVersion: params?.protocolVersion ?? "2024-11-05",
          capabilities: { tools: {} },
          serverInfo: {
            name: "codex-plugin-agy",
            version: PLUGIN_MANIFEST.version ?? "0.1.0"
          }
        });

      case "ping":
        return buildJsonRpcResponse(id, {});

      case "tools/list":
        return buildJsonRpcResponse(id, { tools: MCP_TOOLS });

      case "tools/call": {
        const toolName = params?.name;
        if (typeof toolName !== "string" || !toolName) {
          return buildJsonRpcError(id, -32602, "Missing tool name.");
        }
        const controller = new AbortController();
        activeControllers.set(id, controller);
        try {
          const toolResult = await dispatchToolCall(toolName, params?.arguments, { signal: controller.signal });
          return buildJsonRpcResponse(id, toolResult);
        } finally {
          activeControllers.delete(id);
        }
      }

      default:
        return buildJsonRpcError(id, -32601, `Method not found: ${method}`);
    }
  }

  return { handleMessage, cancelAll };
}

export async function shutdownTouchedWorkspaces(workspaces, options = {}) {
  const baseEnv = options.env ?? process.env;
  for (const entry of workspaces) {
    const workspaceRoot = typeof entry === "string" ? entry : entry?.workspaceRoot;
    const codexHome = typeof entry === "object" && typeof entry?.codexHome === "string" && entry.codexHome.length > 0
      ? entry.codexHome
      : null;
    if (!workspaceRoot) continue;
    const effectiveEnv = codexHome ? { ...baseEnv, CODEX_HOME: codexHome } : baseEnv;
    try {
      const brokerSession = loadBrokerSession(workspaceRoot, effectiveEnv);
      if (!brokerSession?.endpoint) continue;
      const res = await sendBrokerShutdown(brokerSession.endpoint, options.shutdownTimeoutMs).catch(() => ({
        ok: false, shutdown: false, deferred: false, stale: false, reason: "error"
      }));
      if (!res.shutdown && !res.stale) continue;
      await cleanupBrokerSessionIfMatching(workspaceRoot, brokerSession, { ...options.lockOptions, env: effectiveEnv });
    } catch (error) {
      if (options.onError) options.onError(workspaceRoot, error);
      else process.stderr.write(`[codex-mcp] Failed to clean up broker for ${workspaceRoot}: ${error instanceof Error ? error.message : String(error)}\n`);
    }
  }
}

function writeMessage(msg) {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

function runStdioServer() {
  const touchedWorkspaces = new Map();
  const { handleMessage, cancelAll } = createMcpServer({
    onWorkspaceTouched(workspaceRoot, codexHome = null) {
      if (workspaceRoot) touchedWorkspaces.set(`${workspaceRoot}\0${codexHome ?? ""}`, { workspaceRoot, codexHome });
    }
  });

  const activeRequests = new Set();
  let shutdownPromise = null;
  let escalated = false;
  let escalationTimer;
  let finishDrain;

  async function drainAndExit() {
    let drainTimer;
    try {
      await Promise.race([
        Promise.allSettled(activeRequests),
        new Promise((resolve) => {
          finishDrain = resolve;
          drainTimer = setTimeout(resolve, MCP_SHUTDOWN_DRAIN_MS);
        })
      ]);
    } finally {
      clearTimeout(drainTimer);
      clearTimeout(escalationTimer);
      finishDrain = null;
    }
    await shutdownTouchedWorkspaces(touchedWorkspaces.values());
    process.exit(0);
  }

  function shutdown(signal = false) {
    cancelAll();
    if (shutdownPromise && signal && !escalated && finishDrain) {
      escalated = true;
      escalationTimer = setTimeout(finishDrain, MCP_ESCALATION_DRAIN_MS);
    }
    shutdownPromise ??= drainAndExit();
  }

  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (shutdownPromise || !trimmed) {
      return;
    }
    let task;
    task = (async () => {
      let parsed;
      try {
        parsed = JSON.parse(trimmed);
      } catch (error) {
        writeMessage(buildJsonRpcError(null, -32700, `Parse error: ${error.message}`));
        return;
      }
      const response = await handleMessage(parsed);
      if (response && !process.stdout.destroyed) {
        writeMessage(response);
      }
    })().finally(() => {
      activeRequests.delete(task);
    });
    activeRequests.add(task);
  });

  rl.on("close", () => shutdown());
  process.stdout.on("error", () => shutdown());
  process.stdout.on("close", () => shutdown());
  process.on("SIGTERM", () => shutdown(true));
  process.on("SIGINT", () => shutdown(true));
}

if (isMainModule(process.argv[1], import.meta.url)) {
  runStdioServer();
}
