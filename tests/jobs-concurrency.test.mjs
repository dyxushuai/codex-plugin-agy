import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { actionCancel, actionReview, actionAdversarialReview, actionRunWorker } from "../lib/actions.mjs";
import { createTempDir } from "../lib/fs.mjs";
import { enqueueBackgroundJob, findLatestResumableTaskJob } from "../lib/job-runner.mjs";
import { runCommandChecked, verifyWorkerProcess } from "../lib/process.mjs";
import { resetBwrapProbeCache } from "../lib/sandbox.mjs";
import { cancelQueuedJob, loadState, MAX_JOBS, readJobFile, resolveJobFile, resolveStateDir, upsertJob, withStateLock, writeJobFile } from "../lib/state.mjs";

const ROOT_DIR = path.resolve(fileURLToPath(new URL("..", import.meta.url)));

function runNodeScript(code, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", code], {
      cwd: ROOT_DIR,
      env,
      stdio: ["ignore", "pipe", "pipe"]
    });
    let stderr = "";
    child.stderr.on("data", (d) => {
      stderr += d.toString();
    });
    child.on("exit", (codeExit) => {
      if (codeExit === 0) {
        resolve();
      } else {
        reject(new Error(`Worker exited ${codeExit}: ${stderr}`));
      }
    });
  });
}

