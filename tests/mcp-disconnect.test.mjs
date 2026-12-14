import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import readline from "node:readline";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import { createTempDir } from "../lib/fs.mjs";
import { resolveStateDir } from "../lib/state.mjs";

const server = fileURLToPath(new URL("../scripts/mcp-server.mjs", import.meta.url));

async function startWrite(t, { stallInit = false, signal = null, background = false } = {}) {
  const dir = createTempDir("agy-mcp-abort-");
  const socketPath = path.join(dir, "broker.sock");
  const interrupts = [];
  let resolveInitLine = null;
  const initLineSeen = new Promise((resolve) => {
    resolveInitLine = resolve;
  });
  const broker = net.createServer((socket) => {
    socket.setTimeout(8000, () => socket.destroy());
    const rl = readline.createInterface({ input: socket });
    const send = (msg) => socket.write(JSON.stringify(msg) + "\n");
    rl.on("line", (line) => {
      const { id, method, params } = JSON.parse(line);
      if (method === "initialize") {
        resolveInitLine?.();
      }
      if (id == null || stallInit) return;
      if (method === "turn/interrupt") {
        interrupts.push(params);
        return;
      }
      if (method === "turn/start") {
        const turn = { id: "pending", status: "inProgress" };
        send({ id, result: { turn } });
        send({ method: "turn/started", params: { threadId: "thread", turn } });
      } else {
        send({ id, result: method === "thread/start" ? { thread: { id: "thread" } } : {} });
      }
    });
  });
  broker.listen(socketPath);
  await once(broker, "listening");
  fs.writeFileSync(path.join(dir, "codex"), "#!/bin/sh\necho codex-cli 0.99.0\n", { mode: 0o755 });
  const args = [];
  if (signal) {
    // Deliver the signal after readline has observed EOF and started the drain.
    const preload = path.join(dir, "signal.mjs");
    fs.writeFileSync(preload, `process.stdin.once("end", () => setTimeout(() => process.emit("${signal}"), 30));`);
    args.push("--import", preload);
  }
  const connected = once(broker, "connection", { signal: AbortSignal.timeout(10000) });
  const child = spawn(process.execPath, [...args, server], {
    cwd: dir,
    env: {
      ...process.env, PLUGIN_DATA: dir, PATH: dir + path.delimiter + process.env.PATH,
      AGY_CODEX_SANDBOX: "danger-full-access", AGY_CODEX_APP_SERVER_ENDPOINT: "unix:" + socketPath,
      AGY_CODEX_TURN_TIMEOUT_MS: "6000"
    }
  });
  const closed = once(child, "close");
  t.after(async () => {
    child.stdin.end();
    await closed;
    broker.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  child.stdin.write(JSON.stringify({
    id: 1, method: "tools/call",
    params: { name: "rescue", arguments: { cwd: dir, prompt: "stall", write: true, background, sessionId: "chat" } }
  }) + "\n");
  const [socket] = await connected;
  if (stallInit) {
    await Promise.race([initLineSeen, delay(5000).then(() => { throw new Error("Timed out waiting for initialize"); })]);
  }
  const state = path.join(resolveStateDir(dir, { PLUGIN_DATA: dir }), "state.json");
  const job = () => JSON.parse(fs.readFileSync(state, "utf8")).jobs[0];
  if (!stallInit) {
    for (let i = 0; i < 500 && !job()?.turnId && child.exitCode === null; i++) await delay(10);
    assert.equal(job().turnId, "pending");
  }
  return { child, job, interrupts, closed, socket };
}

for (const disconnect of ["stdin", "stdout"]) {
  test(`MCP ${disconnect} disconnect interrupts a foreground write turn`, { timeout: 15000 }, async (t) => {
    const { child, job, interrupts, closed } = await startWrite(t);
    if (disconnect === "stdin") child.stdin.end();
    else {
      child.stdout.destroy();
      child.stdin.write('{"id":2,"method":"ping"}\n');
    }
    assert.deepEqual(await closed, [0, null]);
    assert.equal(job().status, "failed");
    assert.match(job().errorMessage, /shutting down/);
    assert.deepEqual(interrupts, [{ threadId: "thread", turnId: "pending" }]);
  });
}

for (const signal of [null, "SIGINT", "SIGTERM"]) {
  test(`MCP aborts a stuck initialization promptly on EOF${signal ? " followed by " + signal : ""}`, { timeout: 15000 }, async (t) => {
    const { child, job, closed } = await startWrite(t, { stallInit: true, signal });
    const start = Date.now();
    child.stdin.end();
    assert.deepEqual(await closed, [0, null]);
    const elapsed = Date.now() - start;
    assert.ok(elapsed < 1500, `stuck init took ${elapsed}ms`);
    assert.equal(job().status, "failed");
  });
}

test("a detached write worker finishes its turn after MCP disconnects", { timeout: 15000 }, async (t) => {
  const { child, job, interrupts, closed, socket } = await startWrite(t, { background: true });
  child.stdin.end();
  assert.deepEqual(await closed, [0, null]);
  assert.equal(job().status, "running");
  assert.equal(job().sessionId, "chat");
  const turn = { id: "pending", status: "completed" };
  socket.write(JSON.stringify({ method: "item/completed", params: { threadId: "thread", turnId: "pending", item: { type: "agentMessage", phase: "final_answer", text: "Detached write done." } } }) + "\n");
  socket.write(JSON.stringify({ method: "turn/completed", params: { threadId: "thread", turn } }) + "\n");
  for (let i = 0; i < 500 && job().status === "running"; i++) await delay(10);
  assert.equal(job().status, "completed");
  assert.deepEqual(interrupts, []);
});
