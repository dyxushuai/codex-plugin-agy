import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { EventEmitter, once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import { BROKER_BUSY_RPC_CODE, CodexAppServerClient } from "../lib/app-server.mjs";

async function directClient(exitOn) {
  const proc = Object.assign(new EventEmitter(), {
    exitCode: null, stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough()
  });
  const events = [];
  const record = (event) => {
    events.push(event);
    if (event === exitOn) proc.emit("exit", 0);
  };
  proc.stdin.on("data", (line) => {
    const { id } = JSON.parse(line);
    if (id != null) proc.stdout.write(JSON.stringify({ id, result: {} }) + "\n");
  });
  proc.stdin.on("end", () => record("EOF"));
  proc.kill = record;
  const client = await CodexAppServerClient.connect(process.cwd(), { disableBroker: true, spawnImpl: () => proc });
  return { client, events };
}

test("normal close honors a clean exit before sending any signal", async () => {
  const { client, events } = await directClient("EOF");
  await client.close();
  assert.deepEqual(events, ["EOF"]);
});

test("normal close escalates an ignored SIGTERM and bounds even a missing exit event", { timeout: 3000 }, async () => {
  const { client, events } = await directClient(null);
  await client.close({ graceMs: 10 });
  await client.close({ graceMs: 10 });
  assert.deepEqual(events, process.platform === "win32" ? ["EOF"] : ["EOF", "SIGTERM", "SIGKILL"]);
});

const fakeCodex = `#!/usr/bin/env node
const fs = require("node:fs");
const rl = require("node:readline").createInterface({ input: process.stdin });
const send = (msg) => process.stdout.write(JSON.stringify(msg) + "\\n");
rl.on("line", (line) => {
  const { id, method, params } = JSON.parse(line);
  if (id == null) return;
  if (method === "turn/interrupt") {
    fs.writeFileSync("interrupt", params.turnId);
    send({ method: "turn/completed", params: { threadId: params.threadId, turn: { id: "t", status: "interrupted" } } });
  }
  if (method !== "turn/start" && method !== "review/start") {
    send({ id, result: { ok: true } });
    return;
  }
  const reviewThreadId = method === "review/start" ? "review" : undefined;
  const threadId = params.completion;
  send({ method: "turn/completed", params: { threadId, turn: { id: "t", status: "completed" } } });
  const reply = () => send({ id, result: { reviewThreadId, turn: { id: "t", status: "inProgress" } } });
  if (params.defer) {
    const timer = setInterval(() => {
      if (!fs.existsSync("release")) return;
      clearInterval(timer);
      reply();
    }, 10);
    rl.on("close", () => clearInterval(timer));
  } else reply();
});
`;

async function startBroker(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-early-"));
  fs.writeFileSync(path.join(dir, "codex"), fakeCodex, { mode: 0o755 });
  const socket = path.join(dir, "broker.sock");
  const brokerEndpoint = "unix:" + socket;
  const script = fileURLToPath(new URL("../scripts/app-server-broker.mjs", import.meta.url));
  const broker = spawn(process.execPath, [script, "serve", "--endpoint", brokerEndpoint, "--idle-timeout-ms", "1000"], {
    cwd: dir,
    env: { ...process.env, PATH: dir + path.delimiter + process.env.PATH, PLUGIN_DATA: path.join(dir, "data") },
    stdio: ["ignore", "ignore", "inherit"]
  });
  const exited = once(broker, "close");
  const clients = [];
  t.after(async () => {
    for (const client of clients) await client.close({ force: true });
    const [code] = await exited;
    fs.rmSync(dir, { recursive: true, force: true });
    assert.equal(code, 0);
  });
  const deadline = Date.now() + 5000;
  while (!fs.existsSync(socket) && Date.now() < deadline && broker.exitCode === null) await delay(10);
  for (let i = 0; i < 2; i++) {
    clients.push(await CodexAppServerClient.connect(dir, { brokerEndpoint }));
  }
  return { dir, first: clients[0], second: clients[1] };
}

test("early completion releases the broker for another client only for a matching stream", async (t) => {
  const { first, second } = await startBroker(t);
  const notifications = [];
  first.setNotificationHandler((message) => notifications.push(message.method));
  for (const [method, completion] of [["turn/start", "main"], ["turn/start", undefined], ["review/start", "review"]]) {
    const result = await first.request(method, { threadId: "main", completion });
    assert.equal(result.turn.id, "t");
    assert.deepEqual(await second.request("thread/list", {}), { ok: true });
  }
  assert.deepEqual(notifications, Array(3).fill("turn/completed"));
  await first.request("turn/start", { threadId: "main", completion: "unrelated" });
  await assert.rejects(second.request("thread/list", {}), { rpcCode: BROKER_BUSY_RPC_CODE });
  await first.request("turn/interrupt", { threadId: "main", turnId: "t" });
  assert.deepEqual(await second.request("thread/list", {}), { ok: true });
  await second.close();
  await first.request("broker/shutdown", {});
});

test("disconnect after early review completion does not interrupt an already finished turn", async (t) => {
  const { dir, first, second } = await startBroker(t);
  const completed = new Promise((resolve) => first.setNotificationHandler(resolve));
  const pending = first.request("review/start", { threadId: "main", completion: "review", defer: true });
  const disconnected = assert.rejects(pending, /connection closed/);
  assert.equal((await completed).method, "turn/completed");
  await first.close();
  await disconnected;
  await assert.rejects(second.request("thread/list", {}), { rpcCode: BROKER_BUSY_RPC_CODE });
  fs.writeFileSync(path.join(dir, "release"), "");
  const deadline = Date.now() + 3000;
  for (;;) {
    try {
      assert.deepEqual(await second.request("thread/list", {}), { ok: true });
      break;
    } catch (error) {
      if (error.rpcCode !== BROKER_BUSY_RPC_CODE || Date.now() > deadline) throw error;
      await delay(10);
    }
  }
  assert.equal(fs.existsSync(path.join(dir, "interrupt")), false);
  await second.request("broker/shutdown", {});
});
