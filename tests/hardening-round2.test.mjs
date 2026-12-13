import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";

import { actionCancel, actionSetup, actionTask, actionTaskResumeCandidate } from "../lib/actions.mjs";
import { CodexAppServerClient } from "../lib/app-server.mjs";
import { loadBrokerSession, sendBrokerShutdown } from "../lib/broker-lifecycle.mjs";
import { captureTurn, collectTouchedFiles } from "../lib/codex-turn.mjs";
import { runAppServerTurn } from "../lib/codex.mjs";
import { readJsonFile } from "../lib/fs.mjs";
import { renderNativeReviewResult, renderStoredJobResult } from "../lib/render.mjs";
import { runWithSessionContext } from "../lib/session-context.mjs";
import { createJobFiles, getConfig, listJobs, resolveStateFile, saveState, setConfig } from "../lib/state.mjs";
import { evaluatePreToolSession } from "../scripts/hooks/pre-tool-session.mjs";
import { evaluateStopReviewGate, STOP_REVIEW_TIMEOUT_MS } from "../scripts/hooks/stop-review-gate.mjs";
import { createMcpServer } from "../scripts/mcp-server.mjs";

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

test("direct app-server client routes async stdin errors through handleExit without crashing", async () => {
  const proc = Object.assign(new EventEmitter(), {
    pid: 515151,
    exitCode: null,
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    kill() {}
  });
  proc.stdin.on("data", (chunk) => {
    for (const line of String(chunk).split(/\r?\n/).filter(Boolean)) {
      const msg = JSON.parse(line);
      if (msg.id != null && msg.method === "initialize") proc.stdout.write(JSON.stringify({ id: msg.id, result: {} }) + "\n");
    }
  });

  const client = await CodexAppServerClient.connect(process.cwd(), { disableBroker: true, spawnImpl: () => proc });
  const pending = client.request("thread/list", {});
  proc.stdin.destroy(Object.assign(new Error("write EPIPE"), { code: "EPIPE" }));
  await assert.rejects(() => pending, /EPIPE/);
  assert.throws(() => client.sendMessage({ id: 99, method: "ping" }), /stdin is not available/);
  proc.exitCode = 0;
  await client.close();
});

