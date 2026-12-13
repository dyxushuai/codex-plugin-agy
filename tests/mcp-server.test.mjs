import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import readline from "node:readline";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  clearBrokerSessionIfMatching,
  ensureBrokerSession,
  loadBrokerSession,
  saveBrokerSession,
  sendBrokerShutdown,
  withBrokerLock
} from "../lib/broker-lifecycle.mjs";
import { createTempDir } from "../lib/fs.mjs";
import { resolveStateDir } from "../lib/state.mjs";
import { createMcpServer, MCP_TOOLS, shutdownTouchedWorkspaces } from "../scripts/mcp-server.mjs";

const ROOT_DIR = path.resolve(fileURLToPath(new URL("..", import.meta.url)));

test("createMcpServer handles initialize, notifications, ping, tools/list, and tools/call", async () => {
  const touched = [];
  const server = createMcpServer({
    onWorkspaceTouched: (ws) => touched.push(ws),
    actions: {
      review: async (args) => ({ rendered: `reviewed ${args.scope ?? "auto"}`, payload: { ok: true }, exitStatus: 0 }),
      adversarial_review: async () => ({ rendered: "adv", payload: {}, exitStatus: 0 }),
      rescue: async () => {
        throw new Error("rescue failed");
      },
      status: async () => ({ rendered: "status ok", payload: {}, exitStatus: 0 }),
      result: () => ({ rendered: "result ok", payload: {}, exitStatus: 0 }),
      cancel: async () => ({ rendered: "cancelled", payload: {}, exitStatus: 0 }),
      setup: async () => ({ rendered: "setup ok", payload: {}, exitStatus: 0 }),
      transfer: async () => ({ rendered: "transfer ok", payload: {}, exitStatus: 0 })
    }
  });

  const init = await server.handleMessage({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05" } });
  assert.equal(init.result.serverInfo.name, "codex-plugin-agy");

  assert.equal(await server.handleMessage({ jsonrpc: "2.0", method: "notifications/initialized" }), null);
  assert.deepEqual((await server.handleMessage({ jsonrpc: "2.0", id: 2, method: "ping" })).result, {});

  const listed = await server.handleMessage({ jsonrpc: "2.0", id: 3, method: "tools/list" });
  assert.deepEqual(
    listed.result.tools.map((t) => t.name),
    ["review", "adversarial_review", "rescue", "status", "result", "cancel", "setup", "transfer"]
  );
  assert.equal(MCP_TOOLS.length, 8);

  const callOk = await server.handleMessage({
    jsonrpc: "2.0",
    id: 4,
    method: "tools/call",
    params: { name: "review", arguments: { cwd: ROOT_DIR, scope: "working-tree" } }
  });
  assert.equal(callOk.result.isError, false);
  assert.equal(callOk.result.content[0].text, "reviewed working-tree");
  assert.equal(touched.length, 1);

  const callErr = await server.handleMessage({
    jsonrpc: "2.0",
    id: 5,
    method: "tools/call",
    params: { name: "rescue", arguments: { cwd: ROOT_DIR, prompt: "x" } }
  });
  assert.equal(callErr.result.isError, true);
  assert.equal(callErr.result.content[0].text, "rescue failed");

  const unknownMethod = await server.handleMessage({ jsonrpc: "2.0", id: 6, method: "nope" });
  assert.equal(unknownMethod.error.code, -32601);
});

test("mcp-server.mjs stdio subprocess responds to JSON-RPC and exits cleanly on stdin close", async () => {
  const dir = createTempDir("agy-mcp-sub-");
  try {
    const child = spawn(process.execPath, [path.join(ROOT_DIR, "scripts", "mcp-server.mjs")], {
      cwd: ROOT_DIR,
      env: { ...process.env, PLUGIN_DATA: dir },
      stdio: ["pipe", "pipe", "pipe"]
    });

    const responses = [];
    const rl = readline.createInterface({ input: child.stdout });
    rl.on("line", (line) => {
      if (line.trim()) {
        responses.push(JSON.parse(line));
      }
    });

    const send = (obj) => child.stdin.write(`${JSON.stringify(obj)}\n`);
    send({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
    send({ jsonrpc: "2.0", method: "notifications/initialized" });
    send({ jsonrpc: "2.0", id: 2, method: "tools/list" });
    send({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "status", arguments: { cwd: dir } } });
    child.stdin.write("{broken json\n");
    child.stdin.end();

    const exitCode = await new Promise((resolve) => child.on("close", resolve));
    rl.close();

    assert.equal(exitCode, 0);
    assert.equal(responses.length, 4);
    const byId = new Map(responses.filter((r) => r.id != null).map((r) => [r.id, r]));
    assert.ok(byId.has(1));
    assert.equal(byId.get(2).result.tools.length, 8);
    assert.equal(byId.get(3).result.isError, false);
    assert.match(byId.get(3).result.content[0].text, /No jobs recorded yet/);
    assert.ok(responses.some((r) => r.error?.code === -32700));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("mcp-server.mjs handles concurrent requests without blocking ping behind a slow tool call", async () => {
  const dir = createTempDir("agy-mcp-concurrent-");
  const binDir = path.join(dir, "bin");
  fs.mkdirSync(binDir, { recursive: true });
  const fakeCodex = path.join(binDir, "codex");
  fs.writeFileSync(
    fakeCodex,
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
    else if (msg.method === "thread/start") process.stdout.write(JSON.stringify({ id: msg.id, result: { thread: { id: "th-slow" } } }) + "\\n");
    else if (msg.method === "thread/name/set") process.stdout.write(JSON.stringify({ id: msg.id, result: {} }) + "\\n");
    else if (msg.method === "turn/start") {
      setTimeout(() => {
        process.stdout.write(JSON.stringify({ id: msg.id, result: { turn: { id: "turn-slow", status: "inProgress" } } }) + "\\n");
        process.stdout.write(JSON.stringify({ method: "item/completed", params: { threadId: "th-slow", turnId: "turn-slow", item: { type: "agentMessage", phase: "final_answer", text: "Slow done" } } }) + "\\n");
        process.stdout.write(JSON.stringify({ method: "turn/completed", params: { threadId: "th-slow", turnId: "turn-slow", item: {}, turn: { id: "turn-slow", status: "completed" } } }) + "\\n");
      }, 250);
    }
  });
}
`,
    "utf8"
  );
  fs.chmodSync(fakeCodex, 0o755);

  try {
    const child = spawn(process.execPath, [path.join(ROOT_DIR, "scripts", "mcp-server.mjs")], {
      cwd: ROOT_DIR,
      env: { ...process.env, PLUGIN_DATA: dir, PATH: `${binDir}:${process.env.PATH}`, AGY_CODEX_SANDBOX: "danger-full-access" },
      stdio: ["pipe", "pipe", "pipe"]
    });
    const order = [];
    const rl = readline.createInterface({ input: child.stdout });
    rl.on("line", (line) => {
      if (line.trim()) {
        order.push(JSON.parse(line));
      }
    });

    const send = (obj) => child.stdin.write(`${JSON.stringify(obj)}\n`);
    send({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
    send({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "rescue", arguments: { cwd: dir, prompt: "slow" } } });
    send({ jsonrpc: "2.0", id: 3, method: "ping" });
    child.stdin.end();
    const exitCode = await new Promise((resolve) => child.on("close", resolve));
    rl.close();

    assert.equal(exitCode, 0);
    const ids = order.map((m) => m.id);
    assert.ok(ids.indexOf(3) !== -1 && ids.indexOf(2) !== -1 && ids.indexOf(3) < ids.indexOf(2));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("app-server-broker.mjs shuts down cleanly on idle TTL and removes socket/pid files", async () => {
  const dir = createTempDir("agy-broker-");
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
  if (msg.id !== undefined && msg.method === "initialize") {
    process.stdout.write(JSON.stringify({ id: msg.id, result: { ok: true } }) + "\\n");
  }
});
`,
    "utf8"
  );
  fs.chmodSync(fakeCodex, 0o755);

  const socketPath = path.join(dir, "broker.sock");
  const pidFile = path.join(dir, "broker.pid");
  const endpoint = `unix:${socketPath}`;

  try {
    const child = spawn(
      process.execPath,
      [
        path.join(ROOT_DIR, "scripts", "app-server-broker.mjs"),
        "serve",
        "--endpoint",
        endpoint,
        "--cwd",
        dir,
        "--pid-file",
        pidFile,
        "--idle-timeout-ms",
        "120"
      ],
      {
        cwd: dir,
        env: { ...process.env, PATH: `${binDir}:${process.env.PATH}` },
        stdio: ["ignore", "pipe", "pipe"]
      }
    );

    const exitCode = await new Promise((resolve) => child.on("close", resolve));
    assert.equal(exitCode, 0);
    assert.equal(fs.existsSync(socketPath), false);
    assert.equal(fs.existsSync(pidFile), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("app-server-broker.mjs defers shutdown for active clients, clears broker.json on idle, and never kills stale PID", async () => {
  const dir = createTempDir("agy-broker-safe-");
  const prevPluginData = process.env.PLUGIN_DATA;
  process.env.PLUGIN_DATA = path.join(dir, "plugin-data");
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
  if (msg.id !== undefined && msg.method === "initialize") {
    process.stdout.write(JSON.stringify({ id: msg.id, result: { ok: true } }) + "\\n");
  }
});
`,
    "utf8"
  );
  fs.chmodSync(fakeCodex, 0o755);

  const ws = path.join(dir, "ws");
  fs.mkdirSync(ws, { recursive: true });
  const socketPath = path.join(dir, "broker.sock");
  const pidFile = path.join(dir, "broker.pid");
  const endpoint = `unix:${socketPath}`;
  let holder = null;

  try {
    // 1. Stale broker.json with unrelated alive child PID: shutdownTouchedWorkspaces must NOT kill that PID
    holder = spawn(process.execPath, ["-e", "setTimeout(() => {}, 10000)"], { stdio: "ignore" });
    const staleSocket = path.join(dir, "missing.sock");
    saveBrokerSession(ws, { endpoint: `unix:${staleSocket}`, pid: holder.pid, sessionDir: dir });
    await shutdownTouchedWorkspaces(new Set([ws]));
    assert.doesNotThrow(() => process.kill(holder.pid, 0));
    assert.equal(loadBrokerSession(ws), null);
    holder.kill("SIGTERM");
    holder = null;

    // 2. Live broker defers shutdown when another socket is connected and clears broker.json upon idle exit
    const broker = spawn(
      process.execPath,
      [path.join(ROOT_DIR, "scripts", "app-server-broker.mjs"), "serve", "--endpoint", endpoint, "--cwd", ws, "--pid-file", pidFile, "--idle-timeout-ms", "120"],
      { cwd: ws, env: { ...process.env, PATH: `${binDir}:${process.env.PATH}` }, stdio: ["ignore", "pipe", "pipe"] }
    );
    const deadline = Date.now() + 2000;
    while (!fs.existsSync(socketPath) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
    saveBrokerSession(ws, { endpoint, pid: broker.pid, pidFile, sessionDir: dir });

    const client2 = net.createConnection({ path: socketPath });
    await new Promise((resolve) => client2.on("connect", resolve));

    const deferredRes = await sendBrokerShutdown(endpoint);
    assert.deepEqual(deferredRes, { ok: true, shutdown: false, deferred: true, stale: false, reason: "deferred" });
    await shutdownTouchedWorkspaces(new Set([ws]));
    assert.equal(loadBrokerSession(ws)?.endpoint, endpoint);

    client2.end();
    const exitCode = await new Promise((resolve) => broker.on("close", resolve));
    assert.equal(exitCode, 0);
    assert.equal(loadBrokerSession(ws), null);
  } finally {
    if (holder) {
      holder.kill("SIGTERM");
    }
    if (prevPluginData === undefined) {
      delete process.env.PLUGIN_DATA;
    } else {
      process.env.PLUGIN_DATA = prevPluginData;
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("shutdownTouchedWorkspaces preserves live broker on timeout/malformed response, and ensures single cold-start broker", async () => {
  const dir = createTempDir("agy-broker-hardening-");
  const prevPluginData = process.env.PLUGIN_DATA;
  process.env.PLUGIN_DATA = path.join(dir, "plugin-data");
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
  if (msg.id !== undefined && msg.method === "initialize") {
    process.stdout.write(JSON.stringify({ id: msg.id, result: { ok: true } }) + "\\n");
  }
});
`,
    "utf8"
  );
  fs.chmodSync(fakeCodex, 0o755);

  const ws1 = path.join(dir, "ws1");
  const ws2 = path.join(dir, "ws2");
  const ws3 = path.join(dir, "ws3");
  fs.mkdirSync(ws1, { recursive: true });
  fs.mkdirSync(ws2, { recursive: true });
  fs.mkdirSync(ws3, { recursive: true });

  const serverSockets = new Set();
  const silentSocket = path.join(dir, "silent.sock");
  const silentServer = net.createServer((sock) => {
    serverSockets.add(sock);
    sock.on("close", () => serverSockets.delete(sock));
  });
  const badSocket = path.join(dir, "bad.sock");
  const badServer = net.createServer((sock) => {
    serverSockets.add(sock);
    sock.on("close", () => serverSockets.delete(sock));
    sock.on("data", () => sock.write("not-json\n"));
  });

  try {
    await new Promise((resolve) => silentServer.listen(silentSocket, resolve));
    const silentEndpoint = `unix:${silentSocket}`;
    saveBrokerSession(ws1, { endpoint: silentEndpoint, pid: process.pid, sessionDir: dir });
    const timeoutRes = await sendBrokerShutdown(silentEndpoint, 120);
    assert.deepEqual(timeoutRes, { ok: false, shutdown: false, deferred: false, stale: false, reason: "timeout" });
    await shutdownTouchedWorkspaces(new Set([ws1]), { shutdownTimeoutMs: 120 });
    assert.equal(fs.existsSync(silentSocket), true);
    assert.equal(loadBrokerSession(ws1)?.endpoint, silentEndpoint);

    await new Promise((resolve) => badServer.listen(badSocket, resolve));
    const badEndpoint = `unix:${badSocket}`;
    saveBrokerSession(ws1, { endpoint: badEndpoint, pid: process.pid, sessionDir: dir });
    await shutdownTouchedWorkspaces(new Set([ws1]), { shutdownTimeoutMs: 200 });
    assert.equal(fs.existsSync(badSocket), true);
    assert.equal(loadBrokerSession(ws1)?.endpoint, badEndpoint);

    // In-process concurrent cold starts share one broker
    const env = { ...process.env, PATH: `${binDir}:${process.env.PATH}`, PLUGIN_DATA: process.env.PLUGIN_DATA };
    const [sA, sB] = await Promise.all([
      ensureBrokerSession(ws2, { env, idleTimeoutMs: 2000 }),
      ensureBrokerSession(ws2, { env, idleTimeoutMs: 2000 })
    ]);
    assert.ok(sA && sB);
    assert.equal(sA.endpoint, sB.endpoint);
    assert.equal(sA.pid, sB.pid);
    await sendBrokerShutdown(sA.endpoint);

    // Cross-process concurrent cold starts share one broker
    const runEnsure = () =>
      new Promise((resolve, reject) => {
        const child = spawn(
          process.execPath,
          [
            "--input-type=module",
            "-e",
            `import { ensureBrokerSession } from "./lib/broker-lifecycle.mjs"; const s = await ensureBrokerSession(${JSON.stringify(ws3)}, { idleTimeoutMs: 2000 }); console.log(JSON.stringify(s));`
          ],
          { cwd: ROOT_DIR, env, stdio: ["ignore", "pipe", "pipe"] }
        );
        let out = "";
        let err = "";
        child.stdout.on("data", (d) => (out += d.toString()));
        child.stderr.on("data", (d) => (err += d.toString()));
        child.on("close", (code) => {
          if (code === 0) resolve(JSON.parse(out.trim()));
          else reject(new Error(`ensure subprocess exited ${code}: ${err}`));
        });
      });

    const [pA, pB] = await Promise.all([runEnsure(), runEnsure()]);
    assert.equal(pA.endpoint, pB.endpoint);
    assert.equal(pA.pid, pB.pid);

    // Locked conditional clear cannot delete a replacement broker's session
    const oldEndpoint = pA.endpoint;
    const replacementSession = { endpoint: "unix:/tmp/replacement.sock", pid: 99999 };
    let pendingClear = null;
    await withBrokerLock(ws3, async () => {
      pendingClear = clearBrokerSessionIfMatching(ws3, oldEndpoint);
      saveBrokerSession(ws3, replacementSession);
    });
    const clearedOld = await pendingClear;
    assert.equal(clearedOld, false);
    assert.equal(loadBrokerSession(ws3)?.endpoint, replacementSession.endpoint);
    await sendBrokerShutdown(oldEndpoint);
  } finally {
    for (const sock of serverSockets) {
      sock.destroy();
    }
    await new Promise((resolve) => silentServer.close(resolve));
    await new Promise((resolve) => badServer.close(resolve));
    if (prevPluginData === undefined) {
      delete process.env.PLUGIN_DATA;
    } else {
      process.env.PLUGIN_DATA = prevPluginData;
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("contradictory shutdown acks, dead-owner .broker.lock, and multi-workspace cleanup errors are handled safely", async () => {
  const dir = createTempDir("agy-broker-review3-");
  const prevPluginData = process.env.PLUGIN_DATA;
  process.env.PLUGIN_DATA = path.join(dir, "plugin-data");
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
  if (msg.id !== undefined && msg.method === "initialize") {
    process.stdout.write(JSON.stringify({ id: msg.id, result: { ok: true } }) + "\\n");
  }
});
`,
    "utf8"
  );
  fs.chmodSync(fakeCodex, 0o755);

  const serverSockets = new Set();
  const makeReplyServer = (sockPath, payload) => {
    const srv = net.createServer((sock) => {
      serverSockets.add(sock);
      sock.on("close", () => serverSockets.delete(sock));
      sock.on("data", () => sock.write(`${JSON.stringify(payload)}\n`));
    });
    return { srv, endpoint: `unix:${sockPath}`, sockPath };
  };

  const wsAck = path.join(dir, "ws-ack");
  const wsCrash = path.join(dir, "ws-crash");
  const wsBlocked = path.join(dir, "ws-blocked");
  const wsOk = path.join(dir, "ws-ok");
  for (const w of [wsAck, wsCrash, wsBlocked, wsOk]) {
    fs.mkdirSync(w, { recursive: true });
  }

  const invalidAckCases = [
    makeReplyServer(path.join(dir, "both.sock"), { id: 1, result: { shutdown: true, deferred: true } }),
    makeReplyServer(path.join(dir, "id2.sock"), { id: 2, result: { shutdown: true, deferred: false } }),
    makeReplyServer(path.join(dir, "err.sock"), {
      id: 1,
      error: { code: -32000, message: "boom" },
      result: { shutdown: true, deferred: false }
    }),
    makeReplyServer(path.join(dir, "str-deferred.sock"), { id: 1, result: { shutdown: true, deferred: "true" } }),
    makeReplyServer(path.join(dir, "num-deferred.sock"), { id: 1, result: { shutdown: true, deferred: 1 } }),
    makeReplyServer(path.join(dir, "null-deferred.sock"), { id: 1, result: { shutdown: true, deferred: null } }),
    makeReplyServer(path.join(dir, "missing-deferred.sock"), { id: 1, result: { shutdown: true } }),
    makeReplyServer(path.join(dir, "null-err-key.sock"), { id: 1, error: null, result: { shutdown: true, deferred: false } })
  ];

  try {
    // 1. Malformed, contradictory, mismatched-ID, or RPC-error shutdown acks must preserve live broker & broker.json
    for (const entry of invalidAckCases) {
      await new Promise((resolve) => entry.srv.listen(entry.sockPath, resolve));
      saveBrokerSession(wsAck, { endpoint: entry.endpoint, pid: process.pid, sessionDir: dir });
      const res = await sendBrokerShutdown(entry.endpoint, 200);
      assert.equal(res.ok, false);
      assert.equal(res.shutdown, false);
      assert.equal(res.stale, false);
      assert.equal(res.reason, "invalid-response");
      await shutdownTouchedWorkspaces(new Set([wsAck]), { shutdownTimeoutMs: 200 });
      assert.equal(fs.existsSync(entry.sockPath), true);
      assert.equal(loadBrokerSession(wsAck)?.endpoint, entry.endpoint);
    }

    // 2. Fresh .broker.lock left behind by a crashed process is reclaimed immediately (< 15s staleMs)
    const crashStateDir = resolveStateDir(wsCrash);
    fs.mkdirSync(crashStateDir, { recursive: true });
    const crashChild = spawn(
      process.execPath,
      [
        "-e",
        `import fs from "node:fs"; import path from "node:path"; fs.writeFileSync(path.join(${JSON.stringify(crashStateDir)}, ".broker.lock"), JSON.stringify({ pid: process.pid, createdAt: Date.now(), token: "crashed-1" }));`
      ],
      { stdio: "ignore" }
    );
    const crashExit = await new Promise((resolve) => crashChild.on("close", resolve));
    assert.equal(crashExit, 0);

    const env = { ...process.env, PATH: `${binDir}:${process.env.PATH}`, PLUGIN_DATA: process.env.PLUGIN_DATA };
    const recoveredSession = await ensureBrokerSession(wsCrash, {
      env,
      idleTimeoutMs: 2000,
      lockOptions: { timeoutMs: 2000, staleMs: 15000 }
    });
    assert.ok(recoveredSession?.endpoint);
    await sendBrokerShutdown(recoveredSession.endpoint);

    // 3. Contended lock in workspace 1 isolates failure and still shuts down & cleans workspace 2
    const blockedStateDir = resolveStateDir(wsBlocked);
    fs.mkdirSync(blockedStateDir, { recursive: true });
    fs.writeFileSync(
      path.join(blockedStateDir, ".broker.lock"),
      JSON.stringify({ pid: process.pid, createdAt: Date.now(), token: "live-holder" })
    );
    saveBrokerSession(wsBlocked, { endpoint: `unix:${path.join(dir, "missing-blocked.sock")}`, pid: 999999 });

    const okSession = await ensureBrokerSession(wsOk, { env, idleTimeoutMs: 2000 });
    assert.ok(okSession?.endpoint);

    const errors = [];
    await shutdownTouchedWorkspaces(new Set([wsBlocked, wsOk]), {
      lockOptions: { timeoutMs: 80, staleMs: 15000 },
      onError: (ws, err) => errors.push({ ws, message: err?.message ?? String(err) })
    });
    assert.equal(errors.length, 1);
    assert.equal(errors[0].ws, wsBlocked);
    assert.ok(loadBrokerSession(wsBlocked));
    assert.equal(loadBrokerSession(wsOk), null);
  } finally {
    for (const sock of serverSockets) {
      sock.destroy();
    }
    for (const entry of invalidAckCases) {
      if (entry.srv.listening) {
        await new Promise((resolve) => entry.srv.close(resolve));
      }
    }
    if (prevPluginData === undefined) {
      delete process.env.PLUGIN_DATA;
    } else {
      process.env.PLUGIN_DATA = prevPluginData;
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
