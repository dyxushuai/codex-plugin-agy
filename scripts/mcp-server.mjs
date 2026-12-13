#!/usr/bin/env node

import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import readline from "node:readline";
import { fileURLToPath } from "node:url";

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
  sendBrokerShutdown
} from "../lib/broker-lifecycle.mjs";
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
        cwd: { type: "string" },
        source: { type: "string", description: "Optional path to a .jsonl transcript." }
      }
    }
  }
];

const MCP_TOOL_MAP = new Map(MCP_TOOLS.map((tool) => [tool.name, tool]));
const MCP_SHUTDOWN_DRAIN_MS = 3000;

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
      const validatedArgs = toolDef ? validateToolArguments(toolDef, args) : (args ?? {});
      const effectiveCwd = validatedArgs.cwd ? path.resolve(process.cwd(), validatedArgs.cwd) : process.cwd();
      onWorkspaceTouched?.(resolveWorkspaceRoot(effectiveCwd));
      const callArgs = options.signal
        ? { ...validatedArgs, cwd: effectiveCwd, signal: options.signal }
        : { ...validatedArgs, cwd: effectiveCwd };
      const outcome = await fn(callArgs);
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
  for (const workspaceRoot of workspaces) {
    try {
      const brokerSession = loadBrokerSession(workspaceRoot);
      if (!brokerSession?.endpoint) {
        continue;
      }
      const res = await sendBrokerShutdown(brokerSession.endpoint, options.shutdownTimeoutMs).catch(() => ({
        ok: false,
        shutdown: false,
        deferred: false,
        stale: false,
        reason: "error"
      }));
      if (!res.shutdown && !res.stale) {
        continue;
      }
      await cleanupBrokerSessionIfMatching(workspaceRoot, brokerSession, options.lockOptions);
    } catch (error) {
      if (options.onError) {
        options.onError(workspaceRoot, error);
      } else {
        const message = error instanceof Error ? error.message : String(error);
        process.stderr.write(`[codex-mcp] Failed to clean up broker for ${workspaceRoot}: ${message}\n`);
      }
    }
  }
}

function writeMessage(msg) {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

function runStdioServer() {
  const touchedWorkspaces = new Set();
  const { handleMessage, cancelAll } = createMcpServer({
    onWorkspaceTouched(workspaceRoot) {
      if (workspaceRoot) {
        touchedWorkspaces.add(workspaceRoot);
      }
    }
  });

  let shuttingDown = false;
  const activeRequests = new Set();

  async function shutdownAndExit(code = 0, { cancelActive = false } = {}) {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    let drainTimer = null;
    try {
      if (cancelActive) {
        cancelAll("MCP server shutting down.");
        await Promise.race([
          Promise.allSettled([...activeRequests]),
          new Promise((resolve) => {
            drainTimer = setTimeout(resolve, MCP_SHUTDOWN_DRAIN_MS);
          })
        ]);
      } else {
        await Promise.allSettled([...activeRequests]);
      }
      await shutdownTouchedWorkspaces(touchedWorkspaces).catch((error) => {
        const message = error instanceof Error ? error.message : String(error);
        process.stderr.write(`[codex-mcp] Shutdown cleanup error: ${message}\n`);
      });
    } finally {
      if (drainTimer) {
        clearTimeout(drainTimer);
      }
      process.exit(code);
    }
  }

  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) {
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
      if (response) {
        writeMessage(response);
      }
    })().finally(() => {
      activeRequests.delete(task);
    });
    activeRequests.add(task);
  });

  rl.on("close", () => {
    void shutdownAndExit(0, { cancelActive: false });
  });

  process.on("SIGTERM", () => {
    void shutdownAndExit(0, { cancelActive: true });
  });

  process.on("SIGINT", () => {
    void shutdownAndExit(0, { cancelActive: true });
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runStdioServer();
}
