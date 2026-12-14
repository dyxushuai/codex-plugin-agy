import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { actionCancel, actionSetup, actionTask } from "../lib/actions.mjs";
import { CodexAppServerClient } from "../lib/app-server.mjs";
import {
  clearBrokerSession,
  clearBrokerSessionIfMatching,
  ensureBrokerSession,
  loadBrokerSession,
  probeBrokerEndpoint,
  resolveBrokerLockFile,
  resolveCodexHomeScope,
  saveBrokerSession,
  sendBrokerShutdown,
  teardownBrokerSession
} from "../lib/broker-lifecycle.mjs";
import { getSessionRuntimeStatus } from "../lib/codex-auth.mjs";
import { captureTurn } from "../lib/codex-turn.mjs";
import { collectTouchedFiles } from "../lib/codex-items.mjs";
import { executeTaskRun } from "../lib/job-runner.mjs";
import { renderTaskResult } from "../lib/render.mjs";
import { resetBwrapProbeCache } from "../lib/sandbox.mjs";
import { createJobFiles, ensureStateDir, resolveStateDir } from "../lib/state.mjs";
import { createJobRecord } from "../lib/tracked-jobs.mjs";
import { extractAgyConversationForTransfer } from "../lib/transcript.mjs";
import { evaluatePreToolSession } from "../scripts/hooks/pre-tool-session.mjs";
import { createMcpServer, shutdownTouchedWorkspaces } from "../scripts/mcp-server.mjs";

