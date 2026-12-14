import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { actionSetup, actionTaskResumeCandidate } from "../lib/actions.mjs";
import { CodexAppServerClient } from "../lib/app-server.mjs";
import { ensureBrokerSession, resolveCodexHomeScope, sendBrokerShutdown, teardownBrokerSession } from "../lib/broker-lifecycle.mjs";
import { runAppServerTurn } from "../lib/codex.mjs";
import { importExternalAgentSession, requestExternalAgentSessionImport } from "../lib/codex-import.mjs";
import { enqueueBackgroundJob, executeReviewRun, executeTaskRun, resolveEffectiveSandbox, waitForSingleJobSnapshot } from "../lib/job-runner.mjs";
import { renderReviewResult, renderStoredJobResult, renderTaskResult } from "../lib/render.mjs";
import { resetBwrapProbeCache } from "../lib/sandbox.mjs";
import { createJobFiles, listJobs, MAX_JOBS, resolveStateRoot, saveState } from "../lib/state.mjs";
import { createJobRecord } from "../lib/tracked-jobs.mjs";
import { evaluatePreToolSession } from "../scripts/hooks/pre-tool-session.mjs";
import { evaluateStopReviewGate } from "../scripts/hooks/stop-review-gate.mjs";
import { createMcpServer, shutdownTouchedWorkspaces } from "../scripts/mcp-server.mjs";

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

