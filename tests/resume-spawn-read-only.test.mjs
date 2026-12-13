import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { PassThrough } from "node:stream";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { loadBrokerSession, sendBrokerShutdown } from "../lib/broker-lifecycle.mjs";
import { CodexAppServerClient } from "../lib/app-server.mjs";
import { applyTurnNotification, createTurnCaptureState } from "../lib/codex-turn.mjs";
import { importExternalAgentSession, runAppServerTurn } from "../lib/codex.mjs";
import { collectReviewContext } from "../lib/git.mjs";
import { enqueueBackgroundJob } from "../lib/job-runner.mjs";
import { listJobs, readJobFile, resolveJobFile } from "../lib/state.mjs";
import { extractLastAgyTurn } from "../lib/transcript.mjs";
import { evaluateStopReviewGate } from "../scripts/hooks/stop-review-gate.mjs";

const MCP_SERVER_PATH = path.resolve(import.meta.dirname, "..", "scripts", "mcp-server.mjs");

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeFakeCodex(binDir, body) {
  const codexPath = path.join(binDir, "codex");
  fs.writeFileSync(codexPath, `#!/usr/bin/env node\n${body}\n`, { encoding: "utf8", mode: 0o755 });
  return codexPath;
}

function withEnv(vars, fn) {
  const previous = {};
  for (const [key, value] of Object.entries(vars)) {
    previous[key] = process.env[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    });
}

