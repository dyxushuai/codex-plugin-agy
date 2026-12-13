import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { actionAdversarialReview, actionReview, actionRunWorker, actionStatus, actionTransfer } from "../lib/actions.mjs";
import { ensureBrokerSession, loadBrokerSession } from "../lib/broker-lifecycle.mjs";
import { createTempDir } from "../lib/fs.mjs";
import { resolveReviewTarget } from "../lib/git.mjs";
import { buildStatusSnapshot } from "../lib/job-control.mjs";
import { enqueueBackgroundJob } from "../lib/job-runner.mjs";
import { runCommandChecked } from "../lib/process.mjs";
import { resetBwrapProbeCache } from "../lib/sandbox.mjs";
import { createJobFiles, readJobFile, resolveJobFile } from "../lib/state.mjs";
import { shutdownTouchedWorkspaces } from "../scripts/mcp-server.mjs";

function initReviewRepo(repoDir) {
  runCommandChecked("git", ["init", "-b", "main"], { cwd: repoDir });
  runCommandChecked("git", ["config", "user.name", "Test User"], { cwd: repoDir });
  runCommandChecked("git", ["config", "user.email", "test@example.com"], { cwd: repoDir });
  fs.writeFileSync(path.join(repoDir, "base.txt"), "base\n", "utf8");
  runCommandChecked("git", ["add", "base.txt"], { cwd: repoDir });
  runCommandChecked("git", ["commit", "-m", "init"], { cwd: repoDir });
  runCommandChecked("git", ["checkout", "-b", "feat/work"], { cwd: repoDir });
  fs.writeFileSync(path.join(repoDir, "branch.txt"), "branch\n", "utf8");
  runCommandChecked("git", ["add", "branch.txt"], { cwd: repoDir });
  runCommandChecked("git", ["commit", "-m", "branch work"], { cwd: repoDir });
}

