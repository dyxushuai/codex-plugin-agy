import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { actionStatus, actionTask } from "../lib/actions.mjs";
import { ensureBrokerSession, loadBrokerSession, saveBrokerSession, sendBrokerShutdown, waitForBrokerEndpoint } from "../lib/broker-lifecycle.mjs";
import { captureTurn } from "../lib/codex-turn.mjs";
import { runAppServerReview, runAppServerTurn } from "../lib/codex.mjs";
import { buildSingleJobSnapshot, resolveCancelableJob, resolveResultJob } from "../lib/job-control.mjs";
import { executeTaskRun, findLatestResumableTaskJob, waitForSingleJobSnapshot } from "../lib/job-runner.mjs";
import { validatePersistedState } from "../lib/legacy-migration.mjs";
import { renderNativeReviewResult, renderReviewResult } from "../lib/render.mjs";
import { resetBwrapProbeCache } from "../lib/sandbox.mjs";
import { runWithSessionContext } from "../lib/session-context.mjs";
import { createJobFiles, listJobs, MAX_JOBS, resolveJobFile, resolveStateFile, saveState } from "../lib/state.mjs";
import { evaluateStopReviewGate } from "../scripts/hooks/stop-review-gate.mjs";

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

test("captureTurn catches throwing progress handlers inside live notifications", async () => {
  const client = { notificationHandler: null, setNotificationHandler(fn) { this.notificationHandler = fn; } };
  await assert.rejects(
    () =>
      captureTurn(
        client,
        "th-boom",
        async () => {
          setImmediate(() => {
            client.notificationHandler({
              method: "item/completed",
              params: { threadId: "th-boom", turnId: "turn-1", item: { type: "agentMessage", text: "msg" } }
            });
          });
          return { turn: { id: "turn-1", status: "inProgress" } };
        },
        {
          onProgress() {
            throw new Error("state lock timed out");
          }
        }
      ),
    /state lock timed out/
  );
});