test("abort signal cancels stalled direct and broker initialization promptly and kills child", async (t) => {
  const dir = makeTempDir("agy-r5-initabort-");
  const binDir = path.join(dir, "bin");
  const pdata = path.join(dir, "pdata");
  const home = path.join(dir, "codex-home");
  const pidFile = path.join(dir, "child.pid");
  for (const d of [binDir, home]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(binDir, "bwrap"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  fs.writeFileSync(
    path.join(binDir, "codex"),
    `#!/usr/bin/env node
const fs = require("node:fs");
const a = process.argv.slice(2);
if (a[0] === "--version") { console.log("codex-cli 0.99.0"); process.exit(0); }
if (a[0] === "app-server" && a[1] === "--help") { console.log("ok"); process.exit(0); }
fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
process.stdin.resume();
setTimeout(() => process.exit(0), 10000);
`,
    { mode: 0o755 }
  );
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  await withEnv({ PLUGIN_DATA: pdata, PATH: `${binDir}:${process.env.PATH}`, CODEX_HOME: home }, async () => {
    const ctrl1 = new AbortController();
    const waitPid = (async () => {
      for (let i = 0; i < 100 && !fs.existsSync(pidFile); i += 1) await new Promise((r) => setTimeout(r, 20));
      ctrl1.abort(new Error("aborted direct init"));
    })();
    const t1 = Date.now();
    await assert.rejects(() => CodexAppServerClient.connect(dir, { disableBroker: true, signal: ctrl1.signal }), /aborted direct init/);
    await waitPid;
    assert.ok(Date.now() - t1 < 2500);
    const directPid = Number(fs.readFileSync(pidFile, "utf8"));
    for (let i = 0; i < 40; i += 1) {
      try { process.kill(directPid, 0); await new Promise((r) => setTimeout(r, 25)); } catch { break; }
    }
    assert.throws(() => process.kill(directPid, 0), { code: "ESRCH" });

    const ctrl2 = new AbortController();
    setTimeout(() => ctrl2.abort(new Error("aborted broker init")), 120);
    const t2 = Date.now();
    await assert.rejects(() => runAppServerTurn(dir, { prompt: "hi", sandbox: "read-only", signal: ctrl2.signal }), /aborted broker init/);
    assert.ok(Date.now() - t2 < 1500);
    await shutdownTouchedWorkspaces(new Set([fs.realpathSync.native(dir)]), { env: { ...process.env, CODEX_HOME: home } });
  });
});

test("renderers preserve partial task errors and background sandboxWarning", () => {
  const partial = renderTaskResult({ rawOutput: "partial answer", failureMessage: "turn interrupted", sandboxWarning: "bwrap disabled" });
  assert.match(partial, /Note: bwrap disabled[\s\S]*partial answer[\s\S]*Error: turn interrupted/);
  const bg = renderStoredJobResult({ id: "task-1", title: "Task", status: "completed" }, { result: { rawOutput: "bg ok", sandboxWarning: "Host blocks bwrap" } });
  assert.match(bg, /^Note: Host blocks bwrap[\s\S]*bg ok/);
});

test("implicit MCP transfer fails closed without sessionId, source, or transcriptPath", async (t) => {
  const dir = makeTempDir("agy-r5-xferguard-");
  const pdata = path.join(dir, "pdata");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  assert.equal(evaluatePreToolSession({ conversationId: "", toolCall: { name: "mcp_codex_companion_transfer", args: {} } }).decision, "deny");
  assert.equal(evaluatePreToolSession({ conversationId: "", toolCall: { name: "mcp_codex_companion_transfer", args: { source: "a.jsonl" } } }).decision, "allow");
  assert.equal(evaluatePreToolSession({ conversationId: "", transcriptPath: "t.jsonl", toolCall: { name: "mcp_codex_companion_transfer", args: {} } }).decision, "allow");

  await withEnv({ PLUGIN_DATA: pdata, AGY_CODEX_SESSION_ID: undefined, CODEX_COMPANION_SESSION_ID: undefined }, async () => {
    const srv = createMcpServer({ actions: { transfer: async () => ({ rendered: "ok", payload: {}, exitStatus: 0 }) } });
    const denied = await srv.handleMessage({ id: 1, method: "tools/call", params: { name: "transfer", arguments: { cwd: dir } } });
    assert.equal(denied.result.isError, true);
    assert.match(denied.result.content[0].text, /Missing conversation sessionId/);
    const explicit = await srv.handleMessage({ id: 2, method: "tools/call", params: { name: "transfer", arguments: { cwd: dir, source: "a.jsonl" } } });
    assert.equal(explicit.result.isError, false);
  });
});

test("completed empty rescue output fails and saveState commits pruned index", async (t) => {
  const dir = makeTempDir("agy-r5-empty-");
  const binDir = path.join(dir, "bin");
  const pdata = path.join(dir, "pdata");
  const home = path.join(dir, "codex-home");
  for (const d of [binDir, home]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(binDir, "bwrap"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  fs.writeFileSync(
    path.join(binDir, "codex"),
    `#!/usr/bin/env node
import readline from "node:readline";
const a = process.argv.slice(2);
if (a[0] === "--version") { console.log("codex-cli 0.99.0"); process.exit(0); }
if (a[0] === "app-server" && a[1] === "--help") { console.log("ok"); process.exit(0); }
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (l) => {
  const m = JSON.parse(l);
  if (m.id == null) return;
  if (m.method === "initialize") process.stdout.write(JSON.stringify({ id: m.id, result: {} }) + "\\n");
  else if (m.method === "thread/start") process.stdout.write(JSON.stringify({ id: m.id, result: { thread: { id: "th-e" }, sandbox: { type: "readOnly" } } }) + "\\n");
  else if (m.method === "thread/name/set") process.stdout.write(JSON.stringify({ id: m.id, result: {} }) + "\\n");
  else if (m.method === "turn/start") {
    process.stdout.write(JSON.stringify({ id: m.id, result: { turn: { id: "tu-e", status: "inProgress" } } }) + "\\n");
    process.stdout.write(JSON.stringify({ method: "turn/completed", params: { threadId: "th-e", turnId: "tu-e", item: {}, turn: { id: "tu-e", status: "completed" } } }) + "\\n");
  }
});
`,
    { mode: 0o755 }
  );
  t.after(() => {
    resetBwrapProbeCache();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  await withEnv({ PLUGIN_DATA: pdata, PATH: `${binDir}:${process.env.PATH}`, CODEX_HOME: home, AGY_CODEX_SANDBOX: "read-only" }, async () => {
    resetBwrapProbeCache();
    const realDir = fs.realpathSync.native(dir);
    const out = await executeTaskRun({ cwd: realDir, prompt: "empty", write: false, brokerCodexHome: home });
    assert.equal(out.exitStatus, 1);
    assert.equal(out.payload.status, 1);
    assert.match(out.payload.errorMessage, /did not return a final message/);
    await shutdownTouchedWorkspaces(new Set([realDir]), { env: { ...process.env, CODEX_HOME: home } });

    const jobs = Array.from({ length: MAX_JOBS + 2 }, (_, i) => ({ id: `j-${i}`, status: "completed", updatedAt: new Date(1_700_000_000_000 + i * 1000).toISOString() }));
    saveState(realDir, { version: 1, config: { stopReviewGate: false, sandboxMode: "auto" }, jobs });
    assert.equal(listJobs(realDir).length, MAX_JOBS);
  });
});

test("stop-review-gate and Claude import align relative CODEX_HOME to workspaceRoot", async (t) => {
  const dir = makeTempDir("agy-r5-hookimport-");
  const ws = path.join(dir, "ws");
  const relHome = path.join(ws, "rel-home");
  const binDir = path.join(dir, "bin");
  const pdata = path.join(dir, "pdata");
  const claudeSrc = path.join(dir, "claude.jsonl");
  const trPath = path.join(dir, "agy.jsonl");
  for (const d of [relHome, binDir]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(trPath, [JSON.stringify({ type: "USER_INPUT", content: "<USER_REQUEST>edit</USER_REQUEST>" }), JSON.stringify({ type: "PLANNER_RESPONSE", content: "done", tool_calls: [{ name: "write_file", args: { path: "a.txt" } }] })].join("\n"));
  fs.writeFileSync(claudeSrc, '{"type":"user"}\n');
  fs.writeFileSync(
    path.join(binDir, "codex"),
    `#!/usr/bin/env node
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const readline = require("node:readline");
const a = process.argv.slice(2);
if (a[0] === "--version") { console.log("codex-cli 0.99.0"); process.exit(0); }
if (a[0] === "app-server" && a[1] === "--help") { console.log("ok"); process.exit(0); }
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (l) => {
  const m = JSON.parse(l);
  if (m.id == null) return;
  if (m.method === "initialize") process.stdout.write(JSON.stringify({ id: m.id, result: {} }) + "\\n");
  else if (m.method === "externalAgentConfig/import") {
    const ledger = path.join(process.env.CODEX_HOME, "external_agent_session_imports.json");
    fs.writeFileSync(ledger, JSON.stringify({ records: [{ source_path: fs.realpathSync(${JSON.stringify(claudeSrc)}), content_sha256: crypto.createHash("sha256").update(fs.readFileSync(${JSON.stringify(claudeSrc)})).digest("hex"), imported_thread_id: "th-imp-rel" }] }));
    process.stdout.write(JSON.stringify({ id: m.id, result: {} }) + "\\n");
    process.stdout.write(JSON.stringify({ method: "externalAgentConfig/import/completed", params: {} }) + "\\n");
  }
});
`,
    { mode: 0o755 }
  );
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  await withEnv({ PLUGIN_DATA: pdata, PATH: `${binDir}:${process.env.PATH}`, CODEX_HOME: "./rel-home" }, async () => {
    let seenHome = null;
    let spawnedHome = null;
    const out = evaluateStopReviewGate(
      { cwd: ws, terminationReason: "NO_TOOL_CALL", transcriptPath: trPath },
      {
        getConfigImpl: () => ({ stopReviewGate: true, sandboxMode: "auto" }),
        getAvailabilityImpl: () => ({ available: true }),
        resolveSandboxImpl: (opts) => { seenHome = opts.codexHome; return { sandbox: "read-only" }; },
        spawnSyncImpl: (_cmd, _args, opts) => { spawnedHome = opts.env.CODEX_HOME; return { status: 0, stdout: JSON.stringify({ rawOutput: "ALLOW: ok" }), stderr: "" }; }
      }
    );
    assert.deepEqual(out, {});
    assert.equal(seenHome, fs.realpathSync.native(relHome));
    assert.equal(spawnedHome, fs.realpathSync.native(relHome));

    const imported = await importExternalAgentSession(ws, { sourcePath: claudeSrc });
    assert.equal(imported.threadId, "th-imp-rel");
  });
});

test("failed adversarial review never renders Verdict: approve across direct and stored views", async (t) => {
  const validApprove = { verdict: "approve", summary: "looks ok", findings: [], next_steps: [] };
  const directRendered = renderReviewResult(
    { parsed: validApprove, parseError: null, rawOutput: JSON.stringify(validApprove), status: 1, failureMessage: "turn interrupted" },
    { reviewLabel: "Adversarial Review", targetLabel: "working tree diff" }
  );
  assert.match(directRendered, /Codex review failed: turn interrupted/);
  assert.doesNotMatch(directRendered, /Verdict:\s*approve/i);
  assert.match(directRendered, /"verdict":"approve"/);

  const dir = makeTempDir("agy-r5-advfail-");
  const repo = path.join(dir, "repo");
  const binDir = path.join(dir, "bin");
  const pdata = path.join(dir, "pdata");
  const home = path.join(dir, "home");
  for (const d of [repo, binDir, home]) fs.mkdirSync(d, { recursive: true });
  execFileSync("git", ["init"], { cwd: repo });
  execFileSync("git", ["config", "user.email", "t@e.com"], { cwd: repo });
  execFileSync("git", ["config", "user.name", "t"], { cwd: repo });
  fs.writeFileSync(path.join(repo, "a.js"), "const x = 1;\n");
  execFileSync("git", ["add", "a.js"], { cwd: repo });
  execFileSync("git", ["commit", "-m", "init"], { cwd: repo });
  fs.writeFileSync(path.join(repo, "a.js"), "const x = 2;\n");
  fs.writeFileSync(path.join(binDir, "bwrap"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  fs.writeFileSync(
    path.join(binDir, "codex"),
    `#!/usr/bin/env node
const readline = require("node:readline");
const a = process.argv.slice(2);
if (a[0] === "--version") { console.log("codex-cli 0.99.0"); process.exit(0); }
if (a[0] === "app-server" && a[1] === "--help") { console.log("ok"); process.exit(0); }
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (l) => {
  const m = JSON.parse(l);
  if (m.id == null) return;
  if (m.method === "initialize") process.stdout.write(JSON.stringify({ id: m.id, result: {} }) + "\\n");
  else if (m.method === "thread/start") process.stdout.write(JSON.stringify({ id: m.id, result: { thread: { id: "th-af" }, sandbox: { type: "readOnly" } } }) + "\\n");
  else if (m.method === "turn/start") {
    process.stdout.write(JSON.stringify({ id: m.id, result: { turn: { id: "tu-af", status: "inProgress" } } }) + "\\n");
    process.stdout.write(JSON.stringify({ method: "item/completed", params: { threadId: "th-af", turnId: "tu-af", item: { type: "agentMessage", phase: "final_answer", text: ${JSON.stringify(JSON.stringify(validApprove))} } } }) + "\\n");
    process.stdout.write(JSON.stringify({ method: "turn/completed", params: { threadId: "th-af", turnId: "tu-af", item: {}, turn: { id: "tu-af", status: "failed", error: { message: "turn interrupted" } } } }) + "\\n");
  }
});
`,
    { mode: 0o755 }
  );
  t.after(() => {
    resetBwrapProbeCache();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  await withEnv({ PLUGIN_DATA: pdata, PATH: `${binDir}:${process.env.PATH}`, CODEX_HOME: home, AGY_CODEX_SANDBOX: "read-only" }, async () => {
    resetBwrapProbeCache();
    const realRepo = fs.realpathSync.native(repo);
    const out = await executeReviewRun({ cwd: realRepo, reviewName: "Adversarial Review", brokerCodexHome: home });
    assert.equal(out.exitStatus, 1);
    assert.match(out.rendered, /Codex review failed: turn interrupted/);
    assert.doesNotMatch(out.rendered, /Verdict:\s*approve/i);
    assert.match(out.summary, /turn interrupted/);
    const storedOut = renderStoredJobResult({ id: "rev-1", status: "failed", threadId: "th-af" }, { status: "failed", rendered: out.rendered, result: out.payload, threadId: "th-af" });
    assert.match(storedOut, /Codex review failed: turn interrupted/);
    assert.doesNotMatch(storedOut, /Verdict:\s*approve/i);
    await shutdownTouchedWorkspaces(new Set([realRepo]), { env: { ...process.env, CODEX_HOME: home } });
  });
});

test("actionSetup aborts promptly on signal without direct fallback or leaked child", async (t) => {
  const dir = makeTempDir("agy-r5-setupabort-");
  const binDir = path.join(dir, "bin");
  const pdata = path.join(dir, "pdata");
  const home = path.join(dir, "home");
  const pidFile = path.join(dir, "app.pid");
  const countFile = path.join(dir, "spawn.count");
  for (const d of [binDir, home]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(binDir, "bwrap"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  fs.writeFileSync(
    path.join(binDir, "codex"),
    `#!/usr/bin/env node
const fs = require("node:fs");
const readline = require("node:readline");
const a = process.argv.slice(2);
if (a[0] === "--version") { console.log("codex-cli 0.99.0"); process.exit(0); }
if (a[0] === "app-server" && a[1] === "--help") { console.log("ok"); process.exit(0); }
const prev = fs.existsSync(${JSON.stringify(countFile)}) ? Number(fs.readFileSync(${JSON.stringify(countFile)}, "utf8")) : 0;
fs.writeFileSync(${JSON.stringify(countFile)}, String(prev + 1));
fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (l) => {
  const m = JSON.parse(l);
  if (m.id != null && m.method === "initialize") process.stdout.write(JSON.stringify({ id: m.id, result: {} }) + "\\n");
});
setTimeout(() => process.exit(0), 10000);
`,
    { mode: 0o755 }
  );
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  await withEnv({ PLUGIN_DATA: pdata, PATH: `${binDir}:${process.env.PATH}`, CODEX_HOME: home }, async () => {
    const ctrl = new AbortController();
    const waitPid = (async () => {
      for (let i = 0; i < 100 && !fs.existsSync(pidFile); i += 1) await new Promise((r) => setTimeout(r, 20));
      ctrl.abort(new Error("setup request cancelled"));
    })();
    const t0 = Date.now();
    await assert.rejects(() => actionSetup({ cwd: dir, signal: ctrl.signal }), /setup request cancelled/);
    await waitPid;
    assert.ok(Date.now() - t0 < 1500);
    assert.equal(Number(fs.readFileSync(countFile, "utf8")), 1);
    const pid = Number(fs.readFileSync(pidFile, "utf8"));
    for (let i = 0; i < 40; i += 1) {
      try { process.kill(pid, 0); await new Promise((r) => setTimeout(r, 25)); } catch { break; }
    }
    assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
  });
});

test("importExternalAgentSession fails fast if app-server exits before completion notification", async (t) => {
  const dir = makeTempDir("agy-r5-impexit-");
  const binDir = path.join(dir, "bin");
  const pdata = path.join(dir, "pdata");
  const home = path.join(dir, "home");
  const claudeSrc = path.join(dir, "claude.jsonl");
  for (const d of [binDir, home]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(claudeSrc, '{"type":"user"}\n');
  fs.writeFileSync(
    path.join(binDir, "codex"),
    `#!/usr/bin/env node
const readline = require("node:readline");
const a = process.argv.slice(2);
if (a[0] === "--version") { console.log("codex-cli 0.99.0"); process.exit(0); }
if (a[0] === "app-server" && a[1] === "--help") { console.log("ok"); process.exit(0); }
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (l) => {
  const m = JSON.parse(l);
  if (m.id == null) return;
  if (m.method === "initialize") process.stdout.write(JSON.stringify({ id: m.id, result: {} }) + "\\n");
  else if (m.method === "externalAgentConfig/import") {
    process.stdout.write(JSON.stringify({ id: m.id, result: {} }) + "\\n");
    process.stderr.write("import crashed\\n");
    setTimeout(() => process.exit(1), 20);
  }
});
`,
    { mode: 0o755 }
  );
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  await withEnv({ PLUGIN_DATA: pdata, PATH: `${binDir}:${process.env.PATH}`, CODEX_HOME: home }, async () => {
    const t0 = Date.now();
    await assert.rejects(() => importExternalAgentSession(dir, { sourcePath: claudeSrc, timeoutMs: 30000 }), /import crashed|exited/);
    assert.ok(Date.now() - t0 < 2000);
  });
});

test("waitForSingleJobSnapshot pins resolved job.id and resolveStateRoot resolves relative PLUGIN_DATA", async (t) => {
  const dir = makeTempDir("agy-r5-pinstate-");
  const ws = path.join(dir, "ws");
  const pdata = path.join(dir, "pdata");
  fs.mkdirSync(ws, { recursive: true });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  await withEnv({ PLUGIN_DATA: pdata }, async () => {
    const realWs = fs.realpathSync.native(ws);
    const job = createJobRecord({ id: "pin-job-111", kind: "task", jobClass: "task", status: "running", workspaceRoot: realWs, workerPid: process.pid });
    createJobFiles(realWs, job.id, job);
    setTimeout(() => {
      createJobFiles(realWs, "pin-job-222", createJobRecord({ id: "pin-job-222", kind: "task", jobClass: "task", status: "running", workspaceRoot: realWs, workerPid: process.pid }));
      createJobFiles(realWs, job.id, { ...job, status: "completed", completedAt: new Date().toISOString() });
    }, 150);
    const out = await waitForSingleJobSnapshot(realWs, "pin-job", { pollIntervalMs: 100, timeoutMs: 3000 });
    assert.equal(out.job.id, "pin-job-111");
    assert.equal(out.job.status, "completed");
  });

  const relInput = path.relative(process.cwd(), path.join(dir, "rel-plugin-data"));
  await withEnv({ PLUGIN_DATA: relInput, AGY_CODEX_DATA_DIR: undefined }, async () => {
    const expectedAbs = path.resolve(relInput);
    assert.equal(resolveStateRoot(), path.join(expectedAbs, "state"));
    const realWs = fs.realpathSync.native(ws);
    const job = createJobRecord({ id: "rel-job-1", kind: "task", jobClass: "task", status: "queued", workspaceRoot: realWs });
    let spawnedEnv = null;
    await enqueueBackgroundJob(realWs, job, { cwd: realWs, prompt: "hi" }, {
      spawnImpl: (_cmd, _args, opts) => {
        spawnedEnv = opts.env;
        return { pid: process.pid, once() {}, unref() {} };
      }
    });
    assert.equal(spawnedEnv.PLUGIN_DATA, expectedAbs);
  });
});

test("importExternalAgentSession drains completion notification when server exits immediately", async (t) => {
  const dir = makeTempDir("agy-r5-impdrain-");
  const binDir = path.join(dir, "bin");
  const pdata = path.join(dir, "pdata");
  const home = path.join(dir, "home");
  const claudeSrc = path.join(dir, "claude.jsonl");
  for (const d of [binDir, home]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(claudeSrc, '{"type":"user"}\n');
  fs.writeFileSync(
    path.join(binDir, "codex"),
    `#!/usr/bin/env node
const crypto = require("node:crypto"), fs = require("node:fs"), path = require("node:path"), readline = require("node:readline");
const a = process.argv.slice(2);
if (a[0] === "--version") { console.log("codex-cli 0.99.0"); process.exit(0); }
if (a[0] === "app-server" && a[1] === "--help") { console.log("ok"); process.exit(0); }
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (l) => {
  const m = JSON.parse(l);
  if (m.id == null) return;
  if (m.method === "initialize") process.stdout.write(JSON.stringify({ id: m.id, result: {} }) + "\\n");
  else if (m.method === "externalAgentConfig/import") {
    const ledger = path.join(process.env.CODEX_HOME, "external_agent_session_imports.json");
    fs.writeFileSync(ledger, JSON.stringify({ records: [{ source_path: fs.realpathSync(${JSON.stringify(claudeSrc)}), content_sha256: crypto.createHash("sha256").update(fs.readFileSync(${JSON.stringify(claudeSrc)})).digest("hex"), imported_thread_id: "th-imp-drain" }] }));
    process.stdout.write(JSON.stringify({ id: m.id, result: {} }) + "\\n" + JSON.stringify({ method: "externalAgentConfig/import/completed", params: {} }) + "\\n", () => process.exit(0));
  }
});
`,
    { mode: 0o755 }
  );
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  await withEnv({ PLUGIN_DATA: pdata, PATH: `${binDir}:${process.env.PATH}`, CODEX_HOME: home }, async () => {
    const imported = await importExternalAgentSession(dir, { sourcePath: claudeSrc, timeoutMs: 30000 });
    assert.equal(imported.threadId, "th-imp-drain");
  });
});

test("requestExternalAgentSessionImport handles exit-before-notification and bounds post-exit open stdout", async () => {
  const makeMockClient = () => {
    let resolveExit;
    const rl = new EventEmitter();
    return {
      readline: rl,
      proc: { stdout: { readableEnded: false, destroyed: false } },
      exitResolved: false,
      exitError: null,
      stderr: "",
      notificationHandler: null,
      setNotificationHandler(fn) { this.notificationHandler = fn; },
      hasProcessExited() { return this.exitResolved; },
      request() { return Promise.resolve({}); },
      exitPromise: new Promise((resolve) => { resolveExit = resolve; }),
      triggerExit(err = null, stderr = "") {
        this.exitResolved = true;
        this.exitError = err;
        this.stderr = stderr;
        resolveExit();
      }
    };
  };

  const raceClient = makeMockClient();
  const racePromise = requestExternalAgentSessionImport(raceClient, {}, { exitDrainMs: 250, timeoutMs: 5000 });
  raceClient.triggerExit();
  await new Promise((r) => setTimeout(r, 15));
  raceClient.notificationHandler({ method: "externalAgentConfig/import/completed", params: {} });
  raceClient.readline.emit("close");
  await racePromise;

  const hungPipeClient = makeMockClient();
  const t0 = Date.now();
  const hungPromise = requestExternalAgentSessionImport(hungPipeClient, {}, { exitDrainMs: 50, timeoutMs: 30000 });
  hungPipeClient.triggerExit(new Error("codex app-server exited unexpectedly (exit 1)."), "grandchild kept pipe open");
  await assert.rejects(() => hungPromise, /exit 1[\s\S]*grandchild kept pipe open/);
  assert.ok(Date.now() - t0 < 1000);
});