test("background review persists resolved target against later repo changes", async () => {
  const dir = createTempDir("agy-bg-target-");
  const prevPluginData = process.env.PLUGIN_DATA;
  const prevPath = process.env.PATH;
  const prevSandbox = process.env.AGY_CODEX_SANDBOX;
  const prevEndpoint = process.env.AGY_CODEX_APP_SERVER_ENDPOINT;
  process.env.PLUGIN_DATA = path.join(dir, "data");

  const binDir = path.join(dir, "bin");
  fs.mkdirSync(binDir, { recursive: true });
  const recordedTargetsPath = path.join(dir, "review-targets.json");
  const fakeCodex = path.join(binDir, "codex");
  fs.writeFileSync(
    fakeCodex,
    `#!/usr/bin/env node
import fs from "node:fs";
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
    else if (msg.method === "thread/start") process.stdout.write(JSON.stringify({ id: msg.id, result: { thread: { id: "th-rev" } } }) + "\\n");
    else if (msg.method === "review/start") {
      const log = fs.existsSync(${JSON.stringify(recordedTargetsPath)}) ? JSON.parse(fs.readFileSync(${JSON.stringify(recordedTargetsPath)}, "utf8")) : [];
      log.push(msg.params.target);
      fs.writeFileSync(${JSON.stringify(recordedTargetsPath)}, JSON.stringify(log), "utf8");
      process.stdout.write(JSON.stringify({ id: msg.id, result: { turn: { id: "turn-rev", status: "inProgress" }, reviewThreadId: "th-rev" } }) + "\\n");
      process.stdout.write(JSON.stringify({ method: "item/completed", params: { threadId: "th-rev", turnId: "turn-rev", item: { type: "exitedReviewMode", review: "LGTM" } } }) + "\\n");
      process.stdout.write(JSON.stringify({ method: "turn/completed", params: { threadId: "th-rev", turn: { id: "turn-rev", status: "completed" } } }) + "\\n");
    } else if (msg.method === "turn/start") {
      process.stdout.write(JSON.stringify({ id: msg.id, result: { turn: { id: "turn-adv", status: "inProgress" } } }) + "\\n");
      const out = JSON.stringify({ verdict: "approve", summary: "ok", findings: [], next_steps: [] });
      process.stdout.write(JSON.stringify({ method: "item/completed", params: { threadId: "th-rev", turnId: "turn-adv", item: { type: "agentMessage", phase: "final_answer", text: out } } }) + "\\n");
      process.stdout.write(JSON.stringify({ method: "turn/completed", params: { threadId: "th-rev", turn: { id: "turn-adv", status: "completed" } } }) + "\\n");
    }
  });
}
`,
    "utf8"
  );
  fs.chmodSync(fakeCodex, 0o755);

  const repo1 = path.join(dir, "repo-wt");
  const repo2 = path.join(dir, "repo-br");
  fs.mkdirSync(repo1, { recursive: true });
  fs.mkdirSync(repo2, { recursive: true });

  try {
    process.env.PATH = `${binDir}:${prevPath}`;
    process.env.AGY_CODEX_SANDBOX = "danger-full-access";
    delete process.env.AGY_CODEX_APP_SERVER_ENDPOINT;
    resetBwrapProbeCache();

    // Case 1: actionReview({ background: true }) persists resolved target in stored request
    initReviewRepo(repo1);
    fs.writeFileSync(path.join(repo1, "dirty.txt"), "uncommitted\n", "utf8");
    const launchedWt = await actionReview({ cwd: repo1, scope: "auto", background: true });
    assert.equal(readJobFile(resolveJobFile(repo1, launchedWt.payload.jobId)).request.target.mode, "working-tree");
    const launchedWait = await actionStatus({ cwd: repo1, jobId: launchedWt.payload.jobId, wait: true, timeoutMs: 5000, pollIntervalMs: 50 });
    assert.equal(launchedWait.payload.job.status, "completed");

    // Case 2: queued working-tree target stays working-tree even if changes are committed before worker claims job
    const wtTarget = resolveReviewTarget(repo1, { scope: "auto" });
    assert.equal(wtTarget.mode, "working-tree");
    const wtJobId = "rev-wt-persisted-1";
    await enqueueBackgroundJob(
      repo1,
      { id: wtJobId, kind: "review", jobClass: "review", title: "Codex Review", workspaceRoot: repo1, summary: "Review" },
      { cwd: repo1, base: null, scope: "auto", target: wtTarget, reviewName: "Review", jobId: wtJobId },
      { spawnImpl: () => ({ pid: 999991, unref() {} }) }
    );
    runCommandChecked("git", ["add", "dirty.txt"], { cwd: repo1 });
    runCommandChecked("git", ["commit", "-m", "commit before worker"], { cwd: repo1 });
    const wtOutcome = await actionRunWorker({ cwd: repo1, jobId: wtJobId });
    assert.equal(wtOutcome.payload.target.mode, "working-tree");
    assert.deepEqual(JSON.parse(fs.readFileSync(recordedTargetsPath, "utf8")).at(-1), { type: "uncommittedChanges" });

    // Case 3: queued branch target stays branch even if repo becomes dirty before worker claims job
    initReviewRepo(repo2);
    const launchedBr = await actionAdversarialReview({ cwd: repo2, scope: "auto", background: true });
    assert.equal(readJobFile(resolveJobFile(repo2, launchedBr.payload.jobId)).request.target.mode, "branch");
    const brWait = await actionStatus({ cwd: repo2, jobId: launchedBr.payload.jobId, wait: true, timeoutMs: 5000, pollIntervalMs: 50 });
    assert.equal(brWait.payload.job.status, "completed");

    const brTarget = resolveReviewTarget(repo2, { scope: "auto" });
    assert.equal(brTarget.mode, "branch");
    const brJobId = "rev-br-persisted-1";
    await enqueueBackgroundJob(
      repo2,
      { id: brJobId, kind: "adversarial-review", jobClass: "review", title: "Codex Adversarial Review", workspaceRoot: repo2, summary: "Adv" },
      { cwd: repo2, base: null, scope: "auto", target: brTarget, reviewName: "Adversarial Review", jobId: brJobId },
      { spawnImpl: () => ({ pid: 999992, unref() {} }) }
    );
    fs.writeFileSync(path.join(repo2, "late-edit.txt"), "later\n", "utf8");
    const brOutcome = await actionRunWorker({ cwd: repo2, jobId: brJobId });
    assert.equal(brOutcome.payload.target.mode, "branch");
    assert.equal(brOutcome.payload.target.baseRef, "main");

    await shutdownTouchedWorkspaces(new Set([repo1, repo2]));
  } finally {
    resetBwrapProbeCache();
    process.env.PATH = prevPath;
    if (prevSandbox === undefined) delete process.env.AGY_CODEX_SANDBOX;
    else process.env.AGY_CODEX_SANDBOX = prevSandbox;
    if (prevEndpoint === undefined) delete process.env.AGY_CODEX_APP_SERVER_ENDPOINT;
    else process.env.AGY_CODEX_APP_SERVER_ENDPOINT = prevEndpoint;
    if (prevPluginData === undefined) delete process.env.PLUGIN_DATA;
    else process.env.PLUGIN_DATA = prevPluginData;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("status --all returns active and finished jobs across multiple sessions", async () => {
  const dir = createTempDir("agy-status-all-");
  const prevPluginData = process.env.PLUGIN_DATA;
  const prevSession = process.env.AGY_CODEX_SESSION_ID;
  process.env.PLUGIN_DATA = path.join(dir, "data");

  try {
    const ws = path.join(dir, "ws");
    fs.mkdirSync(ws, { recursive: true });
    const t0 = "2026-12-13T00:00:01.000Z";
    const t1 = "2026-12-13T00:00:02.000Z";
    const t2 = "2026-12-13T00:00:03.000Z";

    createJobFiles(ws, "job-a-run", { id: "job-a-run", sessionId: "sess-a", status: "running", updatedAt: t2 });
    createJobFiles(ws, "job-b-run", { id: "job-b-run", sessionId: "sess-b", status: "running", updatedAt: t1 });
    createJobFiles(ws, "job-b-done", { id: "job-b-done", sessionId: "sess-b", status: "completed", updatedAt: t0 });

    process.env.AGY_CODEX_SESSION_ID = "sess-a";
    const scoped = buildStatusSnapshot(ws, { all: false });
    assert.deepEqual(scoped.running.map((j) => j.id), ["job-a-run"]);
    assert.equal(scoped.latestFinished, null);

    const allSnap = buildStatusSnapshot(ws, { all: true });
    assert.deepEqual(allSnap.running.map((j) => j.id), ["job-a-run", "job-b-run"]);
    assert.equal(allSnap.latestFinished?.id, "job-b-done");

    const cliRes = await actionStatus({ cwd: ws, all: true });
    assert.deepEqual(cliRes.payload.running.map((j) => j.id), ["job-a-run", "job-b-run"]);
    assert.equal(cliRes.payload.latestFinished?.id, "job-b-done");
  } finally {
    if (prevSession === undefined) delete process.env.AGY_CODEX_SESSION_ID;
    else process.env.AGY_CODEX_SESSION_ID = prevSession;
    if (prevPluginData === undefined) delete process.env.PLUGIN_DATA;
    else process.env.PLUGIN_DATA = prevPluginData;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("ensureBrokerSession terminates newly spawned broker and child codex on readiness timeout", async () => {
  const dir = createTempDir("agy-broker-timeout-kill-");
  const prevPluginData = process.env.PLUGIN_DATA;
  process.env.PLUGIN_DATA = path.join(dir, "data");

  const binDir = path.join(dir, "bin");
  fs.mkdirSync(binDir, { recursive: true });
  const pidMarker = path.join(dir, "pids.json");
  const hangCodex = path.join(binDir, "codex");
  fs.writeFileSync(
    hangCodex,
    `#!/usr/bin/env node
import fs from "node:fs";
fs.writeFileSync(${JSON.stringify(pidMarker)}, JSON.stringify({ codexPid: process.pid, brokerPid: process.ppid }));
setTimeout(() => {}, 30000);
`,
    "utf8"
  );
  fs.chmodSync(hangCodex, 0o755);

  const ws = path.join(dir, "ws");
  fs.mkdirSync(ws, { recursive: true });

  try {
    const env = { ...process.env, PATH: `${binDir}:${process.env.PATH}`, PLUGIN_DATA: process.env.PLUGIN_DATA };
    const session = await ensureBrokerSession(ws, { env, timeoutMs: 700, shutdownWaitMs: 600 });
    assert.equal(session, null);
    assert.equal(loadBrokerSession(ws), null);
    assert.equal(fs.existsSync(pidMarker), true);

    const { codexPid, brokerPid } = JSON.parse(fs.readFileSync(pidMarker, "utf8"));
    await new Promise((r) => setTimeout(r, 80));
    assert.throws(() => process.kill(brokerPid, 0), { code: "ESRCH" });
    assert.throws(() => process.kill(codexPid, 0), { code: "ESRCH" });
  } finally {
    if (prevPluginData === undefined) delete process.env.PLUGIN_DATA;
    else process.env.PLUGIN_DATA = prevPluginData;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("actionTransfer rejects empty, malformed, and unsupported JSONL transcripts without starting Codex", async () => {
  const dir = createTempDir("agy-transfer-empty-");
  const prevPluginData = process.env.PLUGIN_DATA;
  const prevPath = process.env.PATH;
  process.env.PLUGIN_DATA = path.join(dir, "data");

  const binDir = path.join(dir, "bin");
  fs.mkdirSync(binDir, { recursive: true });
  const invokedMarker = path.join(dir, "codex-invoked");
  const guardCodex = path.join(binDir, "codex");
  fs.writeFileSync(
    guardCodex,
    `#!/usr/bin/env node
import fs from "node:fs";
fs.writeFileSync(${JSON.stringify(invokedMarker)}, "called");
process.exit(1);
`,
    "utf8"
  );
  fs.chmodSync(guardCodex, 0o755);

  const ws = path.join(dir, "ws");
  fs.mkdirSync(ws, { recursive: true });

  try {
    process.env.PATH = `${binDir}:${prevPath}`;
    for (const [filename, content] of [
      ["empty.jsonl", ""],
      ["malformed.jsonl", "{bad json\n"],
      ["unsupported.jsonl", `${JSON.stringify({ type: "SYSTEM_PING", content: "ignored" })}\n`]
    ]) {
      const file = path.join(dir, filename);
      fs.writeFileSync(file, content, "utf8");
      await assert.rejects(() => actionTransfer({ cwd: ws, source: file }), /No usable conversation turns found/);
    }
    assert.equal(fs.existsSync(invokedMarker), false);
  } finally {
    process.env.PATH = prevPath;
    if (prevPluginData === undefined) delete process.env.PLUGIN_DATA;
    else process.env.PLUGIN_DATA = prevPluginData;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