const PRE_TOOL_HOOK_PATH = fileURLToPath(new URL("../scripts/hooks/pre-tool-session.mjs", import.meta.url));

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function withEnv(vars, fn) {
  const prev = {};
  for (const [k, v] of Object.entries(vars)) {
    prev[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      for (const [k, v] of Object.entries(prev)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    });
}

async function listenInitServer(t, sockPath, seenAuthEnv = null) {
  const server = net.createServer((socket) => {
    let buf = "";
    socket.on("data", (chunk) => {
      buf += String(chunk);
      let idx;
      while ((idx = buf.indexOf("\n")) !== -1) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        if (msg.id !== undefined && msg.method === "initialize") {
          seenAuthEnv?.();
          socket.write(`${JSON.stringify({ id: msg.id, result: {} })}\n`);
        }
      }
    });
  });
  await new Promise((resolve) => server.listen(sockPath, resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return server;
}

test("shared brokers are isolated per CODEX_HOME across load, runtime status, and connect", async (t) => {
  const dir = makeTempDir("agy-r4-home-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const homeA = path.join(dir, "home-a");
  const homeB = path.join(dir, "home-b");
  const pdata = path.join(dir, "pdata");
  fs.mkdirSync(homeA, { recursive: true });
  fs.mkdirSync(homeB, { recursive: true });
  const sockA = path.join(dir, "a.sock");
  const sockB = path.join(dir, "b.sock");
  let hitsA = 0;
  let hitsB = 0;
  await listenInitServer(t, sockA, () => { hitsA += 1; });
  await listenInitServer(t, sockB, () => { hitsB += 1; });

  await withEnv({ PLUGIN_DATA: pdata }, async () => {
    const envA = { ...process.env, CODEX_HOME: homeA };
    const envB = { ...process.env, CODEX_HOME: homeB };
    const realA = fs.realpathSync(homeA);
    const realB = fs.realpathSync(homeB);
    saveBrokerSession(dir, { codexHome: realA, endpoint: `unix:${sockA}`, pid: 1001 }, envA);
    saveBrokerSession(dir, { codexHome: realB, endpoint: `unix:${sockB}`, pid: 1002 }, envB);

    assert.equal(loadBrokerSession(dir, envA)?.endpoint, `unix:${sockA}`);
    assert.equal(loadBrokerSession(dir, envB)?.endpoint, `unix:${sockB}`);
    assert.equal(loadBrokerSession(dir, { ...process.env, CODEX_HOME: "" }), null);
    assert.equal(getSessionRuntimeStatus(envA, dir).endpoint, `unix:${sockA}`);
    assert.equal(getSessionRuntimeStatus(envB, dir).endpoint, `unix:${sockB}`);

    // Mismatched codexHome inside a state file is also rejected cleanly.
    saveBrokerSession(dir, { codexHome: realB, endpoint: `unix:${sockB}`, pid: 1002 }, envA);
    assert.equal(loadBrokerSession(dir, envA), null);
    saveBrokerSession(dir, { codexHome: realA, endpoint: `unix:${sockA}`, pid: 1001 }, envA);

    const clientA = await CodexAppServerClient.connect(dir, { env: envA });
    await clientA.close();
    const clientB = await CodexAppServerClient.connect(dir, { env: envB, reuseExistingBroker: true });
    await clientB.close();
    assert.equal(hitsA, 1);
    assert.equal(hitsB, 1);

    clearBrokerSession(dir, envA);
    assert.equal(loadBrokerSession(dir, envA), null);
    assert.equal(loadBrokerSession(dir, envB)?.endpoint, `unix:${sockB}`);

    // Unscoped legacy broker.json without codexHome must be rejected on default CODEX_HOME.
    ensureStateDir(dir);
    fs.writeFileSync(path.join(resolveStateDir(dir), "broker.json"), JSON.stringify({ endpoint: `unix:${sockA}`, pid: 1001 }));
    assert.equal(loadBrokerSession(dir, { ...process.env, CODEX_HOME: "" }), null);

    // Relative CODEX_HOME resolves against target cwd cleanly even from another process.cwd().
    const relHome = path.join(dir, "rel-home");
    fs.mkdirSync(relHome, { recursive: true });
    saveBrokerSession(dir, { endpoint: `unix:${sockA}`, pid: 1001 }, { ...process.env, CODEX_HOME: "./rel-home" });
    assert.equal(loadBrokerSession(dir, { ...process.env, CODEX_HOME: relHome })?.endpoint, `unix:${sockA}`);
    clearBrokerSession(dir, { ...process.env, CODEX_HOME: relHome });

    // HOME override isolates default ~/.codex even when CODEX_HOME is unset/blank.
    const fakeHome1 = path.join(dir, "uhome1");
    const fakeHome2 = path.join(dir, "uhome2");
    fs.mkdirSync(fakeHome1, { recursive: true });
    fs.mkdirSync(fakeHome2, { recursive: true });
    const envH1 = { ...process.env, HOME: fakeHome1, USERPROFILE: fakeHome1, CODEX_HOME: "" };
    const envH2 = { ...process.env, HOME: fakeHome2, USERPROFILE: fakeHome2, CODEX_HOME: "" };
    saveBrokerSession(dir, { endpoint: `unix:${sockA}`, pid: 1001 }, envH1);
    assert.equal(loadBrokerSession(dir, envH1)?.endpoint, `unix:${sockA}`);
    assert.equal(loadBrokerSession(dir, envH2), null);
    assert.notEqual(resolveBrokerLockFile(dir, envH1), resolveBrokerLockFile(dir, envH2));

    // Caller env PLUGIN_DATA isolates broker state directory and cleanup from parent process env.
    const childData = path.join(dir, "pdata-child");
    const envChildData = { ...process.env, PLUGIN_DATA: childData, CODEX_HOME: homeA };
    saveBrokerSession(dir, { endpoint: `unix:${sockA}`, pid: 1001 }, envChildData);
    assert.equal(loadBrokerSession(dir, envA), null);
    assert.equal(loadBrokerSession(dir, envChildData)?.endpoint, `unix:${sockA}`);
    assert.ok(resolveBrokerLockFile(dir, envChildData).startsWith(childData));
    assert.equal(await clearBrokerSessionIfMatching(dir, `unix:${sockA}`, { env: envChildData }), true);
    assert.equal(loadBrokerSession(dir, envChildData), null);
  });
});

test("ensureBrokerSession freezes canonical CODEX_HOME across symlink profile switch during startup", async (t) => {
  const dir = makeTempDir("agy-r4-sym-");
  const pdata = path.join(dir, "pdata");
  const profA = path.join(dir, "prof-a");
  const profB = path.join(dir, "prof-b");
  const activeSym = path.join(dir, "active-home");
  fs.mkdirSync(profA, { recursive: true });
  fs.mkdirSync(profB, { recursive: true });
  fs.symlinkSync(profA, activeSym);

  const flipScript = path.join(dir, "fake-broker.mjs");
  fs.writeFileSync(
    flipScript,
    `import fs from "node:fs"; import net from "node:net"; import path from "node:path";
const args = process.argv.slice(2);
const ep = args[args.indexOf("--endpoint") + 1].replace(/^unix:/, "");
const tmpLink = path.join(${JSON.stringify(dir)}, "active-next");
fs.symlinkSync(${JSON.stringify(profB)}, tmpLink);
fs.renameSync(tmpLink, ${JSON.stringify(activeSym)});
fs.writeFileSync(path.join(${JSON.stringify(dir)}, "child-home.txt"), process.env.CODEX_HOME || "");
const srv = net.createServer((s) => {
  let buf = "";
  s.on("data", (c) => {
    buf += String(c);
    for (const line of buf.split("\\n").filter(Boolean)) {
      const m = JSON.parse(line);
      if (m.method === "broker/shutdown") {
        s.write(JSON.stringify({ id: m.id, result: { shutdown: true, deferred: false } }) + "\\n");
        srv.close(() => process.exit(0));
      }
    }
  });
});
srv.listen(ep);
`,
    "utf8"
  );

  let session = null;
  t.after(async () => {
    if (session?.endpoint) {
      await sendBrokerShutdown(session.endpoint, 500).catch(() => {});
      teardownBrokerSession(session);
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const envSym = { ...process.env, PLUGIN_DATA: pdata, CODEX_HOME: activeSym };
  session = await ensureBrokerSession(dir, { env: envSym, scriptPath: flipScript, timeoutMs: 2000 });
  assert.ok(session?.endpoint);
  const realA = fs.realpathSync(profA);
  const realB = fs.realpathSync(profB);
  assert.equal(session.codexHome, realA);
  assert.equal(fs.readFileSync(path.join(dir, "child-home.txt"), "utf8"), realA);
  assert.equal(loadBrokerSession(dir, { ...process.env, PLUGIN_DATA: pdata, CODEX_HOME: realA })?.endpoint, session.endpoint);
  assert.equal(loadBrokerSession(dir, { ...process.env, PLUGIN_DATA: pdata, CODEX_HOME: realB }), null);
});

test("probeBrokerEndpoint treats non-stale errors as inconclusive and preserves live broker files", async (t) => {
  const dir = makeTempDir("agy-r4-probe-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const makeEmitterConnect = (code) => () => {
    const emitter = new EventEmitter();
    emitter.destroy = () => {};
    emitter.end = () => {};
    setImmediate(() => {
      emitter.emit("error", Object.assign(new Error(code), { code }));
      emitter.emit("close");
    });
    return emitter;
  };

  assert.equal(await probeBrokerEndpoint("unix:/tmp/none.sock", 20, { connectImpl: makeEmitterConnect("EMFILE") }), "inconclusive");
  assert.equal(await probeBrokerEndpoint("unix:/tmp/none.sock", 20, { connectImpl: makeEmitterConnect("EACCES") }), "inconclusive");
  assert.equal(await probeBrokerEndpoint("unix:/tmp/none.sock", 20, { connectImpl: makeEmitterConnect("ENOENT") }), "stale");
  assert.equal(await probeBrokerEndpoint("unix:/tmp/none.sock", 20, { connectImpl: makeEmitterConnect("ECONNREFUSED") }), "stale");

  const sessionDir = makeTempDir("agy-r4-sess-");
  t.after(() => fs.rmSync(sessionDir, { recursive: true, force: true }));
  const sockFile = path.join(sessionDir, "broker.sock");
  const pidFile = path.join(sessionDir, "broker.pid");
  const logFile = path.join(sessionDir, "broker.log");
  fs.writeFileSync(sockFile, "");
  fs.writeFileSync(pidFile, "99999");
  fs.writeFileSync(logFile, "alive\n");

  const pdata = path.join(dir, "pdata");
  const home = path.join(dir, "codex-home");
  fs.mkdirSync(home, { recursive: true });
  await withEnv({ PLUGIN_DATA: pdata }, async () => {
    const env = { ...process.env, CODEX_HOME: home };
    saveBrokerSession(dir, {
      codexHome: fs.realpathSync(home),
      endpoint: `unix:${sockFile}`,
      pidFile,
      logFile,
      sessionDir,
      pid: 99999
    }, env);
    const result = await ensureBrokerSession(dir, { env, probeExistingBroker: async () => "inconclusive" });
    assert.equal(result, null);
    assert.ok(loadBrokerSession(dir, env), "broker metadata must be preserved on inconclusive probe");
    assert.equal(fs.existsSync(pidFile), true);
    assert.equal(fs.existsSync(logFile), true);
    assert.equal(fs.existsSync(sockFile), true);
  });
});

test("BrokerCodexAppServerClient.close bounds half-open sockets even when force is false", async (t) => {
  const dir = makeTempDir("agy-r4-close-");
  const openSockets = [];
  const server = net.createServer({ allowHalfOpen: true }, (socket) => {
    openSockets.push(socket);
    let buf = "";
    socket.on("data", (chunk) => {
      buf += String(chunk);
      let idx;
      while ((idx = buf.indexOf("\n")) !== -1) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        if (msg.id !== undefined && msg.method === "initialize") {
          socket.write(`${JSON.stringify({ id: msg.id, result: {} })}\n`);
        }
      }
    });
    // Intentionally ignore client FIN so graceful close would hang forever if unbounded.
  });
  const sockPath = path.join(dir, "halfopen.sock");
  await new Promise((resolve) => server.listen(sockPath, resolve));
  t.after(async () => {
    for (const s of openSockets) s.destroy();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const client = await CodexAppServerClient.connect(dir, { brokerEndpoint: `unix:${sockPath}` });
  const startedAt = Date.now();
  await client.close({ force: false, graceMs: 40 });
  const elapsedMs = Date.now() - startedAt;
  assert.ok(elapsedMs < 500, `Expected bounded graceful close, took ${elapsedMs}ms`);
  assert.equal(client.socket.destroyed, true);
});

test("captureTurn retains subsequent subagent turns while still filtering root turn drift", async () => {
  let handler = null;
  const client = { setNotificationHandler(fn) { handler = fn; } };
  const turn = await captureTurn(client, "thread-root", () => {
    queueMicrotask(() => {
      handler({
        method: "item/completed",
        params: { threadId: "thread-root", turnId: "t-root", item: { type: "collabAgentToolCall", receiverThreadIds: ["sub-1"] } }
      });
      handler({ method: "thread/started", params: { thread: { id: "sub-1", parentThreadId: "thread-root", name: "worker" } } });
      handler({ method: "turn/started", params: { threadId: "sub-1", turn: { id: "sub-t1" } } });
      handler({
        method: "item/completed",
        params: { threadId: "sub-1", turnId: "sub-t1", item: { type: "fileChange", changes: [{ path: "a.js" }] } }
      });
      handler({ method: "turn/started", params: { threadId: "sub-1", turn: { id: "sub-t2" } } });
      handler({
        method: "item/completed",
        params: { threadId: "sub-1", turnId: "sub-t2", item: { type: "fileChange", changes: [{ path: "b.js" }] } }
      });
      handler({
        method: "item/completed",
        params: { threadId: "sub-1", turnId: "sub-t2", item: { type: "commandExecution", command: "npm test", status: "completed" } }
      });
      // Unrelated concurrent root turn must still be rejected.
      handler({ method: "turn/started", params: { threadId: "thread-root", turn: { id: "t-unrelated" } } });
      handler({
        method: "item/completed",
        params: { threadId: "thread-root", turnId: "t-unrelated", item: { type: "agentMessage", phase: "final_answer", text: "hijack" } }
      });
      handler({
        method: "item/completed",
        params: { threadId: "thread-root", turnId: "t-root", item: { type: "agentMessage", phase: "final_answer", text: "All done" } }
      });
      handler({ method: "turn/completed", params: { threadId: "thread-root", turnId: "t-root", turn: { id: "t-root", status: "completed" } } });
    });
    return { turn: { id: "t-root", status: "inProgress" } };
  });

  assert.deepEqual(collectTouchedFiles(turn.fileChanges), ["a.js", "b.js"]);
  assert.equal(turn.commandExecutions.length, 1);
  assert.equal(turn.commandExecutions[0].command, "npm test");
  assert.equal(turn.finalAnswerMessage, "All done");
});

test("extractAgyConversationForTransfer preserves latest assistant outcome behind huge intermediate updates", (t) => {
  const dir = makeTempDir("agy-r4-xfer-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const transcriptPath = path.join(dir, "session.jsonl");
  fs.writeFileSync(
    transcriptPath,
    [
      JSON.stringify({ type: "USER_INPUT", content: "<USER_REQUEST>Goal: fix truncation</USER_REQUEST>" }),
      JSON.stringify({ type: "PLANNER_RESPONSE", content: `Initial exploration ${"e".repeat(400)}` }),
      JSON.stringify({ type: "USER_INPUT", content: "<USER_REQUEST>Give final status</USER_REQUEST>" }),
      JSON.stringify({ type: "PLANNER_RESPONSE", content: `Huge intermediate log ${"m".repeat(1200)}` }),
      JSON.stringify({ type: "PLANNER_RESPONSE", content: "FINAL_OUTCOME: bug fixed cleanly." })
    ].join("\n"),
    "utf8"
  );

  const out = extractAgyConversationForTransfer(transcriptPath, { maxChars: 700 });
  assert.equal(out.truncated, true);
  assert.match(out.text, /Goal: fix truncation/);
  assert.match(out.text, /Give final status/);
  assert.match(out.text, /FINAL_OUTCOME: bug fixed cleanly\./);
  assert.match(out.text, /\[Earlier intermediate turns omitted to fit transfer budget\]/);

  // Extreme min budget (256 chars) with 5 long turns must stay within budget without chopping off the final outcome.
  const tightFile = path.join(dir, "tight.jsonl");
  fs.writeFileSync(
    tightFile,
    [
      JSON.stringify({ type: "USER_INPUT", content: `<USER_REQUEST>Initial ask ${"a".repeat(200)}</USER_REQUEST>` }),
      JSON.stringify({ type: "PLANNER_RESPONSE", content: `Early reply ${"b".repeat(200)}` }),
      JSON.stringify({ type: "USER_INPUT", content: `<USER_REQUEST>Latest question ${"c".repeat(200)}</USER_REQUEST>` }),
      JSON.stringify({ type: "PLANNER_RESPONSE", content: `Intermediate spam ${"d".repeat(200)}` }),
      JSON.stringify({ type: "PLANNER_RESPONSE", content: `FINAL_END_MARKER ${"e".repeat(200)}` })
    ].join("\n"),
    "utf8"
  );
  const tight = extractAgyConversationForTransfer(tightFile, { maxChars: 256 });
  assert.equal(tight.truncated, true);
  assert.ok(tight.text.length <= 256, `Expected <= 256, got ${tight.text.length}`);
  assert.match(tight.text, /FINAL_END_MARKER/);
});

test("PreToolUse hook and MCP server fail closed when session identity is missing", async (t) => {
  const dir = makeTempDir("agy-r4-sessfail-");
  const pdata = path.join(dir, "pdata");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const malformed = spawnSync(process.execPath, [PRE_TOOL_HOOK_PATH], { input: "{not json", encoding: "utf8" });
  assert.equal(malformed.status, 0);
  assert.equal(JSON.parse(malformed.stdout).decision, "deny");

  for (const [name, args] of [
    ["mcp_codex_companion_result", {}],
    ["mcp_codex_companion_cancel", {}],
    ["mcp_codex_companion_status", {}],
    ["mcp_codex_companion_rescue", { resume: true }],
    ["mcp_codex_companion_rescue", { background: true }],
    ["mcp_codex_companion_review", { background: true }],
    ["mcp_codex_companion_adversarial_review", { background: true }]
  ]) {
    assert.equal(evaluatePreToolSession({ conversationId: "", toolCall: { name, args } }).decision, "deny", name);
  }
  assert.equal(evaluatePreToolSession({ conversationId: "", toolCall: { name: "mcp_codex_companion_status", args: { all: true } } }).decision, "allow");
  assert.equal(evaluatePreToolSession({ conversationId: "", toolCall: { name: "mcp_codex_companion_review", args: {} } }).decision, "allow");

  await withEnv({ PLUGIN_DATA: pdata, AGY_CODEX_SESSION_ID: undefined, CODEX_COMPANION_SESSION_ID: undefined }, async () => {
    const server = createMcpServer({
      actions: {
        status: async () => ({ rendered: "ok-all", payload: { ok: true }, exitStatus: 0 }),
        result: async () => ({ rendered: "leak", payload: {}, exitStatus: 0 }),
        cancel: async () => ({ rendered: "leak", payload: {}, exitStatus: 0 }),
        rescue: async () => ({ rendered: "leak", payload: {}, exitStatus: 0 }),
        review: async () => ({ rendered: "leak", payload: {}, exitStatus: 0 }),
        adversarial_review: async () => ({ rendered: "leak", payload: {}, exitStatus: 0 })
      }
    });
    for (const [name, args] of [
      ["result", { cwd: dir }],
      ["cancel", { cwd: dir }],
      ["status", { cwd: dir }],
      ["rescue", { cwd: dir, resume: true }],
      ["rescue", { cwd: dir, background: true }],
      ["review", { cwd: dir, background: true }],
      ["adversarial_review", { cwd: dir, background: true }]
    ]) {
      const res = await server.handleMessage({ id: `${name}-${JSON.stringify(args)}`, method: "tools/call", params: { name, arguments: args } });
      assert.equal(res.result.isError, true, name);
      assert.match(res.result.content[0].text, /Missing conversation sessionId/);
    }
    const allStatus = await server.handleMessage({ id: "all", method: "tools/call", params: { name: "status", arguments: { cwd: dir, all: true } } });
    assert.equal(allStatus.result.isError, false);
    assert.equal(allStatus.result.content[0].text, "ok-all");
  });
});

test("read-only rescue enforces sandbox ceiling and surfaces sandboxWarning", async (t) => {
  const dir = makeTempDir("agy-r4-ro-");
  const binDir = path.join(dir, "bin");
  const pdata = path.join(dir, "pdata");
  const codexHome = path.join(dir, "codex-home");
  fs.mkdirSync(binDir, { recursive: true });
  fs.mkdirSync(codexHome, { recursive: true });
  fs.writeFileSync(path.join(binDir, "bwrap"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  fs.writeFileSync(
    path.join(binDir, "codex"),
    `#!/usr/bin/env node
import readline from "node:readline";
const args = process.argv.slice(2);
if (args[0] === "--version") { console.log("codex-cli 0.99.0"); process.exit(0); }
if (args[0] === "app-server" && args[1] === "--help") { console.log("ok"); process.exit(0); }
if (args[0] === "app-server") {
  const rl = readline.createInterface({ input: process.stdin });
  rl.on("line", (line) => {
    const msg = JSON.parse(line);
    if (msg.id === undefined) return;
    if (msg.method === "initialize") process.stdout.write(JSON.stringify({ id: msg.id, result: {} }) + "\\n");
    else if (msg.method === "thread/start") {
      const map = { "read-only": "readOnly", "workspace-write": "workspaceWrite", "danger-full-access": "dangerFullAccess" };
      process.stdout.write(JSON.stringify({ id: msg.id, result: { thread: { id: "th-ro" }, sandbox: { type: map[msg.params?.sandbox] || "readOnly" } } }) + "\\n");
    }
    else if (msg.method === "thread/name/set") process.stdout.write(JSON.stringify({ id: msg.id, result: {} }) + "\\n");
    else if (msg.method === "turn/start") {
      process.stdout.write(JSON.stringify({ id: msg.id, result: { turn: { id: "tu-ro", status: "inProgress" } } }) + "\\n");
      process.stdout.write(JSON.stringify({ method: "item/completed", params: { threadId: "th-ro", turnId: "tu-ro", item: { type: "agentMessage", phase: "final_answer", text: "RO done" } } }) + "\\n");
      process.stdout.write(JSON.stringify({ method: "turn/completed", params: { threadId: "th-ro", turnId: "tu-ro", item: {}, turn: { id: "tu-ro", status: "completed" } } }) + "\\n");
    }
  });
}
`,
    { mode: 0o755 }
  );
  t.after(() => {
    resetBwrapProbeCache();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  await withEnv(
    { PLUGIN_DATA: pdata, PATH: `${binDir}:${process.env.PATH}`, CODEX_HOME: codexHome, AGY_CODEX_SANDBOX: "danger-full-access" },
    async () => {
      resetBwrapProbeCache();
      await assert.rejects(
        () => actionTask({ cwd: dir, prompt: "blocked", write: false, sandbox: "danger-full-access" }),
        /Cannot elevate read-only/
      );
      const res = await actionTask({ cwd: dir, prompt: "clamped", write: false });
      assert.equal(res.exitStatus, 0);
      assert.equal(res.payload.sandbox, "read-only");
      assert.match(res.payload.sandboxWarning, /Clamped env sandbox/);
      assert.match(res.rendered, /^Note: Clamped env sandbox[\s\S]*RO done/);
      await shutdownTouchedWorkspaces(new Set([fs.realpathSync(dir)]), { env: process.env });
    }
  );

  assert.match(renderTaskResult({ rawOutput: "ok", sandboxWarning: "Host blocks bwrap" }), /^Note: Host blocks bwrap\n\nok/);
});

test("resolveCodexHomeScope preserves symlink/.. realpath order and path whitespace", (t) => {
  const dir = makeTempDir("agy-r4-realpath-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const accountsDir = path.join(dir, "accounts");
  const profilesDir = path.join(dir, "profiles");
  const activeDir = path.join(accountsDir, "active");
  const accountsHome = path.join(accountsDir, "home");
  const profilesHome = path.join(profilesDir, "home");
  const spacedDir = path.join(dir, "spaced ");
  fs.mkdirSync(activeDir, { recursive: true });
  fs.mkdirSync(accountsHome, { recursive: true });
  fs.mkdirSync(profilesHome, { recursive: true });
  fs.mkdirSync(spacedDir, { recursive: true });
  fs.symlinkSync(activeDir, path.join(profilesDir, "link"));

  const dotdotHome = `${profilesDir}${path.sep}link${path.sep}..${path.sep}home`;
  assert.equal(resolveCodexHomeScope({ CODEX_HOME: dotdotHome }, dir).codexHome, fs.realpathSync.native(accountsHome));

  const missingLeaf = `${profilesDir}${path.sep}link${path.sep}..${path.sep}new-home`;
  assert.equal(
    resolveCodexHomeScope({ CODEX_HOME: missingLeaf }, dir).codexHome,
    path.join(fs.realpathSync.native(accountsDir), "new-home")
  );

  assert.equal(resolveCodexHomeScope({ CODEX_HOME: spacedDir }, dir).codexHome, fs.realpathSync.native(spacedDir));
});

test("actionCancel from a subdirectory interrupts the job's original relative CODEX_HOME broker", async (t) => {
  const dir = makeTempDir("agy-r4-subcancel-");
  const repo = path.join(dir, "repo");
  const subDir = path.join(repo, "packages", "sub");
  const relHome = path.join(repo, "rel-home");
  const subRelHome = path.join(subDir, "rel-home");
  const binDir = path.join(dir, "bin");
  const pdata = path.join(dir, "pdata");
  fs.mkdirSync(subDir, { recursive: true });
  fs.mkdirSync(relHome, { recursive: true });
  fs.mkdirSync(subRelHome, { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });
  const gitInit = spawnSync("git", ["init", "-q", repo], { encoding: "utf8" });
  assert.equal(gitInit.status, 0, gitInit.stderr);
  fs.writeFileSync(path.join(binDir, "codex"), "#!/bin/sh\necho codex-cli 0.99.0\n", { mode: 0o755 });

  const sockPath = path.join(dir, "orig-broker.sock");
  const interrupts = [];
  const server = net.createServer((socket) => {
    let buf = "";
    socket.on("data", (chunk) => {
      buf += String(chunk);
      let idx;
      while ((idx = buf.indexOf("\n")) !== -1) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        if (msg.method === "initialize") socket.write(`${JSON.stringify({ id: msg.id, result: {} })}\n`);
        else if (msg.method === "turn/interrupt") {
          interrupts.push(msg.params);
          socket.write(`${JSON.stringify({ id: msg.id, result: {} })}\n`);
        }
      }
    });
  });
  await new Promise((resolve) => server.listen(sockPath, resolve));
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  });

  await withEnv(
    { PLUGIN_DATA: pdata, PATH: `${binDir}:${process.env.PATH}`, CODEX_HOME: "./rel-home", AGY_CODEX_SESSION_ID: "s-sub" },
    async () => {
      const realRepo = fs.realpathSync.native(repo);
      const brokerEnv = { ...process.env, CODEX_HOME: "./rel-home" };
      saveBrokerSession(realRepo, { endpoint: `unix:${sockPath}`, pid: process.pid }, brokerEnv);
      const job = createJobRecord({
        id: "task-sub-1",
        kind: "task",
        jobClass: "task",
        title: "Sub cancel",
        executionMode: "foreground",
        status: "running",
        phase: "running",
        workspaceRoot: realRepo,
        threadId: "th-sub",
        turnId: "tu-sub"
      });
      createJobFiles(realRepo, job.id, job);

      const cancelled = await actionCancel({ cwd: subDir, jobId: job.id });
      assert.equal(cancelled.payload.status, "cancelled");
      assert.equal(cancelled.payload.turnInterrupted, true);
      assert.deepEqual(interrupts, [{ threadId: "th-sub", turnId: "tu-sub" }]);
    }
  );
});

async function startRpcMock(t, sockPath, onRequest) {
  const srv = net.createServer((socket) => {
    let buf = "";
    socket.on("data", (chunk) => {
      buf += String(chunk);
      let idx;
      while ((idx = buf.indexOf("\n")) !== -1) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        if (msg.id !== undefined) onRequest(socket, msg);
      }
    });
  });
  await new Promise((resolve) => srv.listen(sockPath, resolve));
  t.after(() => new Promise((resolve) => srv.close(resolve)));
  return srv;
}

test("foreground executeTaskRun and MCP shutdown stay pinned to captured CODEX_HOME across symlink switch", async (t) => {
  const dir = makeTempDir("agy-r4-fgpin-");
  const binDir = path.join(dir, "bin");
  const pdata = path.join(dir, "pdata");
  const profA = path.join(dir, "prof-a");
  const profB = path.join(dir, "prof-b");
  const activeSym = path.join(dir, "active-home");
  fs.mkdirSync(binDir, { recursive: true });
  fs.mkdirSync(profA, { recursive: true });
  fs.mkdirSync(profB, { recursive: true });
  fs.symlinkSync(profA, activeSym);
  fs.writeFileSync(path.join(binDir, "bwrap"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  fs.writeFileSync(path.join(binDir, "codex"), "#!/bin/sh\necho codex-cli 0.99.0\n", { mode: 0o755 });
  t.after(() => {
    resetBwrapProbeCache();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const hits = { a: 0, b: 0, shutA: 0, shutB: 0 };
  const sockA = path.join(dir, "a.sock");
  const sockB = path.join(dir, "b.sock");
  for (const [k, sock] of [["a", sockA], ["b", sockB]]) {
    const shutKey = k === "a" ? "shutA" : "shutB";
    await startRpcMock(t, sock, (socket, msg) => {
      if (msg.method === "initialize") socket.write(`${JSON.stringify({ id: msg.id, result: {} })}\n`);
      else if (msg.method === "broker/shutdown") {
        hits[shutKey] += 1;
        socket.write(`${JSON.stringify({ id: msg.id, result: { shutdown: true, deferred: false } })}\n`);
      } else if (msg.method === "thread/start") {
        hits[k] += 1;
        socket.write(`${JSON.stringify({ id: msg.id, result: { thread: { id: `th-${k}` }, sandbox: { type: "readOnly" } } })}\n`);
      } else if (msg.method === "thread/name/set") socket.write(`${JSON.stringify({ id: msg.id, result: {} })}\n`);
      else if (msg.method === "turn/start") {
        socket.write(`${JSON.stringify({ id: msg.id, result: { turn: { id: `tu-${k}`, status: "inProgress" } } })}\n`);
        socket.write(`${JSON.stringify({ method: "item/completed", params: { threadId: `th-${k}`, turnId: `tu-${k}`, item: { type: "agentMessage", phase: "final_answer", text: `from-${k}` } } })}\n`);
        socket.write(`${JSON.stringify({ method: "turn/completed", params: { threadId: `th-${k}`, turnId: `tu-${k}`, item: {}, turn: { id: `tu-${k}`, status: "completed" } } })}\n`);
      }
    });
  }

  await withEnv({ PLUGIN_DATA: pdata, PATH: `${binDir}:${process.env.PATH}`, CODEX_HOME: activeSym, AGY_CODEX_SANDBOX: "read-only" }, async () => {
    resetBwrapProbeCache();
    const realDir = fs.realpathSync.native(dir);
    const realA = fs.realpathSync.native(profA);
    const realB = fs.realpathSync.native(profB);
    saveBrokerSession(realDir, { endpoint: `unix:${sockA}`, pid: process.pid }, { ...process.env, CODEX_HOME: realA });
    saveBrokerSession(realDir, { endpoint: `unix:${sockB}`, pid: process.pid }, { ...process.env, CODEX_HOME: realB });

    const touched = new Map();
    const srv = createMcpServer({
      onWorkspaceTouched(ws, home = null) { touched.set(`${ws}\0${home ?? ""}`, { workspaceRoot: ws, codexHome: home }); },
      actions: { setup: async () => ({ rendered: "ok", payload: {}, exitStatus: 0 }) }
    });
    await srv.handleMessage({ id: 1, method: "tools/call", params: { name: "setup", arguments: { cwd: realDir } } });

    const tmpLink = path.join(dir, "active-next");
    fs.symlinkSync(profB, tmpLink);
    fs.renameSync(tmpLink, activeSym);

    const taskOut = await executeTaskRun({ cwd: realDir, prompt: "frozen", write: false, brokerCodexHome: realA });
    assert.equal(taskOut.payload.rawOutput, "from-a");
    assert.equal(hits.a, 1);
    assert.equal(hits.b, 0);

    await shutdownTouchedWorkspaces(touched.values());
    assert.equal(hits.shutA, 1);
    assert.equal(hits.shutB, 0);
    assert.equal(loadBrokerSession(realDir, { ...process.env, CODEX_HOME: realA }), null);
    assert.ok(loadBrokerSession(realDir, { ...process.env, CODEX_HOME: realB }));
  });
});

test("actionSetup from repository subdirectory checks auth against workspace-root broker", async (t) => {
  const dir = makeTempDir("agy-r4-setup-");
  const repo = path.join(dir, "repo");
  const subDir = path.join(repo, "apps", "web");
  const binDir = path.join(dir, "bin");
  const pdata = path.join(dir, "pdata");
  fs.mkdirSync(subDir, { recursive: true });
  fs.mkdirSync(path.join(repo, "rel-home"), { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });
  assert.equal(spawnSync("git", ["init", "-q", repo], { encoding: "utf8" }).status, 0);
  fs.writeFileSync(path.join(binDir, "codex"), "#!/bin/sh\necho codex-cli 0.99.0\n", { mode: 0o755 });
  const sockPath = path.join(dir, "root.sock");
  await startRpcMock(t, sockPath, (socket, msg) => {
    if (msg.method === "initialize") socket.write(`${JSON.stringify({ id: msg.id, result: {} })}\n`);
    else if (msg.method === "account/read") socket.write(`${JSON.stringify({ id: msg.id, result: { account: { type: "chatgpt", email: "root@example.com" }, requiresOpenaiAuth: true } })}\n`);
    else if (msg.method === "config/read") socket.write(`${JSON.stringify({ id: msg.id, result: { config: {} } })}\n`);
  });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  await withEnv({ PLUGIN_DATA: pdata, PATH: `${binDir}:${process.env.PATH}`, CODEX_HOME: "./rel-home" }, async () => {
    const realRepo = fs.realpathSync.native(repo);
    saveBrokerSession(realRepo, { endpoint: `unix:${sockPath}`, pid: process.pid }, { ...process.env, CODEX_HOME: "./rel-home" });
    const out = await actionSetup({ cwd: subDir });
    assert.equal(out.payload.auth.loggedIn, true);
    assert.match(out.payload.auth.detail, /root@example\.com/);
  });
});
