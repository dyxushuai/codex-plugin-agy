import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { actionStatus, actionTask, actionTransfer } from "../lib/actions.mjs";
import { CodexAppServerClient } from "../lib/app-server.mjs";
import { ensureBrokerSession, loadBrokerSession, sendBrokerShutdown } from "../lib/broker-lifecycle.mjs";
import { TASK_THREAD_PREFIX, TRANSFER_THREAD_PREFIX, buildTransferThreadName } from "../lib/codex.mjs";
import { createTempDir } from "../lib/fs.mjs";
import { resolveSandboxPolicy } from "../lib/sandbox.mjs";
import { createJobFiles, setConfig } from "../lib/state.mjs";
import { extractAgyConversationForTransfer } from "../lib/transcript.mjs";
import { evaluateStopReviewGate } from "../scripts/hooks/stop-review-gate.mjs";

const ROOT_DIR = path.resolve(fileURLToPath(new URL("..", import.meta.url)));

test("stop-gate never fails open on unreadable transcript and --read-only stays read-only", () => {
  const dir = createTempDir("agy-stop-ro-");
  const prevPluginData = process.env.PLUGIN_DATA;
  process.env.PLUGIN_DATA = path.join(dir, "data");

  try {
    const ws = path.join(dir, "ws");
    const transcriptDir = path.join(dir, "not-a-file");
    fs.mkdirSync(ws, { recursive: true });
    fs.mkdirSync(transcriptDir, { recursive: true });

    let ranGate = false;
    const out = evaluateStopReviewGate(
      { cwd: ws, terminationReason: "NO_TOOL_CALL", transcriptPath: transcriptDir },
      {
        getConfigImpl: () => ({ stopReviewGate: true, sandboxMode: "danger-full-access" }),
        getAvailabilityImpl: () => ({ available: true }),
        resolveSandboxImpl: () => ({ sandbox: "danger-full-access", source: "config", warning: null }),
        spawnSyncImpl: () => {
          ranGate = true;
          return { status: 0, stdout: JSON.stringify({ rawOutput: "BLOCK: unreadable transcript" }), stderr: "", error: null };
        }
      }
    );
    assert.equal(ranGate, true);
    assert.equal(out.decision, "continue");

    // CLI subprocess with EISDIR transcriptPath and enabled stop gate must NOT emit {} when codex is unavailable
    const binDir = path.join(dir, "bin");
    fs.mkdirSync(binDir, { recursive: true });
    setConfig(ws, "stopReviewGate", true);
    const hookRes = spawnSync(
      process.execPath,
      [path.join(ROOT_DIR, "scripts", "hooks", "stop-review-gate.mjs")],
      {
        cwd: ROOT_DIR,
        env: { ...process.env, PATH: `${binDir}:/usr/bin:/bin`, PLUGIN_DATA: process.env.PLUGIN_DATA },
        input: JSON.stringify({ cwd: ws, terminationReason: "NO_TOOL_CALL", transcriptPath: transcriptDir }),
        encoding: "utf8"
      }
    );
    assert.equal(hookRes.status, 0);
    assert.equal(JSON.parse(hookRes.stdout).decision, "continue");

    // --read-only refuses on restricted host instead of silently elevating to danger-full-access
    assert.throws(
      () =>
        resolveSandboxPolicy({
          requested: "read-only",
          write: false,
          bwrapProbe: { supported: false, reason: "Operation not permitted" },
          codexConfigMode: "danger-full-access"
        }),
      /Linux bwrap sandboxing is unavailable/
    );
    const rescueSkill = fs.readFileSync(path.join(ROOT_DIR, "skills", "rescue", "SKILL.md"), "utf8");
    assert.match(rescueSkill, /sandbox:\s*"read-only"/);

    // CLI task --read-only + --write throws conflict, and --read-only passes sandbox="read-only"
    const fakeBwrap = path.join(binDir, "bwrap");
    fs.writeFileSync(fakeBwrap, "#!/usr/bin/env sh\nexit 1\n", "utf8");
    fs.chmodSync(fakeBwrap, 0o755);
    const fakeCodex = path.join(binDir, "codex");
    fs.writeFileSync(fakeCodex, "#!/usr/bin/env sh\necho 'codex-cli 0.99.0'\nexit 0\n", "utf8");
    fs.chmodSync(fakeCodex, 0o755);

    const cliRoRes = spawnSync(
      process.execPath,
      [path.join(ROOT_DIR, "scripts", "codex-companion.mjs"), "task", "--cwd", ws, "--read-only", "inspect"],
      {
        cwd: ROOT_DIR,
        env: { ...process.env, PATH: `${binDir}:/usr/bin:/bin`, PLUGIN_DATA: process.env.PLUGIN_DATA, CODEX_HOME: dir },
        encoding: "utf8"
      }
    );
    assert.notEqual(cliRoRes.status, 0);
    assert.match(cliRoRes.stderr, /bwrap sandboxing is unavailable/);
  } finally {
    if (prevPluginData === undefined) delete process.env.PLUGIN_DATA;
    else process.env.PLUGIN_DATA = prevPluginData;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("failed CodexAppServerClient initialization closes spawned child and broker socket", async () => {
  const dir = createTempDir("agy-init-cleanup-");
  const prevRpcTimeout = process.env.AGY_CODEX_RPC_TIMEOUT_MS;
  const serverSockets = new Set();
  const sockPath = path.join(dir, "hang-init.sock");
  const srv = net.createServer((sock) => {
    serverSockets.add(sock);
    sock.resume();
    sock.on("close", () => serverSockets.delete(sock));
  });

  try {
    // 1. Spawned child that hangs during initialize is terminated and stdin closed on timeout
    const childPidMarker = path.join(dir, "hang-child.pid");
    const hangScript = `import fs from "node:fs"; fs.writeFileSync(${JSON.stringify(childPidMarker)}, String(process.pid)); setTimeout(() => {}, 30000);`;
    let spawnedProc = null;
    await assert.rejects(
      () =>
        CodexAppServerClient.connect(dir, {
          disableBroker: true,
          env: { ...process.env, AGY_CODEX_RPC_TIMEOUT_MS: "50" },
          spawnImpl: () => {
            spawnedProc = spawn(process.execPath, ["-e", hangScript], { cwd: dir, stdio: ["pipe", "pipe", "pipe"] });
            return spawnedProc;
          }
        }),
      /timed out/i
    );
    assert.ok(spawnedProc);
    assert.equal(spawnedProc.stdin.writableEnded || spawnedProc.stdin.destroyed, true);
    await new Promise((r) => setTimeout(r, 50));
    assert.throws(() => process.kill(spawnedProc.pid, 0), { code: "ESRCH" });

    // 2. Broker socket that hangs during initialize is destroyed on timeout
    await new Promise((r) => srv.listen(sockPath, r));
    await assert.rejects(
      () =>
        CodexAppServerClient.connect(dir, {
          brokerEndpoint: `unix:${sockPath}`,
          env: { ...process.env, AGY_CODEX_RPC_TIMEOUT_MS: "50" }
        }),
      /timed out/i
    );
    const serverCloseDeadline = Date.now() + 1000;
    while (serverSockets.size > 0 && Date.now() < serverCloseDeadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal(serverSockets.size, 0);
  } finally {
    for (const s of serverSockets) s.destroy();
    await new Promise((r) => (srv.listening ? srv.close(r) : r()));
    if (prevRpcTimeout === undefined) delete process.env.AGY_CODEX_RPC_TIMEOUT_MS;
    else process.env.AGY_CODEX_RPC_TIMEOUT_MS = prevRpcTimeout;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("stalled streaming startup does not wedge broker and shutdown removes broker logs and session dir", async () => {
  const dir = createTempDir("agy-broker-start-clean-");
  const prevPluginData = process.env.PLUGIN_DATA;
  process.env.PLUGIN_DATA = path.join(dir, "data");

  const binDir = path.join(dir, "bin");
  fs.mkdirSync(binDir, { recursive: true });
  const fakeCodex = path.join(binDir, "codex");
  fs.writeFileSync(
    fakeCodex,
    `#!/usr/bin/env node
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.id === undefined) return;
  if (msg.method === "initialize") process.stdout.write(JSON.stringify({ id: msg.id, result: {} }) + "\\n");
  // Intentionally stall turn/start forever
});
`,
    "utf8"
  );
  fs.chmodSync(fakeCodex, 0o755);

  const ws = path.join(dir, "ws");
  fs.mkdirSync(ws, { recursive: true });

  try {
    // 1. Stalled turn/start + client disconnect -> orphan watchdog retires broker cleanly instead of wedging
    const sock1 = path.join(dir, "stall.sock");
    const pid1 = path.join(dir, "stall.pid");
    const log1 = path.join(dir, "stall.log");
    const broker1 = spawn(
      process.execPath,
      [
        path.join(ROOT_DIR, "scripts", "app-server-broker.mjs"),
        "serve",
        "--endpoint",
        `unix:${sock1}`,
        "--cwd",
        ws,
        "--pid-file",
        pid1,
        "--log-file",
        log1,
        "--orphan-drain-ms",
        "120",
        "--stream-start-timeout-ms",
        "2000"
      ],
      { cwd: ws, env: { ...process.env, PATH: `${binDir}:${process.env.PATH}` }, stdio: ["ignore", "pipe", "pipe"] }
    );
    const deadline = Date.now() + 2000;
    while (!fs.existsSync(sock1) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
    const c1 = net.createConnection({ path: sock1 });
    await new Promise((r) => c1.on("connect", r));
    c1.write(`${JSON.stringify({ id: 1, method: "turn/start", params: { threadId: "th-hang" } })}\n`);
    await new Promise((r) => setTimeout(r, 30));
    c1.destroy();

    const exit1 = await new Promise((r) => broker1.on("close", r));
    assert.notEqual(exit1, 0);
    assert.equal(fs.existsSync(sock1), false);
    assert.equal(fs.existsSync(pid1), false);

    // 2. Normal broker session shutdown removes broker.log and agy-cxc-* sessionDir
    const env = { ...process.env, PATH: `${binDir}:${process.env.PATH}`, PLUGIN_DATA: process.env.PLUGIN_DATA };
    const session = await ensureBrokerSession(ws, { env, idleTimeoutMs: 5000 });
    assert.ok(session?.sessionDir);
    assert.equal(fs.existsSync(session.sessionDir), true);
    assert.equal(fs.existsSync(session.logFile), true);

    const shutRes = await sendBrokerShutdown(session.endpoint);
    assert.equal(shutRes.shutdown, true);
    const cleanupDeadline = Date.now() + 2000;
    while (fs.existsSync(session.sessionDir) && Date.now() < cleanupDeadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(loadBrokerSession(ws), null);
    assert.equal(fs.existsSync(session.logFile), false);
    assert.equal(fs.existsSync(session.sessionDir), false);
  } finally {
    if (prevPluginData === undefined) delete process.env.PLUGIN_DATA;
    else process.env.PLUGIN_DATA = prevPluginData;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("transfer preserves latest user request under small budget, uses distinct thread prefix, and status --wait cancels promptly", async () => {
  const dir = createTempDir("agy-xfer-wait-");
  const prevPluginData = process.env.PLUGIN_DATA;
  const prevPath = process.env.PATH;
  const prevSandbox = process.env.AGY_CODEX_SANDBOX;
  const prevEndpoint = process.env.AGY_CODEX_APP_SERVER_ENDPOINT;
  process.env.PLUGIN_DATA = path.join(dir, "data");
  delete process.env.AGY_CODEX_APP_SERVER_ENDPOINT;

  try {
    // 1. Transfer truncation preserves latest user request instead of replacing it with older turns
    const transcriptPath = path.join(dir, "turns.jsonl");
    const entries = [
      { type: "USER_INPUT", content: "<USER_REQUEST>Initial goal prompt</USER_REQUEST>" },
      { type: "PLANNER_RESPONSE", content: "Old reply " + "a".repeat(90) },
      { type: "USER_INPUT", content: "<USER_REQUEST>Old follow-up " + "b".repeat(80) + "</USER_REQUEST>" },
      { type: "USER_INPUT", content: "<USER_REQUEST>LATEST_USER_REQUEST " + "z".repeat(300) + "</USER_REQUEST>" }
    ];
    fs.writeFileSync(transcriptPath, entries.map((e) => JSON.stringify(e)).join("\n") + "\n", "utf8");
    const extracted = extractAgyConversationForTransfer(transcriptPath, { maxChars: 340 });
    assert.ok(extracted.text.length <= 340);
    assert.match(extracted.text, /Initial goal prompt/);
    assert.match(extracted.text, /LATEST_USER_REQUEST/);
    assert.equal(extracted.text.includes("Old reply"), false);

    // 2. Distinct transfer thread prefix keeps it out of rescue findLatestTaskThread
    assert.equal(buildTransferThreadName("hello").startsWith(TASK_THREAD_PREFIX), false);
    assert.equal(buildTransferThreadName("hello").startsWith(TRANSFER_THREAD_PREFIX), true);

    const binDir = path.join(dir, "bin");
    fs.mkdirSync(binDir, { recursive: true });
    const setNameFile = path.join(dir, "thread-name.txt");
    const fakeCodex = path.join(binDir, "codex");
    fs.writeFileSync(
      fakeCodex,
      `#!/usr/bin/env node
import fs from "node:fs";
import readline from "node:readline";
const args = process.argv.slice(2);
if (args[0] === "--version") { console.log("codex-cli 0.99.0"); process.exit(0); }
if (args[0] === "app-server" && args[1] === "--help") { console.log("ok"); process.exit(0); }
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.id === undefined) return;
  if (msg.method === "initialize") process.stdout.write(JSON.stringify({ id: msg.id, result: {} }) + "\\n");
  else if (msg.method === "thread/start") process.stdout.write(JSON.stringify({ id: msg.id, result: { thread: { id: "th-xfer-1" } } }) + "\\n");
  else if (msg.method === "thread/name/set") {
    fs.writeFileSync(${JSON.stringify(setNameFile)}, msg.params.name, "utf8");
    process.stdout.write(JSON.stringify({ id: msg.id, result: {} }) + "\\n");
  } else if (msg.method === "turn/start") {
    process.stdout.write(JSON.stringify({ id: msg.id, result: { turn: { id: "t-x", status: "inProgress" } } }) + "\\n");
    process.stdout.write(JSON.stringify({ method: "item/completed", params: { threadId: "th-xfer-1", turnId: "t-x", item: { type: "agentMessage", phase: "final_answer", text: "Transferred." } } }) + "\\n");
    process.stdout.write(JSON.stringify({ method: "turn/completed", params: { threadId: "th-xfer-1", turn: { id: "t-x", status: "completed" } } }) + "\\n");
  }
});
`,
      "utf8"
    );
    fs.chmodSync(fakeCodex, 0o755);

    const ws = path.join(dir, "ws");
    fs.mkdirSync(ws, { recursive: true });
    process.env.PATH = `${binDir}:${prevPath}`;
    process.env.AGY_CODEX_SANDBOX = "danger-full-access";
    await actionTransfer({ cwd: ws, source: transcriptPath });
    assert.match(fs.readFileSync(setNameFile, "utf8"), /^Codex Transfer:/);
    const activeSession = loadBrokerSession(ws);
    if (activeSession?.endpoint) await sendBrokerShutdown(activeSession.endpoint);

    // 3. actionStatus --wait cancels immediately when AbortSignal aborts
    createJobFiles(ws, "wait-cancel-1", { id: "wait-cancel-1", status: "running", updatedAt: new Date().toISOString() });
    const ac = new AbortController();
    setTimeout(() => ac.abort(new Error("Status wait aborted")), 40);
    const startMs = Date.now();
    await assert.rejects(
      () => actionStatus({ cwd: ws, jobId: "wait-cancel-1", wait: true, timeoutMs: 30000, pollIntervalMs: 5000, signal: ac.signal }),
      /Status wait aborted/
    );
    assert.ok(Date.now() - startMs < 1000);
  } finally {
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
