import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { actionTaskResumeCandidate } from "../lib/actions.mjs";
import { ensureBrokerSession, resolveCodexHomeScope, sendBrokerShutdown, teardownBrokerSession } from "../lib/broker-lifecycle.mjs";
import { executeTaskRun, resolveEffectiveSandbox } from "../lib/job-runner.mjs";
import { resetBwrapProbeCache } from "../lib/sandbox.mjs";
import { createJobFiles } from "../lib/state.mjs";
import { createJobRecord } from "../lib/tracked-jobs.mjs";
import { shutdownTouchedWorkspaces } from "../scripts/mcp-server.mjs";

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

test("ensureBrokerSession omits CODEX_HOME on spawn when unset and default ~/.codex does not exist", async (t) => {
  const dir = makeTempDir("agy-r5-first-");
  const pdata = path.join(dir, "pdata");
  const freshHome = path.join(dir, "fresh-home");
  fs.mkdirSync(freshHome, { recursive: true });
  const scriptPath = path.join(dir, "broker.mjs");
  fs.writeFileSync(
    scriptPath,
    `import fs from "node:fs"; import net from "node:net"; import path from "node:path";
const args = process.argv.slice(2);
const ep = args[args.indexOf("--endpoint") + 1].replace(/^unix:/, "");
fs.writeFileSync(path.join(${JSON.stringify(dir)}, "seen.txt"), Object.hasOwn(process.env, "CODEX_HOME") ? process.env.CODEX_HOME : "<unset>");
const srv = net.createServer((s) => s.on("data", (c) => {
  for (const l of String(c).split("\\n").filter(Boolean)) {
    const m = JSON.parse(l);
    if (m.method === "broker/shutdown") { s.write(JSON.stringify({ id: m.id, result: { shutdown: true, deferred: false } }) + "\\n"); srv.close(() => process.exit(0)); }
  }
}));
srv.listen(ep);
`,
    "utf8"
  );
  let session = null;
  t.after(async () => {
    if (session?.endpoint) {
      await sendBrokerShutdown(session.endpoint, 500).catch(() => {});
      teardownBrokerSession(session);
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const env = { ...process.env, HOME: freshHome, USERPROFILE: freshHome, PLUGIN_DATA: pdata };
  delete env.CODEX_HOME;
  session = await ensureBrokerSession(dir, { env, scriptPath, timeoutMs: 2000 });
  assert.ok(session?.endpoint);
  assert.equal(fs.readFileSync(path.join(dir, "seen.txt"), "utf8"), "<unset>");
});

test("resolveCodexHomeScope never collapses unresolved .. segments into another valid profile", (t) => {
  const dir = makeTempDir("agy-r5-dotdot-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const validCurrent = path.join(dir, "profiles", "current");
  fs.mkdirSync(validCurrent, { recursive: true });
  const bogus = `${dir}${path.sep}profiles${path.sep}missing${path.sep}..${path.sep}current`;
  assert.notEqual(resolveCodexHomeScope({ CODEX_HOME: bogus }, dir).codexHome, fs.realpathSync.native(validCurrent));
});

test("resume selection scopes tracked jobs by brokerCodexHome while keeping legacy fallback", async (t) => {
  const dir = makeTempDir("agy-r5-resume-");
  const binDir = path.join(dir, "bin");
  const pdata = path.join(dir, "pdata");
  const profA = path.join(dir, "prof-a");
  const profB = path.join(dir, "prof-b");
  const profC = path.join(dir, "prof-c");
  for (const d of [binDir, profA, profB, profC]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(binDir, "bwrap"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  fs.writeFileSync(
    path.join(binDir, "codex"),
    `#!/usr/bin/env node
import readline from "node:readline";
const a = process.argv.slice(2);
if (a[0] === "--version") { console.log("codex-cli 0.99.0"); process.exit(0); }
if (a[0] === "app-server" && a[1] === "--help") { console.log("ok"); process.exit(0); }
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const m = JSON.parse(line);
  if (m.id == null) return;
  if (m.method === "initialize") process.stdout.write(JSON.stringify({ id: m.id, result: {} }) + "\\n");
  else if (m.method === "thread/resume") process.stdout.write(JSON.stringify({ id: m.id, result: { thread: { id: m.params.threadId }, sandbox: { type: "readOnly" } } }) + "\\n");
  else if (m.method === "turn/start") {
    process.stdout.write(JSON.stringify({ id: m.id, result: { turn: { id: "tu-r", status: "inProgress" } } }) + "\\n");
    process.stdout.write(JSON.stringify({ method: "item/completed", params: { threadId: m.params.threadId, turnId: "tu-r", item: { type: "agentMessage", phase: "final_answer", text: "resumed:" + m.params.threadId } } }) + "\\n");
    process.stdout.write(JSON.stringify({ method: "turn/completed", params: { threadId: m.params.threadId, turnId: "tu-r", item: {}, turn: { id: "tu-r", status: "completed" } } }) + "\\n");
  }
});
`,
    { mode: 0o755 }
  );
  t.after(() => {
    resetBwrapProbeCache();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  await withEnv({ PLUGIN_DATA: pdata, PATH: `${binDir}:${process.env.PATH}`, CODEX_HOME: profA, AGY_CODEX_SANDBOX: "read-only" }, async () => {
    resetBwrapProbeCache();
    const realDir = fs.realpathSync.native(dir);
    const realA = fs.realpathSync.native(profA);
    const realB = fs.realpathSync.native(profB);
    createJobFiles(realDir, "job-leg", { id: "job-leg", kind: "task", jobClass: "task", status: "completed", threadId: "th-leg", createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z" });
    createJobFiles(realDir, "job-a", createJobRecord({ id: "job-a", kind: "task", jobClass: "task", status: "completed", workspaceRoot: realDir, brokerCodexHome: realA, threadId: "th-a", updatedAt: "2026-01-02T00:00:00Z" }));
    createJobFiles(realDir, "job-b", createJobRecord({ id: "job-b", kind: "task", jobClass: "task", status: "running", workspaceRoot: realDir, brokerCodexHome: realB, threadId: "th-b", updatedAt: "2026-01-03T00:00:00Z" }));

    assert.equal(actionTaskResumeCandidate({ cwd: realDir }).payload.candidate?.id, "job-a");
    const out = await executeTaskRun({ cwd: realDir, prompt: "continue", write: false, resumeLast: true, brokerCodexHome: realA });
    assert.equal(out.payload.rawOutput, "resumed:th-a");
    await shutdownTouchedWorkspaces(new Set([realDir]), { env: { ...process.env, CODEX_HOME: realA } });

    process.env.CODEX_HOME = profC;
    assert.equal(actionTaskResumeCandidate({ cwd: realDir }).payload.candidate?.id, "job-leg");
  });
});

test("resolveEffectiveSandbox reads config.toml fallback against workspace relative CODEX_HOME", async (t) => {
  const dir = makeTempDir("agy-r5-sandbox-");
  const ws = path.join(dir, "ws");
  const relHome = path.join(ws, "rel-home");
  const binDir = path.join(dir, "bin");
  const pdata = path.join(dir, "pdata");
  fs.mkdirSync(relHome, { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });
  fs.writeFileSync(path.join(binDir, "bwrap"), "#!/bin/sh\necho 'Operation not permitted' >&2\nexit 1\n", { mode: 0o755 });
  fs.writeFileSync(path.join(relHome, "config.toml"), 'sandbox_mode = "danger-full-access"\n', "utf8");
  t.after(() => {
    resetBwrapProbeCache();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  await withEnv({ PLUGIN_DATA: pdata, PATH: `${binDir}:${process.env.PATH}`, CODEX_HOME: "./rel-home", AGY_CODEX_SANDBOX: undefined }, async () => {
    resetBwrapProbeCache();
    const policy = resolveEffectiveSandbox(ws, { write: false });
    assert.equal(policy.sandbox, "danger-full-access");
    assert.equal(policy.source, "codex-config-fallback");

    fs.writeFileSync(path.join(relHome, "config.toml"), 'sandbox_mode = "read-only"\n', "utf8");
    assert.throws(() => resolveEffectiveSandbox(ws, { write: false }), /bwrap sandboxing is unavailable/);
  });
});