test("resuming a loaded readOnly thread with write sandbox fails closed", { timeout: 15000 }, async () => {
  const dir = makeTempDir("agy-resume-write-");
  const binDir = path.join(dir, "bin");
  const ws = path.join(dir, "ws");
  const log = path.join(dir, "calls.log");
  fs.mkdirSync(binDir, { recursive: true });
  fs.mkdirSync(ws, { recursive: true });

  const codex = path.join(binDir, "codex");
  fs.writeFileSync(
    codex,
    `#!/usr/bin/env node
const fs = require("node:fs");
const rl = require("node:readline").createInterface({ input: process.stdin });
if (process.argv.includes("--version")) { console.log("codex-cli 0.177.4"); process.exit(0); }
if (process.argv.includes("app-server") && process.argv.includes("--help")) { console.log("ok"); process.exit(0); }
const send = (m) => process.stdout.write(JSON.stringify(m) + "\\n");
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.id == null) return;
  fs.appendFileSync(${JSON.stringify(log)}, msg.method + "\\n");
  if (msg.method === "initialize") return send({ id: msg.id, result: {} });
  if (msg.method === "thread/resume") {
    return send({ id: msg.id, result: { thread: { id: msg.params.threadId }, sandbox: { type: "readOnly" } } });
  }
  send({ id: msg.id, result: {} });
});`,
    { mode: 0o755 }
  );

  const pdata = path.join(dir, "pdata");
  try {
    await withEnv({ PATH: `${binDir}:${process.env.PATH}`, PLUGIN_DATA: pdata }, async () => {
      await assert.rejects(
        () => runAppServerTurn(ws, { resumeThreadId: "th-ro-1", prompt: "edit files", sandbox: "workspace-write" }),
        /Cannot resume thread th-ro-1 with "workspace-write" sandbox.*readOnly/
      );
      assert.equal(fs.readFileSync(log, "utf8").includes("turn/start"), false);
    });
  } finally {
    await withEnv({ PLUGIN_DATA: pdata }, async () => {
      const s = loadBrokerSession(ws);
      if (s?.endpoint) await sendBrokerShutdown(s.endpoint).catch(() => {});
    }).catch(() => {});
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("captureTurn ignores unrelated threads in both buffered and live notifications", async () => {
  const forwarded = [];
  const client = { notificationHandler: null, setNotificationHandler(fn) { this.notificationHandler = fn; } };
  client.setNotificationHandler((msg) => forwarded.push(msg.method));

  const state = await captureTurn(client, "th-main", async () => {
    client.notificationHandler({ method: "thread/started", params: { thread: { id: "th-other", name: "noise" } } });
    client.notificationHandler({ method: "thread/started", params: { thread: { id: "th-sub", name: "sub-worker" } } });
    client.notificationHandler({ method: "item/completed", params: { threadId: "th-other", item: { type: "fileChange", changes: [{ path: "evil.mjs" }] } } });
    setImmediate(() => {
      client.notificationHandler({ method: "thread/started", params: { thread: { id: "th-other-live", name: "noise-live" } } });
      client.notificationHandler({ method: "thread/name/updated", params: { threadId: "th-other", threadName: "noise-renamed" } });
      client.notificationHandler({ method: "item/completed", params: { threadId: "th-other-live", item: { type: "agentMessage", phase: "final_answer", text: "Hijacked" } } });
      client.notificationHandler({ method: "error", params: { threadId: "th-other-live", error: { message: "unrelated failure" } } });
      client.notificationHandler({ method: "item/started", params: { threadId: "th-main", turnId: "turn-main", item: { type: "collabAgentToolCall", receiverThreadIds: ["th-sub"] } } });
      client.notificationHandler({ method: "item/completed", params: { threadId: "th-main", turnId: "turn-main", item: { type: "fileChange", changes: [{ path: "lib/legit.mjs" }] } } });
      client.notificationHandler({ method: "item/completed", params: { threadId: "th-main", turnId: "turn-main", item: { type: "agentMessage", phase: "final_answer", text: "Legit answer" } } });
      client.notificationHandler({ method: "turn/completed", params: { threadId: "th-main", turn: { id: "turn-main", status: "completed" } } });
    });
    return { turn: { id: "turn-main", status: "inProgress" } };
  });

  assert.deepEqual([...state.threadIds], ["th-main", "th-sub"]);
  assert.equal(state.threadLabels.has("th-other"), false);
  assert.equal(state.threadLabels.has("th-other-live"), false);
  assert.equal(state.threadLabels.get("th-sub"), "sub-worker");
  assert.deepEqual(collectTouchedFiles(state.fileChanges), ["lib/legit.mjs"]);
  assert.equal(state.lastAgentMessage, "Legit answer");
  assert.equal(state.error, null);
  assert.ok(forwarded.includes("thread/started"));
});

test("stop-review-gate inner timeout leaves margin before outer hooks.json deadline", () => {
  const hooks = readJsonFile(new URL("../hooks.json", import.meta.url));
  const stopTimeoutSec = hooks["codex-stop-review-gate"].Stop[0].timeout;
  assert.ok(STOP_REVIEW_TIMEOUT_MS < stopTimeoutSec * 1000);
  assert.ok(stopTimeoutSec * 1000 - STOP_REVIEW_TIMEOUT_MS >= 30_000);

  const dir = makeTempDir("agy-stop-timeout-");
  try {
    let seenTimeout = null;
    const decision = evaluateStopReviewGate(
      { terminationReason: "NO_TOOL_CALL", cwd: dir },
      {
        rootDir: dir,
        getConfigImpl: () => ({ stopReviewGate: true, sandboxMode: "read-only" }),
        getAvailabilityImpl: () => ({ available: true, detail: "ok" }),
        resolveSandboxImpl: () => ({ sandbox: "read-only" }),
        spawnSyncImpl: (_cmd, _args, opts) => {
          seenTimeout = opts.timeout;
          return { error: { code: "ETIMEDOUT" }, status: null, stdout: "", stderr: "" };
        }
      }
    );
    assert.equal(seenTimeout, STOP_REVIEW_TIMEOUT_MS);
    assert.equal(decision.decision, "continue");
    assert.match(decision.reason, /timed out after 14 minutes/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("renderStoredJobResult preserves failure details and stderr on partial failed review results", () => {
  const job = { id: "rev-partial-1", title: "Codex Review", status: "failed", threadId: "th-rev-1" };
  const rendered = renderNativeReviewResult(
    { status: 1, stdout: "Partial finding note", stderr: "trace line 1", errorMessage: "Stream interrupted" },
    { reviewLabel: "Review", targetLabel: "working tree", reasoningSummary: [] }
  );
  const outWithRendered = renderStoredJobResult(job, {
    ...job,
    rendered,
    result: { codex: { status: 1, stdout: "Partial finding note", stderr: "trace line 1", error: "Stream interrupted" } }
  });
  assert.match(outWithRendered, /Partial finding note/);
  assert.match(outWithRendered, /Error: Stream interrupted/);
  assert.match(outWithRendered, /trace line 1/);

  const outLegacyRaw = renderStoredJobResult(job, {
    ...job,
    rendered: null,
    errorMessage: "Quota limit hit",
    result: { codex: { status: 1, stdout: "Partial output", stderr: "stderr detail" } }
  });
  assert.match(outLegacyRaw, /Partial output/);
  assert.match(outLegacyRaw, /Error: Quota limit hit/);
  assert.match(outLegacyRaw, /stderr detail/);
});

test("sessionId enforcement blocks blank MCP sessionId and cross-session cancel or resume bypass", async () => {
  const dir = makeTempDir("agy-session-bypass-");
  const binDir = path.join(dir, "bin");
  fs.mkdirSync(binDir, { recursive: true });
  fs.writeFileSync(
    path.join(binDir, "codex"),
    '#!/usr/bin/env node\nif (process.argv.includes("--version")) { console.log("codex-cli 0.177.4"); process.exit(0); }\nconsole.log("ok");\n',
    { mode: 0o755 }
  );
  const server = createMcpServer();
  try {
    for (const tool of ["status", "cancel", "rescue"]) {
      const res = await server.handleMessage({ id: tool, method: "tools/call", params: { name: tool, arguments: { cwd: dir, sessionId: "   " } } });
      assert.equal(res.result.isError, true);
      assert.match(res.result.content[0].text, /sessionId.*non-empty string/);
    }

    const hookBlank = evaluatePreToolSession({
      cwd: dir,
      conversationId: "conv-a",
      toolCall: { name: "mcp_codex_companion_cancel", args: { sessionId: "   " } }
    });
    assert.deepEqual(hookBlank.overwrite, { sessionId: "conv-a" });

    await withEnv({ PATH: `${binDir}:${process.env.PATH}`, PLUGIN_DATA: path.join(dir, "pdata") }, async () => {
      createJobFiles(dir, "job-b-queued", { id: "job-b-queued", kind: "task", jobClass: "task", sessionId: "conv-b", status: "queued", phase: "queued" });
      createJobFiles(dir, "task-b-done", { id: "task-b-done", kind: "task", jobClass: "task", sessionId: "conv-b", threadId: "th-b", status: "completed", phase: "done" });

      await runWithSessionContext({ sessionId: hookBlank.overwrite.sessionId }, async () => {
        assert.equal(actionTaskResumeCandidate({ cwd: dir }).payload.available, false);
        await assert.rejects(() => actionCancel({ cwd: dir }), /No active/);
        await assert.rejects(() => actionTask({ cwd: dir, resume: true, prompt: "steal" }), /No previous Codex task thread/);
      });
      await runWithSessionContext({ sessionId: "conv-b" }, async () => {
        assert.equal(actionTaskResumeCandidate({ cwd: dir }).payload.candidate?.id, "task-b-done");
      });
      assert.equal(listJobs(dir).find((j) => j.id === "job-b-queued")?.status, "queued");
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("malformed persisted state schema fails closed on state reads, writes, and stop-gate", () => {
  const dir = makeTempDir("agy-bad-state-");
  try {
    withEnv({ PLUGIN_DATA: path.join(dir, "pdata") }, () => {
      setConfig(dir, "stopReviewGate", true);
      const stateFile = resolveStateFile(dir);
      const samples = [
        '{"version":1,"config":null,"jobs":{}}',
        '{"version":1,"config":{},"jobs":[]}',
        '{"version":2,"config":{"stopReviewGate":false},"jobs":[]}',
        '{"version":1,"config":{"stopReviewGate":false,"sandboxMode":"bogus"},"jobs":[]}',
        '{"version":1,"config":{"stopReviewGate":false},"jobs":[null]}'
      ];
      for (const raw of samples) {
        fs.writeFileSync(stateFile, raw, "utf8");
        assert.throws(() => getConfig(dir), /state\.json/);
        assert.throws(() => setConfig(dir, "stopReviewGate", false), /state\.json/);
        assert.throws(() => saveState(dir, { version: 1, config: { stopReviewGate: false, sandboxMode: "auto" }, jobs: [] }), /state\.json/);
        assert.equal(fs.readFileSync(stateFile, "utf8"), raw);
        const decision = evaluateStopReviewGate({ terminationReason: "NO_TOOL_CALL", cwd: dir }, { rootDir: dir });
        assert.equal(decision.decision, "continue");
        assert.match(decision.reason, /could not read workspace state\/config/);
      }
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("actionSetup validates all options before persisting any configuration change", async () => {
  const dir = makeTempDir("agy-setup-atomic-");
  try {
    await withEnv({ PLUGIN_DATA: path.join(dir, "pdata") }, async () => {
      await actionSetup({ cwd: dir, enableReviewGate: true });
      assert.equal(getConfig(dir).stopReviewGate, true);
      await assert.rejects(
        () => actionSetup({ cwd: dir, disableReviewGate: true, sandboxMode: "invalid-sandbox" }),
        /Unsupported sandbox mode/
      );
      assert.deepEqual(getConfig(dir), { stopReviewGate: true, sandboxMode: "auto" });
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
