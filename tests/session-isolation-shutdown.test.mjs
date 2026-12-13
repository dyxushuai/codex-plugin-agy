import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { createTempDir, readJsonFile } from "../lib/fs.mjs";
import { createCompanionJob, enqueueBackgroundJob } from "../lib/job-runner.mjs";
import { getSessionId, resolveSessionContext } from "../lib/session-context.mjs";
import { createJobFiles, readJobFile, resolveJobFile } from "../lib/state.mjs";
import { createMcpServer, MCP_TOOLS } from "../scripts/mcp-server.mjs";

function workspace(t) {
  const cwd = createTempDir("agy-session-");
  const previous = process.env.PLUGIN_DATA;
  process.env.PLUGIN_DATA = path.join(cwd, "data");
  t.after(() => {
    if (previous === undefined) delete process.env.PLUGIN_DATA;
    else process.env.PLUGIN_DATA = previous;
    fs.rmSync(cwd, { recursive: true, force: true });
  });
  return cwd;
}

async function call(server, id, name, args) {
  const { result } = await server.handleMessage({ id, method: "tools/call", params: { name, arguments: args } });
  return result;
}

test("registered PreToolUse hook binds host conversationId unconditionally via symlink", (t) => {
  const cwd = workspace(t);
  const manifest = readJsonFile(new URL("../hooks.json", import.meta.url));
  const group = Object.values(manifest).flatMap((entry) => entry.PreToolUse ?? [])
    .find((entry) => entry.matcher === "mcp_codex_companion_.*");
  assert.ok(group);
  assert.equal(group.hooks[0].command, "node ./scripts/hooks/pre-tool-session.mjs");
  const link = path.join(cwd, "linked-hook.mjs");
  fs.symlinkSync(fileURLToPath(new URL("../scripts/hooks/pre-tool-session.mjs", import.meta.url)), link);
  const sessionId = "chat-a";
  const transcriptPath = path.join(cwd, "chat-a.jsonl");
  function invoke(tool, args = {}, fields = {}) {
    const input = {
      workspacePaths: [cwd], conversationId: sessionId, transcriptPath,
      toolCall: { name: "mcp_codex_companion_" + tool, args }, ...fields
    };
    const child = spawnSync(process.execPath, [link], { input: JSON.stringify(input), encoding: "utf8" });
    assert.equal(child.status, 0, child.stderr);
    return JSON.parse(child.stdout);
  }

  assert.deepEqual(invoke("rescue", { prompt: "check" }), { decision: "allow", overwrite: { sessionId } });
  invoke("status", {}, { transcriptPath: null });
  assert.equal(resolveSessionContext(cwd, { AGY_CODEX_SESSION_ID: sessionId }).transcriptPath, transcriptPath);
  assert.deepEqual(invoke("transfer", {}, { cwd }), { decision: "allow", overwrite: { sessionId, transcriptPath } });
  assert.deepEqual(invoke("transfer", { source: "explicit.jsonl" }).overwrite, { sessionId });
  assert.deepEqual(invoke("transfer", { sessionId: "other", transcriptPath: "other.jsonl" }).overwrite, { sessionId });
  assert.deepEqual(invoke("status", { sessionId: "other" }).overwrite, { sessionId });
  assert.deepEqual(invoke("status", { sessionId: "   " }).overwrite, { sessionId });
  assert.deepEqual(invoke("review", {}, { conversationId: null }).overwrite ?? {}, {});
});

test("MCP validates conversation identity for each session-aware tool", async () => {
  const server = createMcpServer();
  for (const name of ["review", "adversarial_review", "rescue", "status", "result", "cancel", "transfer"]) {
    const tool = MCP_TOOLS.find((entry) => entry.name === name);
    assert.equal(tool.inputSchema.properties.sessionId?.type, "string", name);
    const result = await call(server, name, name, { sessionId: 42 });
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /sessionId.*expected string/);
  }
  const result = await call(server, 1, "transfer", { transcriptPath: [] });
  assert.match(result.content[0].text, /transcriptPath.*expected string/);
});

test("overlapping MCP requests isolate job identity, transcript and detached worker env", async (t) => {
  const cwd = workspace(t);
  const fallback = { AGY_CODEX_SESSION_ID: "shared-server" };
  const workers = [];
  const server = createMcpServer({
    actions: {
      async transfer({ cwd }) {
        await new Promise((resolve) => setImmediate(resolve));
        const job = createCompanionJob({ prefix: "task", kind: "task", title: "Check", workspaceRoot: cwd, jobClass: "task" });
        await enqueueBackgroundJob(cwd, job, {}, {
          spawnImpl(_command, args, options) {
            workers.push({ id: job.id, sessionId: options.env.AGY_CODEX_SESSION_ID, worker: args[1] });
            return { pid: 999991 };
          }
        });
        const context = resolveSessionContext(cwd);
        return { payload: { id: job.id, sessionId: getSessionId(fallback), transcriptPath: context?.transcriptPath } };
      }
    }
  });
  const sessions = ["chat-a", "chat-b"];
  const replies = await Promise.all(sessions.map((sessionId) =>
    call(server, sessionId, "transfer", { cwd, sessionId, transcriptPath: sessionId + ".jsonl" })
  ));
  for (const [index, sessionId] of sessions.entries()) {
    const response = replies[index];
    assert.equal(response.isError, false, response.content[0].text);
    const { id } = response.structuredContent;
    assert.deepEqual(response.structuredContent, { id, sessionId, transcriptPath: sessionId + ".jsonl" });
    assert.equal(readJobFile(resolveJobFile(cwd, id)).sessionId, sessionId);
    assert.deepEqual(workers.find((entry) => entry.id === id), { id, sessionId, worker: "task-worker" });
  }
  assert.equal(getSessionId(fallback), "shared-server");
});

test("MCP status filters actual workspace jobs per conversation and transfer prefers explicit source", async (t) => {
  const cwd = workspace(t);
  const server = createMcpServer();
  for (const sessionId of ["chat-a", "chat-b"]) {
    const id = "job-" + sessionId;
    createJobFiles(cwd, id, { id, sessionId, status: "completed", updatedAt: "2026-12-13T00:00:00.000Z" });
  }
  for (const sessionId of ["chat-a", "chat-b"]) {
    const reply = await call(server, sessionId, "status", { sessionId, cwd });
    assert.equal(reply.structuredContent.latestFinished.id, "job-" + sessionId);
  }
  const args = { cwd, sessionId: "chat-a", transcriptPath: "injected.jsonl" };
  const injected = await call(server, 1, "transfer", args);
  assert.match(injected.content[0].text, /file not found: .*injected\.jsonl/);
  const explicit = await call(server, 2, "transfer", { ...args, source: "explicit.jsonl" });
  assert.match(explicit.content[0].text, /file not found: .*explicit\.jsonl/);
});
