import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import readline from "node:readline";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { createTempDir } from "../lib/fs.mjs";
import { createMcpServer, MCP_TOOLS } from "../scripts/mcp-server.mjs";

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
    assert.equal(responses[0].id, 1);
    assert.equal(responses[1].result.tools.length, 8);
    assert.equal(responses[2].result.isError, false);
    assert.match(responses[2].result.content[0].text, /No jobs recorded yet/);
    assert.equal(responses[3].error.code, -32700);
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