test("waitForBrokerEndpoint bounds stalled probes and preserves live slow broker session", { timeout: 15000 }, async () => {
  const dir = makeTempDir("agy-probe-stall-");
  const ws = path.join(dir, "ws");
  const sockPath = path.join(dir, "stall.sock");
  fs.mkdirSync(ws, { recursive: true });
  const serverSockets = new Set();
  const srv = net.createServer({ allowHalfOpen: true }, (sock) => {
    serverSockets.add(sock);
    sock.resume();
    sock.on("close", () => serverSockets.delete(sock));
  });
  await new Promise((resolve) => srv.listen(sockPath, resolve));
  try {
    const started = Date.now();
    const ready = await waitForBrokerEndpoint(`unix:${sockPath}`, 60);
    const elapsed = Date.now() - started;
    assert.equal(ready, false);
    assert.ok(elapsed < 400, `probe took too long: ${elapsed}ms`);

    await withEnv({ PLUGIN_DATA: path.join(dir, "pdata") }, async () => {
      saveBrokerSession(ws, {
        endpoint: `unix:${sockPath}`,
        pidFile: path.join(dir, "broker.pid"),
        logFile: path.join(dir, "broker.log"),
        sessionDir: dir,
        pid: process.pid
      });
      const res = await ensureBrokerSession(ws, { existingProbeTimeoutMs: 60 });
      assert.equal(res, null);
      assert.equal(fs.existsSync(sockPath), true);
      assert.equal(loadBrokerSession(ws)?.endpoint, `unix:${sockPath}`);
    });
  } finally {
    for (const sock of serverSockets) sock.destroy();
    await new Promise((resolve) => srv.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("explicit exact and prefix job references enforce session isolation", async () => {
  const dir = makeTempDir("agy-explicit-scope-");
  try {
    await withEnv({ PLUGIN_DATA: path.join(dir, "pdata") }, async () => {
      createJobFiles(dir, "task-b-exact", {
        id: "task-b-exact", kind: "task", jobClass: "task", sessionId: "conv-b", status: "queued", phase: "queued", rendered: "secret"
      });
      createJobFiles(dir, "task-b-done", {
        id: "task-b-done", kind: "task", jobClass: "task", sessionId: "conv-b", status: "completed", phase: "done", rendered: "B done"
      });

      await runWithSessionContext({ sessionId: "conv-a" }, async () => {
        for (const ref of ["task-b-exact", "task-b-e"]) {
          assert.throws(() => buildSingleJobSnapshot(dir, ref), /No job found/);
          assert.throws(() => resolveCancelableJob(dir, ref), /No job found/);
        }
        for (const ref of ["task-b-done", "task-b-d"]) {
          assert.throws(() => resolveResultJob(dir, ref), /No job found/);
        }
        await assert.rejects(() => actionStatus({ cwd: dir, jobId: "task-b-exact" }), /No job found/);

        const exactAll = await actionStatus({ cwd: dir, jobId: "task-b-exact", all: true });
        assert.equal(exactAll.payload.job.id, "task-b-exact");
        assert.equal(exactAll.payload.job.crossSession, true);
        assert.equal(exactAll.rendered.includes("/codex:cancel task-b-exact"), false);

        const waitAll = await actionStatus({ cwd: dir, jobId: "task-b-exact", all: true, wait: true, timeoutMs: 0 });
        assert.equal(waitAll.payload.job.id, "task-b-exact");
        assert.equal(waitAll.payload.waitTimedOut, true);

        const doneAll = await actionStatus({ cwd: dir, jobId: "task-b-done", all: true });
        assert.equal(doneAll.payload.job.id, "task-b-done");
        assert.equal(doneAll.rendered.includes("/codex:result task-b-done"), false);

        const listAll = await actionStatus({ cwd: dir, all: true });
        assert.equal(listAll.rendered.includes("/codex:status task-b-exact --all"), true);
        assert.equal(listAll.rendered.includes("/codex:cancel task-b-exact"), false);
        assert.equal(listAll.rendered.includes("/codex:result task-b-done"), false);
      });

      runWithSessionContext({ sessionId: "conv-b" }, () => {
        assert.equal(buildSingleJobSnapshot(dir, "task-b-e").job.id, "task-b-exact");
        assert.equal(resolveCancelableJob(dir, "task-b-e").job.id, "task-b-exact");
        assert.equal(resolveResultJob(dir, "task-b-d").job.id, "task-b-done");
      });
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("pruning ignores forged external logFile paths and state validation rejects unsafe job IDs", async () => {
  const dir = makeTempDir("agy-prune-safe-");
  const sentinel = path.join(dir, "outside-sentinel.log");
  fs.writeFileSync(sentinel, "keep me", "utf8");
  try {
    await withEnv({ PLUGIN_DATA: path.join(dir, "pdata") }, () => {
      assert.throws(
        () =>
          validatePersistedState(
            { version: 1, config: { stopReviewGate: false, sandboxMode: "auto" }, jobs: [{ id: "../escape", status: "completed" }] },
            "/tmp/fake/state.json"
          ),
        /state\.json/
      );
      assert.throws(() => resolveJobFile(dir, "../escape"), /Invalid job id/);

      const jobs = [];
      for (let i = 0; i < MAX_JOBS + 3; i += 1) {
        const id = `old-job-${String(i).padStart(3, "0")}`;
        jobs.push({
          id,
          status: "completed",
          updatedAt: new Date(1_700_000_000_000 + i * 1000).toISOString(),
          logFile: sentinel
        });
      }
      const next = saveState(dir, {
        version: 1,
        config: { stopReviewGate: false, sandboxMode: "auto" },
        jobs
      });
      assert.equal(next.jobs.length, MAX_JOBS);
      assert.equal(fs.existsSync(sentinel), true);
      assert.equal(fs.readFileSync(sentinel, "utf8"), "keep me");
      assert.equal(fs.existsSync(resolveStateFile(dir)), true);
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("timeoutMs:0 returns immediately, ephemeral tasks stay non-resumable, and task errors surface to stop-gate", { timeout: 15000 }, async () => {
  const dir = makeTempDir("agy-task-contract-");
  const binDir = path.join(dir, "bin");
  fs.mkdirSync(binDir, { recursive: true });
  fs.writeFileSync(path.join(binDir, "bwrap"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  fs.writeFileSync(
    path.join(binDir, "codex"),
    `#!/usr/bin/env node
const rl = require("node:readline").createInterface({ input: process.stdin });
if (process.argv.includes("--version")) { console.log("codex-cli 0.177.4"); process.exit(0); }
if (process.argv.includes("app-server") && process.argv.includes("--help")) { console.log("ok"); process.exit(0); }
const send = (m) => process.stdout.write(JSON.stringify(m) + "\\n");
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.id == null) return;
  if (msg.method === "initialize") return send({ id: msg.id, result: {} });
  if (msg.method === "thread/start") {
    const map = { "read-only": "readOnly", "workspace-write": "workspaceWrite", "danger-full-access": "dangerFullAccess" };
    return send({ id: msg.id, result: { thread: { id: "th-ephemeral" }, sandbox: { type: map[msg.params.sandbox] || "readOnly" } } });
  }
  if (msg.method === "turn/start") {
    const promptText = msg.params?.input?.[0]?.text || "";
    send({ id: msg.id, result: { turn: { id: "turn-fail", status: "inProgress" } } });
    if (promptText.includes("ok-stderr")) {
      process.stderr.write("diagnostic warning on stderr\\n");
      send({ method: "item/completed", params: { threadId: msg.params.threadId, turnId: "turn-fail", item: { type: "agentMessage", phase: "final_answer", text: "all good" } } });
      send({ method: "turn/completed", params: { threadId: msg.params.threadId, turn: { id: "turn-fail", status: "completed" } } });
    } else {
      send({ method: "turn/completed", params: { threadId: msg.params.threadId, turn: { id: "turn-fail", status: "failed", error: { message: "provider auth missing" } } } });
    }
    return;
  }
  send({ id: msg.id, result: {} });
});`,
    { mode: 0o755 }
  );

  const pdata = path.join(dir, "pdata");
  resetBwrapProbeCache();
  try {
    await withEnv(
      {
        PATH: `${binDir}:${process.env.PATH}`,
        PLUGIN_DATA: pdata,
        AGY_CODEX_SANDBOX: undefined,
        CODEX_HOME: path.join(dir, "codex-home")
      },
      async () => {
        createJobFiles(dir, "active-zero-wait", { id: "active-zero-wait", kind: "task", jobClass: "task", status: "running", phase: "starting" });
        const t0 = Date.now();
        const snap = await waitForSingleJobSnapshot(dir, "active-zero-wait", { timeoutMs: 0 });
        assert.equal(snap.waitTimedOut, true);
        assert.equal(snap.timeoutMs, 0);
        assert.ok(Date.now() - t0 < 200);

        assert.equal(
          findLatestResumableTaskJob([{ id: "eph-1", jobClass: "task", kind: "task", resumable: false, threadId: "th-eph", status: "failed" }]),
          null
        );

        const ephOutcome = await actionTask({ cwd: dir, prompt: "ephemeral check", ephemeral: true });
        assert.equal(ephOutcome.exitStatus, 1);
        assert.equal(ephOutcome.payload.errorMessage, "provider auth missing");
        assert.equal(findLatestResumableTaskJob(listJobs(dir)), null);

        const taskOutcome = await executeTaskRun({ cwd: dir, prompt: "run", ephemeral: true });
        const decision = evaluateStopReviewGate(
          { terminationReason: "NO_TOOL_CALL", cwd: dir },
          {
            rootDir: dir,
            getConfigImpl: () => ({ stopReviewGate: true, sandboxMode: "auto" }),
            getAvailabilityImpl: () => ({ available: true }),
            resolveSandboxImpl: () => ({ sandbox: "read-only" }),
            spawnSyncImpl: () => ({ status: taskOutcome.exitStatus, stdout: JSON.stringify(taskOutcome.payload), stderr: "" })
          }
        );
        assert.equal(decision.decision, "continue");
        assert.match(decision.reason, /provider auth missing/);

        const okTask = await executeTaskRun({ cwd: dir, prompt: "run ok-stderr", ephemeral: true });
        assert.equal(okTask.exitStatus, 0);
        assert.equal(okTask.payload.errorMessage, null);
      }
    );
  } finally {
    resetBwrapProbeCache();
    await withEnv({ PLUGIN_DATA: pdata }, async () => {
      const s = loadBrokerSession(dir);
      if (s?.endpoint) await sendBrokerShutdown(s.endpoint).catch(() => {});
    }).catch(() => {});
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("read-only resume requires sandbox metadata, native review requires output, and warnings render", { timeout: 15000 }, async () => {
  const dir = makeTempDir("agy-codex-hardening-");
  const binDir = path.join(dir, "bin");
  const callsLog = path.join(dir, "calls.log");
  fs.mkdirSync(binDir, { recursive: true });
  fs.writeFileSync(
    path.join(binDir, "codex"),
    `#!/usr/bin/env node
const fs = require("node:fs");
const rl = require("node:readline").createInterface({ input: process.stdin });
if (process.argv.includes("--version")) { console.log("codex-cli 0.177.4"); process.exit(0); }
if (process.argv.includes("app-server") && process.argv.includes("--help")) { console.log("ok"); process.exit(0); }
const send = (m) => process.stdout.write(JSON.stringify(m) + "\\n");
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.id == null) return;
  fs.appendFileSync(${JSON.stringify(callsLog)}, msg.method + "\\n");
  if (msg.method === "initialize") return send({ id: msg.id, result: {} });
  if (msg.method === "thread/start") return send({ id: msg.id, result: { thread: { id: "th-rev-empty" }, sandbox: { type: "readOnly" } } });
  if (msg.method === "thread/resume") return send({ id: msg.id, result: { thread: { id: msg.params.threadId } } });
  if (msg.method === "review/start") {
    send({ id: msg.id, result: { turn: { id: "turn-rev", status: "inProgress" }, reviewThreadId: "th-rev-empty" } });
    send({ method: "turn/completed", params: { threadId: "th-rev-empty", turn: { id: "turn-rev", status: "completed" } } });
    return;
  }
  send({ id: msg.id, result: {} });
});`,
    { mode: 0o755 }
  );

  const pdata = path.join(dir, "pdata");
  try {
    await withEnv({ PATH: `${binDir}:${process.env.PATH}`, PLUGIN_DATA: pdata }, async () => {
      await assert.rejects(
        () => runAppServerTurn(dir, { resumeThreadId: "th-no-meta", prompt: "read", sandbox: "read-only" }),
        /did not report an effective sandbox mode/
      );
      assert.equal(fs.readFileSync(callsLog, "utf8").includes("turn/start"), false);

      const rev = await runAppServerReview(dir, { target: { type: "uncommittedChanges" }, sandbox: "read-only" });
      assert.equal(rev.status, 1);
      assert.match(rev.error.message, /without returning review output/);
    });

    const nativeRendered = renderNativeReviewResult(
      { status: 0, stdout: "LGTM", stderr: "" },
      { reviewLabel: "Review", targetLabel: "working tree", sandboxWarning: "bwrap unavailable fallback" }
    );
    assert.match(nativeRendered, /Note: bwrap unavailable fallback/);

    const advRendered = renderReviewResult(
      { parsed: { verdict: "approve", summary: "ok", findings: [], next_steps: [] }, parseError: null },
      { reviewLabel: "Adversarial Review", targetLabel: "working tree", sandboxWarning: "bwrap unavailable fallback" }
    );
    assert.match(advRendered, /Note: bwrap unavailable fallback/);
    const parseErrRendered = renderReviewResult(
      { parsed: null, parseError: "bad json", rawOutput: "{" },
      { reviewLabel: "Adversarial Review", targetLabel: "working tree", sandboxWarning: "bwrap unavailable fallback" }
    );
    assert.match(parseErrRendered, /Note: bwrap unavailable fallback/);
    const shapeErrRendered = renderReviewResult(
      { parsed: { wrong: true }, parseError: null, rawOutput: '{"wrong":true}' },
      { reviewLabel: "Adversarial Review", targetLabel: "working tree", sandboxWarning: "bwrap unavailable fallback" }
    );
    assert.match(shapeErrRendered, /Note: bwrap unavailable fallback/);
  } finally {
    await withEnv({ PLUGIN_DATA: pdata }, async () => {
      const s = loadBrokerSession(dir);
      if (s?.endpoint) await sendBrokerShutdown(s.endpoint).catch(() => {});
    }).catch(() => {});
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
