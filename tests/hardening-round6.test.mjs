import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import test from "node:test";

import { parseArgs } from "../lib/args.mjs";
import { parseBrokerEndpoint } from "../lib/broker-endpoint.mjs";
import { ensureBrokerSession, resolveBrokerLockFile, sendBrokerShutdown, teardownBrokerSession } from "../lib/broker-lifecycle.mjs";
import { executeCancelJob } from "../lib/job-cancel.mjs";
import { binaryAvailable } from "../lib/process.mjs";
import { createJobFiles, readJobFile, resolveJobFile } from "../lib/state.mjs";
import { createJobRecord, runTrackedJob } from "../lib/tracked-jobs.mjs";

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
  return Promise.resolve().then(fn).finally(() => {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
}

test("executeCancelJob + runTrackedJob resolves cancel-vs-interrupted race as cancelled, preserves real completion, and clears rejected intent", async (t) => {
  const dir = makeTempDir("agy-r6-cancelrace-");
  const ws = path.join(dir, "ws");
  const pdata = path.join(dir, "pdata");
  fs.mkdirSync(ws, { recursive: true });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  await withEnv({ PLUGIN_DATA: pdata }, async () => {
    const realWs = fs.realpathSync.native(ws);

    // 1. Worker finalizes interrupted turn before interruptFn resolves -> stays cancelled
    const job1 = createJobRecord({
      id: "cancel-race-1",
      kind: "task",
      jobClass: "task",
      status: "running",
      executionMode: "background",
      workspaceRoot: realWs,
      threadId: "th-1",
      turnId: "tu-1",
      workerPid: process.pid
    });
    createJobFiles(realWs, job1.id, job1);
    let releaseRunner;
    const runnerPromise = runTrackedJob(
      job1,
      () => new Promise((resolve) => { releaseRunner = resolve; }),
      { executionMode: "background", alreadyClaimed: true }
    );
    const cancelRes = await executeCancelJob({
      cwd: realWs,
      jobId: job1.id,
      verifyWorkerFn: () => ({ verified: false, alive: false }),
      terminateFn: () => {},
      interruptFn: async () => {
        releaseRunner({ exitStatus: 1, turnStatus: "interrupted", threadId: "th-1", turnId: "tu-1", payload: {}, rendered: "interrupted\n", summary: "interrupted" });
        await runnerPromise;
        return { attempted: true, interrupted: true, transport: "broker" };
      }
    });
    assert.equal(cancelRes.payload.status, "cancelled");
    assert.equal(readJobFile(resolveJobFile(realWs, job1.id)).status, "cancelled");

    // 2. Genuine completion race wins before cancel -> stays completed and cancel throws
    const job2 = createJobRecord({
      id: "cancel-race-2",
      kind: "task",
      jobClass: "task",
      status: "running",
      executionMode: "background",
      workspaceRoot: realWs,
      threadId: "th-2",
      turnId: "tu-2",
      workerPid: process.pid
    });
    createJobFiles(realWs, job2.id, job2);
    let releaseDone;
    const donePromise = runTrackedJob(
      job2,
      () => new Promise((resolve) => { releaseDone = resolve; }),
      { executionMode: "background", alreadyClaimed: true }
    );
    await assert.rejects(
      () =>
        executeCancelJob({
          cwd: realWs,
          jobId: job2.id,
          verifyWorkerFn: () => ({ verified: false, alive: false }),
          terminateFn: () => {},
          interruptFn: async () => {
            releaseDone({ exitStatus: 0, turnStatus: "completed", threadId: "th-2", turnId: "tu-2", payload: {}, rendered: "done\n", summary: "done" });
            await donePromise;
            return { attempted: true, interrupted: true, transport: "broker" };
          }
        }),
      /already finished with status "completed"/
    );
    assert.equal(readJobFile(resolveJobFile(realWs, job2.id)).status, "completed");

    // 3. Rejected foreground interrupt clears cancelRequestedAt so later natural interruption does not misclassify
    const job3 = createJobRecord({
      id: "cancel-race-3",
      kind: "task",
      jobClass: "task",
      status: "running",
      executionMode: "foreground",
      workspaceRoot: realWs,
      threadId: "th-3",
      turnId: "tu-3"
    });
    createJobFiles(realWs, job3.id, job3);
    await assert.rejects(
      () =>
        executeCancelJob({
          cwd: realWs,
          jobId: job3.id,
          interruptFn: async () => ({ attempted: true, interrupted: false, detail: "busy" })
        }),
      /Cannot cancel foreground job/
    );
    const stored3 = readJobFile(resolveJobFile(realWs, job3.id));
    assert.equal(stored3.status, "running");
    assert.equal(stored3.cancelRequestedAt, null);

    // 4. Concurrent dual-cancel: Caller A failure only clears its own token, preserving Caller B intent
    const job4 = createJobRecord({
      id: "cancel-race-4",
      kind: "task",
      jobClass: "task",
      status: "running",
      executionMode: "background",
      workspaceRoot: realWs,
      threadId: "th-4",
      turnId: "tu-4",
      workerPid: process.pid
    });
    createJobFiles(realWs, job4.id, job4);
    let releaseRunner4;
    const runner4 = runTrackedJob(
      job4,
      () => new Promise((resolve) => { releaseRunner4 = resolve; }),
      { executionMode: "background", alreadyClaimed: true }
    );
    let enteredB = false;
    let notifyEnteredB;
    const bReady = new Promise((r) => { notifyEnteredB = r; });
    const cancelA = executeCancelJob({
      cwd: realWs,
      jobId: job4.id,
      verifyWorkerFn: () => ({ verified: false, alive: false }),
      terminateFn: () => {},
      interruptFn: async () => {
        await bReady;
        return { attempted: true, interrupted: false, transport: "broker", detail: "caller A failed" };
      }
    });
    const cancelB = (async () => {
      for (let i = 0; i < 40; i += 1) {
        const cur = readJobFile(resolveJobFile(realWs, job4.id));
        if (Array.isArray(cur.cancelTokens) && cur.cancelTokens.length >= 1) break;
        await new Promise((r) => setTimeout(r, 10));
      }
      return executeCancelJob({
        cwd: realWs,
        jobId: job4.id,
        verifyWorkerFn: () => ({ verified: false, alive: false }),
        terminateFn: () => {},
        interruptFn: async () => {
          enteredB = true;
          notifyEnteredB();
          await new Promise((r) => setTimeout(r, 40));
          releaseRunner4({ exitStatus: 1, turnStatus: "interrupted", threadId: "th-4", turnId: "tu-4", payload: {}, rendered: "interrupted\n", summary: "interrupted" });
          await runner4;
          return { attempted: true, interrupted: true, transport: "broker" };
        }
      });
    })();
    await assert.rejects(() => cancelA, /caller A failed/);
    const resB = await cancelB;
    assert.equal(enteredB, true);
    assert.equal(resB.payload.status, "cancelled");
    assert.equal(readJobFile(resolveJobFile(realWs, job4.id)).status, "cancelled");
  });
});

test("broker stops accepting new clients and work immediately upon admitting broker/shutdown", async (t) => {
  const dir = makeTempDir("agy-r6-brokershut-");
  const binDir = path.join(dir, "bin");
  const pdata = path.join(dir, "pdata");
  const home = path.join(dir, "home");
  for (const d of [binDir, home]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(binDir, "bwrap"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  fs.writeFileSync(
    path.join(binDir, "codex"),
    `#!/usr/bin/env node
const readline = require("node:readline");
const a = process.argv.slice(2);
if (a[0] === "--version") { console.log("codex-cli 0.99.0"); process.exit(0); }
if (a[0] === "app-server" && a[1] === "--help") { console.log("ok"); process.exit(0); }
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (l) => {
  const m = JSON.parse(l);
  if (m.id != null && m.method === "initialize") process.stdout.write(JSON.stringify({ id: m.id, result: {} }) + "\\n");
});
`,
    { mode: 0o755 }
  );

  let session = null;
  t.after(async () => {
    if (session?.endpoint) {
      await sendBrokerShutdown(session.endpoint, 500).catch(() => {});
      teardownBrokerSession(session);
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  await withEnv({ PLUGIN_DATA: pdata, PATH: `${binDir}:${process.env.PATH}`, CODEX_HOME: home }, async () => {
    const realDir = fs.realpathSync.native(dir);
    session = await ensureBrokerSession(realDir);
    const { path: sockPath } = parseBrokerEndpoint(session.endpoint);
    const lockFile = resolveBrokerLockFile(realDir);

    const client1 = net.createConnection({ path: sockPath });
    client1.setEncoding("utf8");
    const replies1 = [];
    let buf = "";
    client1.on("data", (c) => {
      buf += c;
      let idx = buf.indexOf("\n");
      while (idx !== -1) {
        replies1.push(JSON.parse(buf.slice(0, idx)));
        buf = buf.slice(idx + 1);
        idx = buf.indexOf("\n");
      }
    });
    await new Promise((r) => client1.once("connect", r));
    client1.write(`${JSON.stringify({ id: 1, method: "initialize", params: {} })}\n`);
    for (let i = 0; i < 50 && replies1.length === 0; i += 1) await new Promise((r) => setTimeout(r, 20));
    assert.equal(replies1[0]?.id, 1);

    // Hold broker lock briefly so broker/shutdown suspends while clearing session metadata
    fs.writeFileSync(lockFile, JSON.stringify({ pid: process.pid, token: "hold" }), { flag: "wx" });
    setTimeout(() => { try { fs.unlinkSync(lockFile); } catch {} }, 250);

    client1.write(`${JSON.stringify({ id: 2, method: "broker/shutdown", params: {} })}\n`);
    await new Promise((r) => setTimeout(r, 40));

    // Client 2 attempting to connect during shutdown cleanup must be rejected
    const lateConnOutcome = await new Promise((resolve) => {
      const c2 = net.createConnection({ path: sockPath });
      let timer = setTimeout(() => { c2.destroy(); resolve("timeout"); }, 1000);
      c2.on("connect", () => {
        c2.write(`${JSON.stringify({ id: 9, method: "initialize", params: {} })}\n`);
      });
      c2.on("data", (d) => {
        clearTimeout(timer);
        c2.destroy();
        resolve(`data:${String(d)}`);
      });
      c2.on("error", (err) => {
        clearTimeout(timer);
        resolve(`error:${err.code}`);
      });
      c2.on("close", () => {
        clearTimeout(timer);
        resolve("closed");
      });
    });
    assert.match(lateConnOutcome, /^(?:error:|closed|data:.*shutting down)/);

    for (let i = 0; i < 60 && replies1.length < 2; i += 1) await new Promise((r) => setTimeout(r, 25));
    assert.deepEqual(replies1[1]?.result, { shutdown: true, deferred: false });
    client1.destroy();
  });
});

test("parseArgs rejects invalid inline boolean values and binaryAvailable enforces bounded probe timeout", () => {
  const ok = parseArgs(["--write=true", "--json=false"], { booleanOptions: ["write", "json"] });
  assert.deepEqual(ok.options, { write: true, json: false });
  assert.equal(parseArgs(["--write"], { booleanOptions: ["write"] }).options.write, true);
  for (const bad of ["--write=0", "--write=1", "--write=False", "--write=yes", "--write="]) {
    assert.throws(() => parseArgs([bad], { booleanOptions: ["write"] }), /Invalid boolean value/);
  }

  const t0 = Date.now();
  const res = binaryAvailable(process.execPath, ["-e", 'process.on("SIGTERM", () => {}); setTimeout(() => {}, 10000);'], { timeout: 150 });
  assert.equal(res.available, false);
  assert.match(res.detail, /timed out/);
  assert.ok(Date.now() - t0 < 1000);
});
