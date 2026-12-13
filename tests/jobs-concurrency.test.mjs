import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { actionCancel } from "../lib/actions.mjs";
import { createTempDir } from "../lib/fs.mjs";
import { enqueueBackgroundJob, findLatestResumableTaskJob } from "../lib/job-runner.mjs";
import { verifyWorkerProcess } from "../lib/process.mjs";
import { loadState, MAX_JOBS, resolveJobFile, upsertJob, writeJobFile } from "../lib/state.mjs";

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

    // verifyWorkerProcess cmdline check
    const cmdFile = path.join(dir, "cmdline");
    fs.writeFileSync(cmdFile, ["node", "/repo/scripts/codex-companion.mjs", "task-worker", "--job-id", "bg-job-2"].join("\0"));
    assert.equal(verifyWorkerProcess(4242, "bg-job-2", { platform: "linux", procCmdlinePath: cmdFile }).verified, true);
    assert.equal(verifyWorkerProcess(4242, "other-job", { platform: "linux", procCmdlinePath: cmdFile }).reason, "pid-reused");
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