test("state.mjs serializes concurrent multi-process writes and never prunes active jobs", async () => {
  const dir = createTempDir("agy-concurrent-state-");
  const prevPluginData = process.env.PLUGIN_DATA;
  const pluginData = path.join(dir, "data");
  process.env.PLUGIN_DATA = pluginData;

  try {
    const workspace = path.join(dir, "ws");
    fs.mkdirSync(workspace, { recursive: true });
    const env = { ...process.env, PLUGIN_DATA: pluginData };

    const workerCode = (prefix) => `
      import { upsertJob, writeJobFile } from "./lib/state.mjs";
      const ws = ${JSON.stringify(workspace)};
      for (let i = 0; i < 10; i++) {
        const id = "${prefix}-" + i;
        writeJobFile(ws, id, { id, status: "completed" });
        upsertJob(ws, { id, status: "completed" });
      }
    `;

    await Promise.all([runNodeScript(workerCode("wA"), env), runNodeScript(workerCode("wB"), env)]);

    const jobs = loadState(workspace).jobs;
    assert.equal(jobs.length, 20);
    for (let i = 0; i < 10; i += 1) {
      assert.equal(fs.existsSync(resolveJobFile(workspace, `wA-${i}`)), true);
      assert.equal(fs.existsSync(resolveJobFile(workspace, `wB-${i}`)), true);
    }

    // Active jobs are never evicted when terminal jobs exceed MAX_JOBS
    writeJobFile(workspace, "active-1", { id: "active-1", status: "running" });
    upsertJob(workspace, { id: "active-1", status: "running", updatedAt: "2020-01-01T00:00:00.000Z" });
    for (let i = 0; i < MAX_JOBS + 5; i += 1) {
      const id = `term-${i}`;
      writeJobFile(workspace, id, { id, status: "completed" });
      upsertJob(workspace, { id, status: "completed", updatedAt: `2026-01-01T00:${String(i).padStart(2, "0")}:00.000Z` });
    }
    const finalJobs = loadState(workspace).jobs;
    assert.ok(finalJobs.some((j) => j.id === "active-1"));
    assert.equal(fs.existsSync(resolveJobFile(workspace, "active-1")), true);
  } finally {
    if (prevPluginData === undefined) {
      delete process.env.PLUGIN_DATA;
    } else {
      process.env.PLUGIN_DATA = prevPluginData;
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("actionCancel never kills foreground host process and verifies background worker PIDs", async () => {
  const dir = createTempDir("agy-cancel-safe-");
  const prevPluginData = process.env.PLUGIN_DATA;
  process.env.PLUGIN_DATA = path.join(dir, "data");

  try {
    const workspace = path.join(dir, "ws");
    fs.mkdirSync(workspace, { recursive: true });

    const fgId = "fg-job-1";
    writeJobFile(workspace, fgId, {
      id: fgId,
      executionMode: "foreground",
      status: "running",
      threadId: "th-1",
      turnId: "turn-1"
    });
    upsertJob(workspace, { id: fgId, executionMode: "foreground", status: "running", threadId: "th-1", turnId: "turn-1" });

    let killed = false;
    await assert.rejects(
      () =>
        actionCancel({
          cwd: workspace,
          jobId: fgId,
          interruptFn: async () => ({ attempted: true, interrupted: false, detail: "busy" }),
          terminateFn: () => {
            killed = true;
          }
        }),
      /Cannot cancel foreground job/
    );
    assert.equal(killed, false);

    const acked = await actionCancel({
      cwd: workspace,
      jobId: fgId,
      interruptFn: async () => ({ attempted: true, interrupted: true }),
      terminateFn: () => {
        killed = true;
      }
    });
    assert.equal(acked.payload.status, "cancelled");
    assert.equal(killed, false);

    // Background job with mismatched / reused PID refuses termination
    const bgId = "bg-job-1";
    writeJobFile(workspace, bgId, {
      id: bgId,
      executionMode: "background",
      status: "running",
      workerPid: 999999
    });
    upsertJob(workspace, { id: bgId, executionMode: "background", status: "running", workerPid: 999999 });

    await assert.rejects(
      () =>
        actionCancel({
          cwd: workspace,
          jobId: bgId,
          interruptFn: async () => ({ attempted: false, interrupted: false }),
          verifyWorkerFn: () => ({ alive: true, verified: false, reason: "pid-reused" }),
          terminateFn: () => {
            killed = true;
          }
        }),
      /Refusing to terminate PID 999999/
    );
    assert.equal(killed, false);

    // verifyWorkerProcess cmdline check (Linux strict argv0 + flags)
    const cmdFile = path.join(dir, "cmdline");
    fs.writeFileSync(cmdFile, ["node", "--no-warnings", "/repo/scripts/codex-companion.mjs", "task-worker", "--cwd", "/ws", "--job-id", "bg-job-2"].join("\0"));
    assert.equal(verifyWorkerProcess(4242, "bg-job-2", { platform: "linux", procCmdlinePath: cmdFile }).verified, true);
    assert.equal(verifyWorkerProcess(4242, "other-job", { platform: "linux", procCmdlinePath: cmdFile }).reason, "pid-reused");

    // Reject unrelated executables or shell wrappers containing worker invocation as text
    const lessCmdFile = path.join(dir, "cmdline-less");
    fs.writeFileSync(lessCmdFile, ["less", "/repo/scripts/codex-companion.mjs", "task-worker", "--job-id", "bg-job-2"].join("\0"));
    assert.equal(verifyWorkerProcess(4242, "bg-job-2", { platform: "linux", procCmdlinePath: lessCmdFile }).verified, false);

    const shCmdFile = path.join(dir, "cmdline-sh");
    fs.writeFileSync(shCmdFile, ["sh", "-c", "node /repo/scripts/codex-companion.mjs task-worker --job-id bg-job-2"].join("\0"));
    assert.equal(verifyWorkerProcess(4242, "bg-job-2", { platform: "linux", procCmdlinePath: shCmdFile }).verified, false);

    // Reject duplicate --job-id, node -e, and -- passthrough
    const dupJobFile = path.join(dir, "cmdline-dup");
    fs.writeFileSync(dupJobFile, ["node", "/repo/scripts/codex-companion.mjs", "task-worker", "--job-id", "bg-job-2", "--job-id", "other-job"].join("\0"));
    assert.equal(verifyWorkerProcess(4242, "bg-job-2", { platform: "linux", procCmdlinePath: dupJobFile }).verified, false);

    const evalNodeFile = path.join(dir, "cmdline-eval");
    fs.writeFileSync(evalNodeFile, ["node", "-e", "console.log(1)", "/repo/scripts/codex-companion.mjs", "task-worker", "--job-id", "bg-job-2"].join("\0"));
    assert.equal(verifyWorkerProcess(4242, "bg-job-2", { platform: "linux", procCmdlinePath: evalNodeFile }).verified, false);

    const passthroughFile = path.join(dir, "cmdline-pass");
    fs.writeFileSync(passthroughFile, ["node", "/repo/scripts/codex-companion.mjs", "task-worker", "--", "--job-id", "bg-job-2"].join("\0"));
    assert.equal(verifyWorkerProcess(4242, "bg-job-2", { platform: "linux", procCmdlinePath: passthroughFile }).verified, false);

    // Non-Linux (darwin and win32 both fail closed when alive)
    const darwinAlive = verifyWorkerProcess(4242, "bg-job-2", {
      platform: "darwin",
      killImpl: () => {}
    });
    assert.equal(darwinAlive.alive, true);
    assert.equal(darwinAlive.verified, false);
    assert.equal(darwinAlive.reason, "identity-unverifiable-on-platform");

    const winAlive = verifyWorkerProcess(4242, "bg-job-2", {
      platform: "win32",
      killImpl: () => {}
    });
    assert.equal(winAlive.alive, true);
    assert.equal(winAlive.verified, false);
    assert.equal(winAlive.reason, "identity-unverifiable-on-platform");
  } finally {
    if (prevPluginData === undefined) {
      delete process.env.PLUGIN_DATA;
    } else {
      process.env.PLUGIN_DATA = prevPluginData;
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("enqueueBackgroundJob persists before spawn, guards PID update, and excludes stop-gate from resume", () => {
  const dir = createTempDir("agy-enqueue-");
  const prevPluginData = process.env.PLUGIN_DATA;
  process.env.PLUGIN_DATA = path.join(dir, "data");

  try {
    const workspace = path.join(dir, "ws");
    fs.mkdirSync(workspace, { recursive: true });

    let persistedBeforeSpawn = false;
    const job = {
      id: "bg-order-1",
      kind: "task",
      jobClass: "task",
      title: "Codex Task",
      workspaceRoot: workspace,
      summary: "Check order"
    };
    const request = { cwd: workspace, prompt: "Check order", jobId: job.id };

    const enqueued = enqueueBackgroundJob(workspace, job, request, {
      spawnImpl: () => {
        const stored = JSON.parse(fs.readFileSync(resolveJobFile(workspace, job.id), "utf8"));
        persistedBeforeSpawn = stored.status === "queued" && stored.request?.prompt === "Check order";
        // Simulate fast worker finishing before parent registers PID
        upsertJob(workspace, { id: job.id, status: "completed", phase: "done" });
        writeJobFile(workspace, job.id, { ...stored, status: "completed", phase: "done" });
        return { pid: 55555, unref() {} };
      }
    });
    assert.equal(persistedBeforeSpawn, true);
    assert.equal(enqueued.workerPid, 55555);
    assert.equal(loadState(workspace).jobs.find((j) => j.id === job.id)?.status, "completed");

    // stop-gate jobs must never shadow real rescue threads
    const picked = findLatestResumableTaskJob([
      { id: "gate-1", kind: "stop-gate", jobClass: "stop-gate", threadId: "th-gate", status: "completed" },
      { id: "task-1", kind: "task", jobClass: "task", threadId: "th-rescue", status: "completed" }
    ]);
    assert.equal(picked?.id, "task-1");
    assert.equal(picked?.threadId, "th-rescue");
  } finally {
    if (prevPluginData === undefined) {
      delete process.env.PLUGIN_DATA;
    } else {
      process.env.PLUGIN_DATA = prevPluginData;
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("cancelled queued job cannot execute in actionRunWorker and raced spawn is terminated", async () => {
  const dir = createTempDir("agy-queued-cancel-");
  const prevPluginData = process.env.PLUGIN_DATA;
  process.env.PLUGIN_DATA = path.join(dir, "data");

  try {
    const workspace = path.join(dir, "ws");
    fs.mkdirSync(workspace, { recursive: true });

    const job = {
      id: "task-q-cancel-1",
      kind: "task",
      jobClass: "task",
      executionMode: "background",
      title: "Codex Task",
      workspaceRoot: workspace,
      summary: "Should not run"
    };
    const request = { cwd: workspace, prompt: "Should not run", write: true, jobId: job.id };
    writeJobFile(workspace, job.id, { ...job, status: "queued", phase: "queued", workerPid: null, pid: null, request });
    upsertJob(workspace, { ...job, status: "queued", phase: "queued", workerPid: null, pid: null });

    await actionCancel({ cwd: workspace, jobId: job.id, interruptFn: async () => ({ attempted: false, interrupted: false }) });

    const outcome = await actionRunWorker({ cwd: workspace, jobId: job.id });
    assert.equal(outcome.skipped, true);
    assert.equal(loadState(workspace).jobs.find((j) => j.id === job.id)?.status, "cancelled");

    // Raced parent spawn after queued cancellation terminates verified child PID
    let killedPid = null;
    const job2 = { ...job, id: "task-q-cancel-2" };
    enqueueBackgroundJob(workspace, job2, { ...request, jobId: job2.id }, {
      spawnImpl: () => {
        upsertJob(workspace, { id: job2.id, status: "cancelled", phase: "cancelled" });
        return { pid: 77777, unref() {} };
      },
      verifyWorkerFn: () => ({ alive: true, verified: true }),
      terminateFn: (pid) => {
        killedPid = pid;
      }
    });
    assert.equal(killedPid, 77777);

    // Worker claims job & publishes PID during interruptFn await -> actionCancel re-reads fresh PID and terminates it
    const job3 = { ...job, id: "task-q-cancel-3" };
    writeJobFile(workspace, job3.id, { ...job3, status: "running", phase: "starting", workerPid: null, pid: null, threadId: "th-3", turnId: "turn-3", request });
    upsertJob(workspace, { ...job3, status: "running", phase: "starting", workerPid: null, pid: null, threadId: "th-3", turnId: "turn-3" });
    let killedLatePid = null;
    await actionCancel({
      cwd: workspace,
      jobId: job3.id,
      interruptFn: async () => {
        upsertJob(workspace, { id: job3.id, workerPid: 88888, pid: 88888 });
        writeJobFile(workspace, job3.id, { ...job3, status: "running", workerPid: 88888, pid: 88888 });
        return { attempted: true, interrupted: false, detail: "busy" };
      },
      verifyWorkerFn: (pid) => ({ alive: pid === 88888, verified: pid === 88888 }),
      terminateFn: (pid) => {
        killedLatePid = pid;
      }
    });
    assert.equal(killedLatePid, 88888);

    // Mismatched index (running) + file (queued) cannot be cancelled by cancelQueuedJob
    const job4 = { ...job, id: "task-q-cancel-4" };
    writeJobFile(workspace, job4.id, { ...job4, status: "queued", phase: "queued", request });
    upsertJob(workspace, { ...job4, status: "running", phase: "starting" });
    assert.equal(cancelQueuedJob(workspace, job4.id).transitioned, false);

    // Job completing during interruptFn await preserves completed status and rejects cancellation
    const job5 = { ...job, id: "task-q-cancel-5" };
    writeJobFile(workspace, job5.id, { ...job5, status: "running", phase: "starting", workerPid: 11111, pid: 11111, threadId: "th-5", turnId: "turn-5", request });
    upsertJob(workspace, { ...job5, status: "running", phase: "starting", workerPid: 11111, pid: 11111, threadId: "th-5", turnId: "turn-5" });
    await assert.rejects(
      () =>
        actionCancel({
          cwd: workspace,
          jobId: job5.id,
          interruptFn: async () => {
            upsertJob(workspace, { id: job5.id, status: "completed", phase: "done", workerPid: null, pid: null });
            writeJobFile(workspace, job5.id, { ...job5, status: "completed", phase: "done", rendered: "Real result\n" });
            return { attempted: true, interrupted: false, detail: "turn already finished" };
          },
          verifyWorkerFn: () => ({ alive: false, verified: false }),
          terminateFn: () => {}
        }),
      /already finished with status "completed"/
    );
    assert.equal(readJobFile(resolveJobFile(workspace, job5.id)).status, "completed");
    assert.equal(readJobFile(resolveJobFile(workspace, job5.id)).rendered, "Real result\n");
  } finally {
    if (prevPluginData === undefined) {
      delete process.env.PLUGIN_DATA;
    } else {
      process.env.PLUGIN_DATA = prevPluginData;
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("state.mjs recovers concurrent dead stale locks and empty crash lockfiles safely", async () => {
  const dir = createTempDir("agy-stale-lock-");
  const prevPluginData = process.env.PLUGIN_DATA;
  const pluginData = path.join(dir, "data");
  process.env.PLUGIN_DATA = pluginData;

  try {
    const workspace = path.join(dir, "ws");
    fs.mkdirSync(workspace, { recursive: true });
    const stateDir = resolveStateDir(workspace);
    fs.mkdirSync(path.join(stateDir, "jobs"), { recursive: true });
    const lockPath = path.join(stateDir, ".state.lock");

    // Stale lock with dead PID reclaimed concurrently by two contenders
    fs.writeFileSync(lockPath, JSON.stringify({ pid: 999998, createdAt: Date.now() - 60000, token: "dead-1" }), "utf8");
    const env = { ...process.env, PLUGIN_DATA: pluginData };
    const code = (id) => `
      import { upsertJob } from "./lib/state.mjs";
      upsertJob(${JSON.stringify(workspace)}, { id: ${JSON.stringify(id)}, status: "completed" });
    `;
    await Promise.all([runNodeScript(code("stale-A"), env), runNodeScript(code("stale-B"), env)]);
    assert.deepEqual(
      loadState(workspace).jobs.map((j) => j.id).sort(),
      ["stale-A", "stale-B"]
    );

    // Empty 0-byte lockfile older than staleMs is reclaimed
    fs.writeFileSync(lockPath, "", "utf8");
    const oldTime = new Date(Date.now() - 60000);
    fs.utimesSync(lockPath, oldTime, oldTime);
    upsertJob(workspace, { id: "after-empty-lock", status: "completed" });
    assert.ok(loadState(workspace).jobs.some((j) => j.id === "after-empty-lock"));

    // Live monotonic reclaim guard (gen0) held by an active PID is NOT stolen even if old
    const guard0Path = `${lockPath}.reclaim.tok-dead-guard.gen0`;
    fs.writeFileSync(lockPath, JSON.stringify({ pid: 999997, createdAt: Date.now() - 60000, token: "dead-guard" }), "utf8");
    fs.writeFileSync(guard0Path, JSON.stringify({ pid: process.pid, createdAt: Date.now() - 60000, token: "live-reclaimer" }), "utf8");
    assert.throws(
      () => withStateLock(workspace, () => {}, { timeoutMs: 80, staleMs: 100 }),
      /Timed out waiting for state lock/
    );
    assert.equal(fs.existsSync(guard0Path), true);

    // Abandoned dead gen0 advances cleanly to gen1 without deleting gen0 mid-race, then sweeps after lock win
    fs.writeFileSync(guard0Path, JSON.stringify({ pid: 999996, createdAt: Date.now() - 60000, token: "dead-reclaimer-0" }), "utf8");
    let insideLock = false;
    withStateLock(workspace, () => {
      insideLock = true;
    }, { timeoutMs: 300, staleMs: 50 });
    assert.equal(insideLock, true);
    assert.equal(fs.existsSync(guard0Path), false);
  } finally {
    if (prevPluginData === undefined) {
      delete process.env.PLUGIN_DATA;
    } else {
      process.env.PLUGIN_DATA = prevPluginData;
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("actionReview and actionAdversarialReview reject explicit danger-full-access when bwrap works", async () => {
  const dir = createTempDir("agy-rev-ro-");
  const prevPath = process.env.PATH;
  const prevPluginData = process.env.PLUGIN_DATA;
  process.env.PLUGIN_DATA = path.join(dir, "data");

  try {
    const binDir = path.join(dir, "bin");
    fs.mkdirSync(binDir, { recursive: true });
    const fakeBwrap = path.join(binDir, "bwrap");
    fs.writeFileSync(fakeBwrap, "#!/usr/bin/env sh\nexit 0\n", "utf8");
    fs.chmodSync(fakeBwrap, 0o755);

    const fakeCodex = path.join(binDir, "codex");
    fs.writeFileSync(fakeCodex, "#!/usr/bin/env sh\necho 'codex-cli 0.99.0'\nexit 0\n", "utf8");
    fs.chmodSync(fakeCodex, 0o755);

    const repoDir = path.join(dir, "repo");
    fs.mkdirSync(repoDir, { recursive: true });
    runCommandChecked("git", ["init", "-b", "main"], { cwd: repoDir });
    runCommandChecked("git", ["config", "user.name", "Test"], { cwd: repoDir });
    runCommandChecked("git", ["config", "user.email", "t@example.com"], { cwd: repoDir });
    fs.writeFileSync(path.join(repoDir, "a.txt"), "1\n", "utf8");
    runCommandChecked("git", ["add", "a.txt"], { cwd: repoDir });
    runCommandChecked("git", ["commit", "-m", "init"], { cwd: repoDir });
    fs.writeFileSync(path.join(repoDir, "a.txt"), "2\n", "utf8");

    process.env.PATH = `${binDir}:${prevPath}`;
    resetBwrapProbeCache();

    await assert.rejects(
      () => actionReview({ cwd: repoDir, sandbox: "danger-full-access" }),
      /Cannot elevate read-only operation/
    );
    await assert.rejects(
      () => actionAdversarialReview({ cwd: repoDir, sandbox: "danger-full-access" }),
      /Cannot elevate read-only operation/
    );
  } finally {
    resetBwrapProbeCache();
    process.env.PATH = prevPath;
    if (prevPluginData === undefined) {
      delete process.env.PLUGIN_DATA;
    } else {
      process.env.PLUGIN_DATA = prevPluginData;
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
