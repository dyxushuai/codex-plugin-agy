import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { actionTask, actionTransfer } from "../lib/actions.mjs";
import { getCodexAuthStatus } from "../lib/codex-auth.mjs";
import { captureTurn } from "../lib/codex-turn.mjs";
import { runAppServerReview, runAppServerTurn } from "../lib/codex.mjs";
import { saveBrokerSession } from "../lib/broker-lifecycle.mjs";
import { createTempDir } from "../lib/fs.mjs";
import { resolveResultJob } from "../lib/job-control.mjs";
import { executeReviewRun } from "../lib/job-runner.mjs";
import { runCommandChecked } from "../lib/process.mjs";
import { renderStatusReport, renderStoredJobResult } from "../lib/render.mjs";
import { resetBwrapProbeCache } from "../lib/sandbox.mjs";
import { createJobFiles, finalizeJobRecord, listJobs, resolveJobFile, readJobFile } from "../lib/state.mjs";
import { evaluateStopReviewGate } from "../scripts/hooks/stop-review-gate.mjs";
import { createMcpServer, shutdownTouchedWorkspaces } from "../scripts/mcp-server.mjs";

const ROOT_DIR = path.resolve(fileURLToPath(new URL("..", import.meta.url)));

test("MCP validation rejects write:'false', cancellation aborts turn, and stop gate rejects empty/malformed transcripts", async () => {
  const dir = createTempDir("agy-mcp-val-");
  const prevPluginData = process.env.PLUGIN_DATA;
  process.env.PLUGIN_DATA = path.join(dir, "data");

  try {
    let dispatched = false;
    let abortedReason = null;
    const srv = createMcpServer({
      actions: {
        rescue: async ({ signal }) => {
          dispatched = true;
          await new Promise((resolve) => {
            signal?.addEventListener("abort", () => {
              abortedReason = signal.reason?.message ?? "aborted";
              resolve();
            }, { once: true });
          });
          return { rendered: "aborted", payload: {}, exitStatus: 1 };
        }
      }
    });

    const badWrite = await srv.handleMessage({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "rescue", arguments: { cwd: dir, prompt: "read", write: "false" } }
    });
    assert.equal(badWrite.result.isError, true);
    assert.match(badWrite.result.content[0].text, /expected boolean/);
    assert.equal(dispatched, false);

    const badBg = await srv.handleMessage({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "rescue", arguments: { cwd: dir, prompt: "x", background: "true" } }
    });
    assert.equal(badBg.result.isError, true);

    await assert.rejects(() => actionTask({ cwd: dir, prompt: "x", write: "false" }), /expected boolean/);

    // notifications/cancelled aborts in-flight tool call
    const inflightPromise = srv.handleMessage({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "rescue", arguments: { cwd: dir, prompt: "wait" } }
    });
    await new Promise((r) => setTimeout(r, 20));
    await srv.handleMessage({
      jsonrpc: "2.0",
      method: "notifications/cancelled",
      params: { requestId: 3, reason: "User stopped" }
    });
    const cancelledRes = await inflightPromise;
    assert.equal(abortedReason, "User stopped");
    assert.equal(cancelledRes.result.isError, true);

    // Stop gate must NOT bypass on empty or malformed transcripts
    const emptyT = path.join(dir, "empty.jsonl");
    const badT = path.join(dir, "bad.jsonl");
    fs.writeFileSync(emptyT, "", "utf8");
    fs.writeFileSync(
      badT,
      [
        JSON.stringify({ type: "USER_INPUT", content: "<USER_REQUEST>hi</USER_REQUEST>" }),
        "{truncated json line"
      ].join("\n"),
      "utf8"
    );
    for (const transcriptPath of [emptyT, badT]) {
      let ranGate = false;
      const out = evaluateStopReviewGate(
        { cwd: dir, terminationReason: "NO_TOOL_CALL", transcriptPath },
        {
          getConfigImpl: () => ({ stopReviewGate: true, sandboxMode: "danger-full-access" }),
          getAvailabilityImpl: () => ({ available: true }),
          resolveSandboxImpl: () => ({ sandbox: "danger-full-access", source: "config", warning: null }),
          spawnSyncImpl: () => {
            ranGate = true;
            return { status: 0, stdout: JSON.stringify({ rawOutput: "BLOCK: incomplete evidence" }), stderr: "", error: null };
          }
        }
      );
      assert.equal(ranGate, true, `Expected gate to run for ${path.basename(transcriptPath)}`);
      assert.equal(out.decision, "continue");
    }
  } finally {
    if (prevPluginData === undefined) delete process.env.PLUGIN_DATA;
    else process.env.PLUGIN_DATA = prevPluginData;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("broker interrupts orphaned turns and blocks stale response from reclaiming new stream ownership", { timeout: 15000 }, async () => {
  const dir = createTempDir("agy-broker-orphan-");
  const binDir = path.join(dir, "bin");
  fs.mkdirSync(binDir, { recursive: true });
  const rpcLog = path.join(dir, "codex-rpc.jsonl");
  const fakeCodex = path.join(binDir, "codex");
  fs.writeFileSync(
    fakeCodex,
    `#!/usr/bin/env node
import fs from "node:fs";
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  fs.appendFileSync(${JSON.stringify(rpcLog)}, JSON.stringify(msg) + "\\n");
  if (msg.id === undefined) return;
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({ id: msg.id, result: {} }) + "\\n");
  } else if (msg.method === "turn/start") {
    if (msg.params?.threadId === "th-pending") {
      // Delay response until after client disconnects, then emit turn/completed
      setTimeout(() => {
        process.stdout.write(JSON.stringify({ id: msg.id, result: { turn: { id: "turn-pend", status: "inProgress" } } }) + "\\n");
      }, 150);
    } else if (msg.params?.threadId === "th-active") {
      process.stdout.write(JSON.stringify({ id: msg.id, result: { turn: { id: "turn-act", status: "inProgress" } } }) + "\\n");
    } else {
      process.stdout.write(JSON.stringify({ id: msg.id, result: { turn: { id: "turn-ok", status: "inProgress" } } }) + "\\n");
      process.stdout.write(JSON.stringify({ method: "item/completed", params: { threadId: msg.params?.threadId, turnId: "turn-ok", item: { type: "agentMessage", phase: "final_answer", text: "ok" } } }) + "\\n");
      process.stdout.write(JSON.stringify({ method: "turn/completed", params: { threadId: msg.params?.threadId, turn: { id: "turn-ok", status: "completed" } } }) + "\\n");
    }
  } else if (msg.method === "turn/interrupt") {
    process.stdout.write(JSON.stringify({ id: msg.id, result: {} }) + "\\n");
    process.stdout.write(JSON.stringify({ method: "turn/completed", params: { threadId: msg.params.threadId, turn: { id: msg.params.turnId, status: "interrupted" } } }) + "\\n");
  }
});
`,
    "utf8"
  );
  fs.chmodSync(fakeCodex, 0o755);

  const sockPath = path.join(dir, "broker.sock");
  const pidFile = path.join(dir, "broker.pid");
  const broker = spawn(
    process.execPath,
    [path.join(ROOT_DIR, "scripts", "app-server-broker.mjs"), "serve", "--endpoint", `unix:${sockPath}`, "--cwd", dir, "--pid-file", pidFile, "--orphan-drain-ms", "1500", "--idle-timeout-ms", "5000"],
    { cwd: dir, env: { ...process.env, PATH: `${binDir}:${process.env.PATH}` }, stdio: ["ignore", "pipe", "pipe"] }
  );

  try {
    const deadline = Date.now() + 2000;
    while (!fs.existsSync(sockPath) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 20));
    }

    const rpc = (sock, id, method, params) =>
      new Promise((resolve) => {
        let buf = "";
        const onData = (chunk) => {
          buf += chunk;
          for (let idx = buf.indexOf("\n"); idx !== -1; idx = buf.indexOf("\n")) {
            const line = buf.slice(0, idx).trim();
            buf = buf.slice(idx + 1);
            if (!line) continue;
            const parsed = JSON.parse(line);
            if (parsed.id === id) {
              sock.off("data", onData);
              resolve(parsed);
              return;
            }
          }
        };
        sock.on("data", onData);
        sock.write(`${JSON.stringify({ id, method, params })}\n`);
      });

    // 1. Client disconnects while active stream is inProgress -> broker interrupts upstream turn before accepting next turn
    const c1 = net.createConnection({ path: sockPath });
    c1.setEncoding("utf8");
    await new Promise((r) => c1.on("connect", r));
    const started = await rpc(c1, 1, "turn/start", { threadId: "th-active" });
    assert.equal(started.result.turn.id, "turn-act");
    c1.destroy();
    await new Promise((r) => setTimeout(r, 120));

    // 2. Client disconnects BEFORE turn/start resolves -> broker rejects busy while pending, then interrupts orphan
    const c2 = net.createConnection({ path: sockPath });
    c2.setEncoding("utf8");
    await new Promise((r) => c2.on("connect", r));
    c2.write(`${JSON.stringify({ id: 2, method: "turn/start", params: { threadId: "th-pending" } })}\n`);
    await new Promise((r) => setTimeout(r, 30));
    c2.destroy();

    const c3 = net.createConnection({ path: sockPath });
    c3.setEncoding("utf8");
    await new Promise((r) => c3.on("connect", r));
    const busyWhilePending = await rpc(c3, 3, "turn/start", { threadId: "th-c3" });
    assert.equal(busyWhilePending.error.code, -32001);

    // Wait for pending response + orphan interrupt drain to settle, then c3 succeeds cleanly
    await new Promise((r) => setTimeout(r, 220));
    const okRes = await rpc(c3, 4, "turn/start", { threadId: "th-c3" });
    assert.equal(okRes.result.turn.id, "turn-ok");

    c3.end();
    broker.kill("SIGTERM");
    await new Promise((r) => broker.on("close", r));

    const logged = fs.readFileSync(rpcLog, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    const interrupts = logged.filter((m) => m.method === "turn/interrupt").map((m) => m.params.turnId);
    assert.ok(interrupts.includes("turn-act"));
    assert.ok(interrupts.includes("turn-pend"));
  } finally {
    if (broker.exitCode === null) {
      broker.kill("SIGKILL");
      await new Promise((r) => broker.on("close", r));
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("reconciles abandoned jobs with dead owner, resolves explicit active result IDs, and suppresses resume for ephemeral reviews", async () => {
  const dir = createTempDir("agy-reconcile-");
  const prevPluginData = process.env.PLUGIN_DATA;
  process.env.PLUGIN_DATA = path.join(dir, "data");

  try {
    const ws = path.join(dir, "ws");
    fs.mkdirSync(ws, { recursive: true });

    const deadChild = spawn(process.execPath, ["-e", "process.exit(0)"], { stdio: "ignore" });
    await new Promise((r) => deadChild.on("close", r));

    createJobFiles(ws, "abandoned-fg", {
      id: "abandoned-fg",
      kind: "task",
      jobClass: "task",
      executionMode: "foreground",
      transport: "broker",
      status: "running",
      owner: { pid: deadChild.pid, startTime: "999999999", kind: "foreground" }
    });
    createJobFiles(ws, "live-bg", {
      id: "live-bg",
      kind: "review",
      jobClass: "review",
      executionMode: "background",
      status: "running",
      resumable: false,
      threadId: "th-ephemeral-1",
      owner: { pid: process.pid, startTime: null, kind: "foreground" }
    });

    // resolveResultJob on explicit active ID throws "still running" rather than "No job found"
    assert.throws(() => resolveResultJob(ws, "live-bg"), /Job live-bg is still running/);

    // Reconcile dead owner under state lock & listJobs
    const jobs = listJobs(ws);
    const healedFg = jobs.find((j) => j.id === "abandoned-fg");
    assert.equal(healedFg.status, "failed");
    assert.match(healedFg.errorMessage, /exited unexpectedly/);
    assert.match(healedFg.errorMessage, /interrupted on disconnect/);
    assert.equal(readJobFile(resolveJobFile(ws, "abandoned-fg")).status, "failed");
    assert.equal(jobs.find((j) => j.id === "live-bg").status, "running");

    // Ephemeral review job suppresses codex resume in status and result renderers
    finalizeJobRecord(ws, "live-bg", ({ indexRecord, fileRecord, merged }) => ({
      fileRecord: { ...merged, status: "completed", rendered: "LGTM\n" },
      indexRecord: { ...(indexRecord ?? fileRecord), status: "completed" }
    }));
    const revJob = listJobs(ws).find((j) => j.id === "live-bg");
    const statusText = renderStatusReport({ sessionRuntime: { label: "direct startup" }, config: { stopReviewGate: false }, running: [], latestFinished: revJob, recent: [], needsReview: false });
    assert.equal(statusText.includes("codex resume th-ephemeral-1"), false);
    const resultText = renderStoredJobResult(revJob, readJobFile(resolveJobFile(ws, "live-bg")));
    assert.match(resultText, /Codex session ID: th-ephemeral-1/);
    assert.equal(resultText.includes("codex resume th-ephemeral-1"), false);
  } finally {
    if (prevPluginData === undefined) delete process.env.PLUGIN_DATA;
    else process.env.PLUGIN_DATA = prevPluginData;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("codex errors, commentary vs final answer, stalled server timeouts, busy-broker auth, and failed transfer", async () => {
  const dir = createTempDir("agy-errors-");
  const prevPluginData = process.env.PLUGIN_DATA;
  const prevPath = process.env.PATH;
  const prevTurnTimeout = process.env.AGY_CODEX_TURN_TIMEOUT_MS;
  const prevSandbox = process.env.AGY_CODEX_SANDBOX;
  const prevEndpoint = process.env.AGY_CODEX_APP_SERVER_ENDPOINT;
  process.env.PLUGIN_DATA = path.join(dir, "data");
  delete process.env.AGY_CODEX_APP_SERVER_ENDPOINT;

  try {
    // 1. captureTurn must NOT promote commentary or started messages over failure
    const commentaryClient = { notificationHandler: null, setNotificationHandler(fn) { this.notificationHandler = fn; } };
    const commState = await captureTurn(commentaryClient, "th-c", async () => {
      setTimeout(() => {
        commentaryClient.notificationHandler({ method: "item/completed", params: { threadId: "th-c", turnId: "t-c", item: { type: "agentMessage", phase: "commentary", text: "Thinking aloud..." } } });
        commentaryClient.notificationHandler({ method: "item/started", params: { threadId: "th-c", turnId: "t-c", item: { type: "agentMessage", phase: "final_answer", text: "Partial draft" } } });
        commentaryClient.notificationHandler({ method: "turn/completed", params: { threadId: "th-c", turn: { id: "t-c", status: "failed", error: { message: "quota exceeded" } } } });
      }, 15);
      return { turn: { id: "t-c", status: "inProgress" } };
    });
    assert.equal(commState.lastAgentMessage, "");
    assert.equal(commState.error.message, "quota exceeded");

    // 2. getCodexAuthStatus falls back to direct when shared broker replies BUSY (-32001)
    const binDir = path.join(dir, "bin");
    fs.mkdirSync(binDir, { recursive: true });
    const modeFile = path.join(dir, "codex-mode.txt");
    fs.writeFileSync(modeFile, "normal", "utf8");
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
    const mode = fs.readFileSync(${JSON.stringify(modeFile)}, "utf8").trim();
    const msg = JSON.parse(line);
    if (msg.id === undefined) return;
    if (msg.method === "initialize") process.stdout.write(JSON.stringify({ id: msg.id, result: {} }) + "\\n");
    else if (msg.method === "account/read") process.stdout.write(JSON.stringify({ id: msg.id, result: { account: { type: "chatgpt", email: "ok@example.com" }, requiresOpenaiAuth: true } }) + "\\n");
    else if (msg.method === "config/read") process.stdout.write(JSON.stringify({ id: msg.id, result: { config: {} } }) + "\\n");
    else if (msg.method === "thread/start") process.stdout.write(JSON.stringify({ id: msg.id, result: { thread: { id: "th-x" } } }) + "\\n");
    else if (msg.method === "thread/name/set") process.stdout.write(JSON.stringify({ id: msg.id, result: {} }) + "\\n");
    else if (msg.method === "review/start") {
      if (mode === "stall") return;
      process.stdout.write(JSON.stringify({ id: msg.id, result: { turn: { id: "turn-rev-err", status: "inProgress" }, reviewThreadId: "th-x" } }) + "\\n");
      process.stdout.write(JSON.stringify({ method: "turn/completed", params: { threadId: "th-x", turn: { id: "turn-rev-err", status: "failed", error: { message: "quota exceeded on review" } } } }) + "\\n");
    } else if (msg.method === "turn/start") {
      if (mode === "stall") return;
      process.stdout.write(JSON.stringify({ id: msg.id, result: { turn: { id: "turn-xfer-err", status: "inProgress" } } }) + "\\n");
      process.stdout.write(JSON.stringify({ method: "turn/completed", params: { threadId: "th-x", turn: { id: "turn-xfer-err", status: "failed", error: { message: "seed prompt rejected" } } } }) + "\\n");
    }
  });
}
`,
      "utf8"
    );
    fs.chmodSync(fakeCodex, 0o755);

    const repo = path.join(dir, "repo");
    fs.mkdirSync(repo, { recursive: true });
    runCommandChecked("git", ["init", "-b", "main"], { cwd: repo });
    runCommandChecked("git", ["config", "user.name", "Test"], { cwd: repo });
    runCommandChecked("git", ["config", "user.email", "t@example.com"], { cwd: repo });
    fs.writeFileSync(path.join(repo, "f.txt"), "1\n", "utf8");
    runCommandChecked("git", ["add", "f.txt"], { cwd: repo });
    runCommandChecked("git", ["commit", "-m", "init"], { cwd: repo });
    fs.writeFileSync(path.join(repo, "f.txt"), "2\n", "utf8");

    const busySockets = new Set();
    const busySockPath = path.join(dir, "busy.sock");
    const busySrv = net.createServer((sock) => {
      busySockets.add(sock);
      sock.on("close", () => busySockets.delete(sock));
      sock.setEncoding("utf8");
      sock.on("data", (chunk) => {
        for (const l of chunk.split("\n").filter(Boolean)) {
          const msg = JSON.parse(l);
          if (msg.id === undefined) continue;
          if (msg.method === "initialize") sock.write(`${JSON.stringify({ id: msg.id, result: {} })}\n`);
          else sock.write(`${JSON.stringify({ id: msg.id, error: { code: -32001, message: "Shared Codex broker is busy." } })}\n`);
        }
      });
    });
    await new Promise((r) => busySrv.listen(busySockPath, r));
    saveBrokerSession(repo, { endpoint: `unix:${busySockPath}`, pid: process.pid, sessionDir: dir });

    process.env.PATH = `${binDir}:${prevPath}`;
    process.env.AGY_CODEX_SANDBOX = "danger-full-access";
    resetBwrapProbeCache();

    const auth = await getCodexAuthStatus(repo);
    assert.equal(auth.loggedIn, true);
    assert.match(auth.detail, /ok@example\.com/);

    for (const s of busySockets) s.destroy();
    await new Promise((r) => busySrv.close(r));
    fs.unlinkSync(path.join(path.dirname(resolveJobFile(repo, "x")), "..", "broker.json"));

    // 3. Native review turn error is preserved in payload and rendered output
    const revOut = await executeReviewRun({ cwd: repo, scope: "working-tree", reviewName: "Review" });
    assert.equal(revOut.exitStatus, 1);
    assert.equal(revOut.payload.codex.error, "quota exceeded on review");
    assert.match(revOut.rendered, /quota exceeded on review/);

    // 4. actionTransfer reports failure instead of "Transferred the Antigravity session" when seed turn fails
    const xferFile = path.join(dir, "xfer.jsonl");
    fs.writeFileSync(xferFile, `${JSON.stringify({ type: "USER_INPUT", content: "<USER_REQUEST>Transfer me</USER_REQUEST>" })}\n`, "utf8");
    const xferOut = await actionTransfer({ cwd: repo, source: xferFile });
    assert.equal(xferOut.exitStatus, 1);
    assert.match(xferOut.payload.error, /seed prompt rejected/);
    assert.match(xferOut.rendered, /Failed to transfer the Antigravity session/);
    assert.equal(xferOut.rendered.includes("Transferred the Antigravity session into a Codex thread"), false);

    // 5. Production callers enforce AGY_CODEX_TURN_TIMEOUT_MS on connected stalled server
    fs.writeFileSync(modeFile, "stall", "utf8");
    process.env.AGY_CODEX_TURN_TIMEOUT_MS = "150";
    await assert.rejects(() => runAppServerTurn(repo, { prompt: "stall", sandbox: "danger-full-access" }), /timed out/i);
    await assert.rejects(() => runAppServerReview(repo, { target: { type: "uncommittedChanges" }, sandbox: "danger-full-access" }), /timed out/i);
    await shutdownTouchedWorkspaces(new Set([repo]));
  } finally {
    resetBwrapProbeCache();
    process.env.PATH = prevPath;
    if (prevTurnTimeout === undefined) delete process.env.AGY_CODEX_TURN_TIMEOUT_MS;
    else process.env.AGY_CODEX_TURN_TIMEOUT_MS = prevTurnTimeout;
    if (prevSandbox === undefined) delete process.env.AGY_CODEX_SANDBOX;
    else process.env.AGY_CODEX_SANDBOX = prevSandbox;
    if (prevEndpoint === undefined) delete process.env.AGY_CODEX_APP_SERVER_ENDPOINT;
    else process.env.AGY_CODEX_APP_SERVER_ENDPOINT = prevEndpoint;
    if (prevPluginData === undefined) delete process.env.PLUGIN_DATA;
    else process.env.PLUGIN_DATA = prevPluginData;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