test("resume fails closed if server retains broader sandbox permissions", { timeout: 15000 }, async () => {
  const dir = makeTempDir("agy-resume-sb-");
  const binDir = path.join(dir, "bin");
  const wsRw = path.join(dir, "ws-rw");
  const wsRo = path.join(dir, "ws-ro");
  const callsLog = path.join(dir, "rpc-calls.log");
  fs.mkdirSync(binDir, { recursive: true });
  fs.mkdirSync(wsRw, { recursive: true });
  fs.mkdirSync(wsRo, { recursive: true });

  writeFakeCodex(
    binDir,
    `
const fs = require("node:fs");
const rl = require("node:readline").createInterface({ input: process.stdin });
if (process.argv.includes("--version")) { console.log("codex-cli 0.177.4"); process.exit(0); }
if (process.argv.includes("app-server") && process.argv.includes("--help")) { console.log("ok"); process.exit(0); }
const send = (msg) => process.stdout.write(JSON.stringify(msg) + "\\n");
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.id == null) return;
  fs.appendFileSync(${JSON.stringify(callsLog)}, msg.method + "\\n");
  if (msg.method === "initialize") return send({ id: msg.id, result: { userAgent: "fake" } });
  if (msg.method === "thread/resume") {
    const mode = process.env.FAKE_RESUME_SANDBOX || "workspaceWrite";
    return send({ id: msg.id, result: { thread: { id: msg.params.threadId }, sandbox: { type: mode } } });
  }
  if (msg.method === "turn/start") {
    send({ id: msg.id, result: { turn: { id: "turn-1", status: "inProgress" } } });
    send({ method: "item/completed", params: { threadId: msg.params.threadId, turnId: "turn-1", item: { id: "m1", type: "agentMessage", phase: "final_answer", text: "ok" } } });
    send({ method: "turn/completed", params: { threadId: msg.params.threadId, turn: { id: "turn-1", status: "completed" } } });
    return;
  }
  send({ id: msg.id, result: {} });
});`
  );

  const pdata = path.join(dir, "pdata");
  try {
    await withEnv(
      { PATH: `${binDir}:${process.env.PATH}`, PLUGIN_DATA: pdata, FAKE_RESUME_SANDBOX: "workspaceWrite" },
      async () => {
        await assert.rejects(
          () => runAppServerTurn(wsRw, { resumeThreadId: "th-rw-1", prompt: "inspect only", sandbox: "read-only" }),
          /Cannot resume thread th-rw-1 with "read-only" sandbox.*workspaceWrite/
        );
        const logged = fs.readFileSync(callsLog, "utf8");
        assert.equal(logged.includes("turn/start"), false);
      }
    );

    await withEnv(
      { PATH: `${binDir}:${process.env.PATH}`, PLUGIN_DATA: pdata, FAKE_RESUME_SANDBOX: "readOnly" },
      async () => {
        const result = await runAppServerTurn(wsRo, { resumeThreadId: "th-rw-1", prompt: "inspect only", sandbox: "read-only" });
        assert.equal(result.status, 0);
        assert.equal(result.finalMessage, "ok");
      }
    );
  } finally {
    await withEnv({ PLUGIN_DATA: pdata }, async () => {
      for (const w of [wsRw, wsRo]) {
        const session = loadBrokerSession(w);
        if (session?.endpoint) await sendBrokerShutdown(session.endpoint).catch(() => {});
      }
    }).catch(() => {});
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("async worker spawn failure marks job failed and does not crash MCP server", { timeout: 15000 }, async () => {
  const dir = makeTempDir("agy-async-spawn-");
  const binDir = path.join(dir, "bin");
  const ws = path.join(dir, "ws");
  const pdata = path.join(dir, "pdata");
  fs.mkdirSync(binDir, { recursive: true });
  fs.mkdirSync(ws, { recursive: true });

  await withEnv({ PLUGIN_DATA: pdata }, async () => {
    const job = { id: "async-err-1", kind: "task", jobClass: "task", title: "Task", workspaceRoot: ws, summary: "s" };
    await assert.rejects(
      () =>
        enqueueBackgroundJob(ws, job, { cwd: ws, prompt: "fail async", jobId: job.id }, {
          spawnImpl: () => {
            const child = new EventEmitter();
            child.unref = () => {};
            setImmediate(() => child.emit("error", Object.assign(new Error("spawn ENOENT"), { code: "ENOENT" })));
            return child;
          }
        }),
      /spawn ENOENT/
    );
    assert.equal(readJobFile(resolveJobFile(ws, job.id)).status, "failed");
    assert.equal(listJobs(ws).find((entry) => entry.id === job.id)?.status, "failed");
  });

  // Real MCP server subprocess: rmdir empty cwd right before background worker spawn triggers async ENOENT
  writeFakeCodex(
    binDir,
    `
const fs = require("node:fs");
if (process.argv.includes("--version")) { console.log("codex-cli 0.177.4"); process.exit(0); }
if (process.argv.includes("app-server") && process.argv.includes("--help")) {
  if (process.env.DROP_CWD_ON_HELP) { fs.rmdirSync(process.env.DROP_CWD_ON_HELP); }
  console.log("ok");
  process.exit(0);
}`
  );
  const dropWs = path.join(dir, "drop-ws");
  fs.mkdirSync(dropWs, { recursive: true });
  const mcpProc = spawn(process.execPath, [MCP_SERVER_PATH], {
    stdio: ["pipe", "pipe", "pipe"],
    env: {
      ...process.env,
      PATH: `${binDir}:${process.env.PATH}`,
      PLUGIN_DATA: pdata,
      AGY_CODEX_SANDBOX: "danger-full-access",
      DROP_CWD_ON_HELP: dropWs
    }
  });
  const rl = readline.createInterface({ input: mcpProc.stdout });
  const rpc = (id, method, params) =>
    new Promise((resolve, reject) => {
      const onLine = (line) => {
        const msg = JSON.parse(line);
        if (msg.id !== id) return;
        rl.off("line", onLine);
        resolve(msg);
      };
      rl.on("line", onLine);
      mcpProc.once("exit", (code) => reject(new Error(`MCP exited early (${code})`)));
      mcpProc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });

  try {
    const init = await rpc(1, "initialize", { clientInfo: { name: "test", version: "1" }, capabilities: {} });
    assert.ok(init.result);
    const failedLaunch = await rpc(2, "tools/call", {
      name: "rescue",
      arguments: { cwd: dropWs, prompt: "should fail spawn", background: true, sessionId: "s-async" }
    });
    assert.equal(failedLaunch.result.isError, true);
    const ping = await rpc(3, "ping", {});
    assert.deepEqual(ping.result, {});
    await withEnv({ PLUGIN_DATA: pdata }, () => {
      const jobs = listJobs(dropWs);
      assert.equal(jobs[0]?.status, "failed");
    });
  } finally {
    rl.close();
    mcpProc.kill("SIGKILL");
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("malformed JSONL on direct client still terminates EOF-ignoring child during close", { timeout: 15000 }, async () => {
  const proc = Object.assign(new EventEmitter(), {
    pid: 424242,
    exitCode: null,
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough()
  });
  const events = [];
  proc.stdin.on("data", (chunk) => {
    for (const line of String(chunk).split(/\r?\n/).filter(Boolean)) {
      const { id, method } = JSON.parse(line);
      if (id != null && method === "initialize") proc.stdout.write(JSON.stringify({ id, result: {} }) + "\n");
    }
  });
  proc.stdin.on("end", () => events.push("EOF"));
  proc.kill = (sig) => {
    events.push(sig);
    if (sig === "SIGKILL") {
      proc.exitCode = 137;
      proc.emit("exit", null, "SIGKILL");
    }
  };

  const client = await CodexAppServerClient.connect(process.cwd(), { disableBroker: true, spawnImpl: () => proc });
  const req = client.request("thread/list", {});
  proc.stdout.write("{not-valid-json\n");
  await assert.rejects(() => req, /Failed to parse codex app-server JSONL/);
  await client.close({ graceMs: 10 });
  assert.deepEqual(events, process.platform === "win32" ? ["EOF"] : ["EOF", "SIGTERM", "SIGKILL"]);
});

test("stop gate requires positive read-only evidence and rejects unknown tools or malformed tool_calls", () => {
  const dir = makeTempDir("agy-stop-positive-");
  try {
    const runGateWithLines = (lines) => {
      const tPath = path.join(dir, `t-${Math.random().toString(16).slice(2)}.jsonl`);
      fs.writeFileSync(tPath, lines.map((entry) => JSON.stringify(entry)).join("\n") + "\n", "utf8");
      let spawned = false;
      const decision = evaluateStopReviewGate(
        { terminationReason: "NO_TOOL_CALL", cwd: dir, transcriptPath: tPath },
        {
          rootDir: dir,
          getConfigImpl: () => ({ stopReviewGate: true, sandboxMode: "read-only" }),
          getAvailabilityImpl: () => ({ available: true, detail: "ok" }),
          resolveSandboxImpl: () => ({ sandbox: "read-only" }),
          spawnSyncImpl: () => {
            spawned = true;
            return { status: 0, stdout: JSON.stringify({ rawOutput: "ALLOW: clean" }), stderr: "" };
          }
        }
      );
      return { turn: extractLastAgyTurn(tPath), spawned, decision };
    };

    const readOnly = runGateWithLines([
      { type: "USER_INPUT", content: "<USER_REQUEST>Read foo</USER_REQUEST>" },
      { type: "PLANNER_RESPONSE", content: "Done.", tool_calls: [{ name: "read_file" }] }
    ]);
    assert.equal(readOnly.turn.evidenceComplete, true);
    assert.equal(readOnly.spawned, false);

    const unknownTool = runGateWithLines([
      { type: "USER_INPUT", content: "<USER_REQUEST>Inspect</USER_REQUEST>" },
      { type: "PLANNER_RESPONSE", content: "Done.", tool_calls: [{ name: "exec_command" }] }
    ]);
    assert.equal(unknownTool.turn.hasUnverifiedTool, true);
    assert.equal(unknownTool.turn.evidenceComplete, false);
    assert.equal(unknownTool.spawned, true);

    const malformedCalls = runGateWithLines([
      { type: "USER_INPUT", content: "<USER_REQUEST>Inspect</USER_REQUEST>" },
      { type: "PLANNER_RESPONSE", content: "Done.", tool_calls: "read_file" }
    ]);
    assert.equal(malformedCalls.turn.evidenceComplete, false);
    assert.equal(malformedCalls.spawned, true);

    const nullElementCalls = runGateWithLines([
      { type: "USER_INPUT", content: "<USER_REQUEST>Inspect</USER_REQUEST>" },
      { type: "PLANNER_RESPONSE", content: "Done.", tool_calls: [null] }
    ]);
    assert.equal(nullElementCalls.turn.evidenceComplete, false);
    assert.equal(nullElementCalls.spawned, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("single untracked file larger than MAX_UNTRACKED_BYTES forces self-collect mode", () => {
  const dir = makeTempDir("agy-big-untracked-");
  try {
    const runGit = (args) => {
      const res = spawnSync("git", args, { cwd: dir, encoding: "utf8" });
      assert.equal(res.status, 0, res.stderr);
    };
    runGit(["init"]);
    runGit(["config", "user.name", "Test"]);
    runGit(["config", "user.email", "test@example.com"]);
    fs.writeFileSync(path.join(dir, "README.md"), "init\n", "utf8");
    runGit(["add", "README.md"]);
    runGit(["commit", "-m", "init"]);

    fs.writeFileSync(path.join(dir, "huge-untracked.txt"), "x".repeat(40 * 1024), "utf8");
    const ctx = collectReviewContext(dir, { mode: "working-tree", label: "working tree diff" });
    assert.equal(ctx.inputMode, "self-collect");
    assert.match(ctx.collectionGuidance, /Inspect the target diff yourself/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("transient willRetry error does not mask terminal turn error or pollute succeeded turns", () => {
  const progressA = [];
  const stateA = createTurnCaptureState("th-1", { onProgress: (event) => progressA.push(event) });
  applyTurnNotification(stateA, {
    method: "error",
    params: { willRetry: true, error: { message: "transient rate limit" } }
  });
  assert.equal(stateA.error, null);
  assert.equal(progressA.some((entry) => entry.phase === "failed"), false);
  applyTurnNotification(stateA, {
    method: "turn/completed",
    params: { threadId: "th-1", turn: { id: "turn-a", status: "failed", error: { message: "fatal quota exceeded" } } }
  });
  assert.deepEqual(stateA.error, { message: "fatal quota exceeded" });

  const stateB = createTurnCaptureState("th-2");
  applyTurnNotification(stateB, {
    method: "error",
    params: { willRetry: true, error: { message: "temporary disconnect" } }
  });
  applyTurnNotification(stateB, {
    method: "turn/completed",
    params: { threadId: "th-2", turn: { id: "turn-b", status: "completed" } }
  });
  assert.equal(stateB.error, null);
});

test("AbortSignal aborts importExternalAgentSession promptly and kills child process", { timeout: 15000 }, async () => {
  const dir = makeTempDir("agy-import-abort-");
  const binDir = path.join(dir, "bin");
  const pidFile = path.join(dir, "codex.pid");
  const sessionPath = path.join(dir, "claude-session.jsonl");
  fs.mkdirSync(binDir, { recursive: true });
  fs.writeFileSync(sessionPath, `${JSON.stringify({ type: "user", message: { content: "hi" } })}\n`, "utf8");

  writeFakeCodex(
    binDir,
    `
const fs = require("node:fs");
const rl = require("node:readline").createInterface({ input: process.stdin });
if (process.argv.includes("--version")) { console.log("codex-cli 0.177.4"); process.exit(0); }
if (process.argv.includes("app-server") && process.argv.includes("--help")) { console.log("ok"); process.exit(0); }
const send = (msg) => process.stdout.write(JSON.stringify(msg) + "\\n");
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.id == null) return;
  if (msg.method === "externalAgentConfig/import") {
    fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
  }
  send({ id: msg.id, result: {} });
});`
  );

  try {
    await withEnv({ PATH: `${binDir}:${process.env.PATH}`, CODEX_HOME: path.join(dir, "codex-home") }, async () => {
      const controller = new AbortController();
      const startedAt = Date.now();
      const pendingImport = importExternalAgentSession(dir, { sourcePath: sessionPath, signal: controller.signal, timeoutMs: 30000 });
      while (!fs.existsSync(pidFile) && Date.now() - startedAt < 5000) {
        await delay(20);
      }
      assert.equal(fs.existsSync(pidFile), true, "fake codex should receive externalAgentConfig/import");
      controller.abort(new Error("user cancelled import"));
      await assert.rejects(() => pendingImport, /user cancelled import/);
      assert.ok(Date.now() - startedAt < 4000, "import should abort well before timeout");
      await delay(50);
      const childPid = Number(fs.readFileSync(pidFile, "utf8").trim());
      assert.throws(() => process.kill(childPid, 0), { code: "ESRCH" });
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
