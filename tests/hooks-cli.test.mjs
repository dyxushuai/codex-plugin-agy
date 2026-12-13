import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { createTempDir } from "../lib/fs.mjs";
import { interpolateTemplate } from "../lib/prompts.mjs";
import { resolveSessionContext } from "../lib/session-context.mjs";
import { listJobs, readJobFile, resolveJobFile, setConfig } from "../lib/state.mjs";
import { evaluateSessionStart } from "../scripts/hooks/session-start.mjs";
import { buildStopGatePrompt, evaluateStopReviewGate, parseStopReviewOutput } from "../scripts/hooks/stop-review-gate.mjs";

const ROOT_DIR = path.resolve(fileURLToPath(new URL("..", import.meta.url)));

function writeFakeCodexBin(binDir, { failReview = false } = {}) {
  fs.mkdirSync(binDir, { recursive: true });
  const fakeCodex = path.join(binDir, "codex");
  fs.writeFileSync(
    fakeCodex,
    `#!/usr/bin/env node
import readline from "node:readline";
const args = process.argv.slice(2);
if (args[0] === "--version") { console.log("codex-cli 0.99.0"); process.exit(0); }
if (args[0] === "app-server" && args[1] === "--help") { console.log("app-server help"); process.exit(0); }
if (args[0] === "app-server") {
  const rl = readline.createInterface({ input: process.stdin });
  rl.on("line", (line) => {
    if (!line.trim()) return;
    const msg = JSON.parse(line);
    if (msg.id === undefined) return;
    if (msg.method === "initialize") process.stdout.write(JSON.stringify({ id: msg.id, result: {} }) + "\\n");
    else if (msg.method === "account/read") process.stdout.write(JSON.stringify({ id: msg.id, result: { account: { type: "chatgpt", email: "dev@example.com" }, requiresOpenaiAuth: true } }) + "\\n");
    else if (msg.method === "config/read") process.stdout.write(JSON.stringify({ id: msg.id, result: { config: {} } }) + "\\n");
    else if (msg.method === "thread/start") process.stdout.write(JSON.stringify({ id: msg.id, result: { thread: { id: "th-mock-1" } } }) + "\\n");
    else if (msg.method === "thread/name/set") process.stdout.write(JSON.stringify({ id: msg.id, result: {} }) + "\\n");
    else if (msg.method === "turn/start") {
      process.stdout.write(JSON.stringify({ id: msg.id, result: { turn: { id: "turn-mock-1", status: "inProgress" } } }) + "\\n");
      const text = ${failReview ? '"BLOCK: missing guard"' : '"Acknowledged transfer context."'};
      process.stdout.write(JSON.stringify({ method: "item/completed", params: { threadId: "th-mock-1", turnId: "turn-mock-1", item: { type: "agentMessage", phase: "final_answer", text } } }) + "\\n");
      process.stdout.write(JSON.stringify({ method: "turn/completed", params: { threadId: "th-mock-1", turn: { id: "turn-mock-1", status: "completed" } } }) + "\\n");
    }
  });
}
`,
    "utf8"
  );
  fs.chmodSync(fakeCodex, 0o755);
}

test("session-start hook records context and injects only when gate enabled or codex missing", () => {
  const dir = createTempDir("agy-hook-start-");
  const prevPluginData = process.env.PLUGIN_DATA;
  process.env.PLUGIN_DATA = path.join(dir, "data");

  try {
    const workspace = path.join(dir, "ws");
    fs.mkdirSync(workspace, { recursive: true });

    const configOrderSeen = [];
    const quiet = evaluateSessionStart(
      {
        conversationId: "conv-start-1",
        cwd: workspace,
        workspacePaths: [workspace],
        transcriptPath: path.join(dir, "t.jsonl"),
        artifactDirectoryPath: path.join(dir, "art")
      },
      {
        getConfigImpl: (ws) => {
          configOrderSeen.push(resolveSessionContext(ws, { AGY_CODEX_SESSION_ID: "conv-start-1" })?.reason ?? "found");
          return { stopReviewGate: false };
        },
        getAvailabilityImpl: () => ({ available: true, detail: "ok" })
      }
    );
    assert.deepEqual(quiet, {});
    assert.deepEqual(configOrderSeen, ["missing-session"]);
    assert.equal(resolveSessionContext(workspace)?.conversationId, "conv-start-1");
    assert.equal(resolveSessionContext(workspace)?.transcriptPath, path.join(dir, "t.jsonl"));

    const gateOn = evaluateSessionStart(
      { conversationId: "conv-start-2", cwd: workspace },
      {
        getConfigImpl: () => ({ stopReviewGate: true }),
        getAvailabilityImpl: () => ({ available: true, detail: "ok" })
      }
    );
    assert.equal(gateOn.injectSteps.length, 1);
    assert.match(gateOn.injectSteps[0].systemMessage.systemMessage, /review gate is enabled/);

    const missingCodex = evaluateSessionStart(
      { conversationId: "conv-start-3", cwd: workspace },
      {
        getConfigImpl: () => ({ stopReviewGate: false }),
        getAvailabilityImpl: () => ({ available: false, detail: "not found" })
      }
    );
    assert.match(missingCodex.injectSteps[0].systemMessage.systemMessage, /not installed or unavailable/);
  } finally {
    if (prevPluginData === undefined) {
      delete process.env.PLUGIN_DATA;
    } else {
      process.env.PLUGIN_DATA = prevPluginData;
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("stop-review-gate hook fast-paths non-edit / continuation / disabled cases and parses ALLOW/BLOCK", () => {
  const dir = createTempDir("agy-hook-stop-");
  const prevPluginData = process.env.PLUGIN_DATA;
  process.env.PLUGIN_DATA = path.join(dir, "data");

  try {
    const workspace = path.join(dir, "ws");
    fs.mkdirSync(workspace, { recursive: true });

    // Fast-path: non-NO_TOOL_CALL terminationReason
    assert.deepEqual(evaluateStopReviewGate({ cwd: workspace, terminationReason: "USER_CANCELED" }), {});

    // Fast-path: continuationActive === true
    assert.deepEqual(evaluateStopReviewGate({ cwd: workspace, terminationReason: "NO_TOOL_CALL", continuationActive: true }), {});

    // Fast-path: stopReviewGate disabled
    assert.deepEqual(
      evaluateStopReviewGate(
        { cwd: workspace, terminationReason: "NO_TOOL_CALL" },
        { getConfigImpl: () => ({ stopReviewGate: false }), getAvailabilityImpl: () => ({ available: true }) }
      ),
      {}
    );

    // Fast-path: transcript exists with no mutating tool
    const readOnlyTranscript = path.join(dir, "ro.jsonl");
    fs.writeFileSync(
      readOnlyTranscript,
      [
        JSON.stringify({ type: "USER_INPUT", content: "<USER_REQUEST>Explain foo</USER_REQUEST>" }),
        JSON.stringify({ type: "PLANNER_RESPONSE", content: "Here is foo.", tool_calls: [{ name: "read_file" }] })
      ].join("\n") + "\n",
      "utf8"
    );
    assert.deepEqual(
      evaluateStopReviewGate(
        { cwd: workspace, terminationReason: "NO_TOOL_CALL", transcriptPath: readOnlyTranscript },
        { getConfigImpl: () => ({ stopReviewGate: true, sandboxMode: "read-only" }), getAvailabilityImpl: () => ({ available: true }) }
      ),
      {}
    );

    const mutatingTools = ["edit_file", "replace_file_content", "multi_replace_file_content"];
    for (const toolName of mutatingTools) {
      const toolTranscript = path.join(dir, `mut-${toolName}.jsonl`);
      fs.writeFileSync(
        toolTranscript,
        [
          JSON.stringify({ type: "USER_INPUT", content: "<USER_REQUEST>Edit foo</USER_REQUEST>" }),
          JSON.stringify({ type: "PLANNER_RESPONSE", content: "Edited foo.", tool_calls: [{ name: toolName }] })
        ].join("\n") + "\n",
        "utf8"
      );

      let spawnedCount = 0;
      const out = evaluateStopReviewGate(
        { cwd: workspace, terminationReason: "NO_TOOL_CALL", transcriptPath: toolTranscript, conversationId: "c1" },
        {
          rootDir: ROOT_DIR,
          getConfigImpl: () => ({ stopReviewGate: true, sandboxMode: "danger-full-access" }),
          getAvailabilityImpl: () => ({ available: true }),
          resolveSandboxImpl: () => ({ sandbox: "danger-full-access", source: "config", warning: null }),
          spawnSyncImpl: () => {
            spawnedCount += 1;
            return { status: 0, stdout: JSON.stringify({ rawOutput: "ALLOW: looks good" }), stderr: "", error: null };
          }
        }
      );
      assert.deepEqual(out, {});
      assert.equal(spawnedCount, 1, `Expected stop gate to run for ${toolName}`);
    }

    // Mutating transcript triggers codex-companion and handles ALLOW vs BLOCK vs error
    const mutTranscript = path.join(dir, "mut.jsonl");
    fs.writeFileSync(
      mutTranscript,
      [
        JSON.stringify({ type: "USER_INPUT", content: "<USER_REQUEST>Edit foo</USER_REQUEST>" }),
        JSON.stringify({ type: "PLANNER_RESPONSE", content: "Edited foo.", tool_calls: [{ name: "edit_file" }] })
      ].join("\n") + "\n",
      "utf8"
    );

    const capturedArgs = [];
    let capturedStdin = "";
    const allowOut = evaluateStopReviewGate(
      { cwd: workspace, terminationReason: "NO_TOOL_CALL", transcriptPath: mutTranscript, conversationId: "c1" },
      {
        rootDir: ROOT_DIR,
        getConfigImpl: () => ({ stopReviewGate: true, sandboxMode: "danger-full-access" }),
        getAvailabilityImpl: () => ({ available: true }),
        resolveSandboxImpl: () => ({ sandbox: "danger-full-access", source: "config", warning: null }),
        spawnSyncImpl: (_cmd, args, opts) => {
          capturedArgs.push(...args);
          capturedStdin = opts?.input ?? "";
          return { status: 0, stdout: JSON.stringify({ rawOutput: "ALLOW: looks good" }), stderr: "", error: null };
        }
      }
    );
    assert.deepEqual(allowOut, {});
    assert.ok(capturedArgs.includes("--ephemeral"));
    assert.ok(capturedArgs.includes("stop-gate"));
    assert.equal(capturedArgs.some((arg) => arg.includes("Edit foo")), false);
    assert.match(capturedStdin, /Edit foo/);
    const realPrompt = buildStopGatePrompt(ROOT_DIR, {
      userRequest: "Edit foo",
      lastAssistantMessage: "Edited foo."
    });
    assert.match(realPrompt, /Edit foo/);
    assert.match(realPrompt, /Edited foo\./);
    assert.throws(() => interpolateTemplate("Hi {{MISSING_VAR}}", {}), /Unbound prompt template variable/);

    const blockOut = evaluateStopReviewGate(
      { cwd: workspace, terminationReason: "NO_TOOL_CALL", transcriptPath: mutTranscript, conversationId: "c1" },
      {
        getConfigImpl: () => ({ stopReviewGate: true, sandboxMode: "danger-full-access" }),
        getAvailabilityImpl: () => ({ available: true }),
        resolveSandboxImpl: () => ({ sandbox: "danger-full-access", source: "config", warning: null }),
        spawnSyncImpl: () => ({ status: 0, stdout: JSON.stringify({ rawOutput: "BLOCK: missing null check" }), stderr: "", error: null })
      }
    );
    assert.equal(blockOut.decision, "continue");
    assert.match(blockOut.reason, /missing null check/);

    assert.equal(parseStopReviewOutput("ALLOW: ok").ok, true);
    assert.equal(parseStopReviewOutput("BLOCK: bad").ok, false);
    assert.equal(parseStopReviewOutput("weird").ok, false);

    // Unavailable Codex when stop gate enabled: read-only turn allows, mutating turn continues with setup hint
    assert.deepEqual(
      evaluateStopReviewGate(
        { cwd: workspace, terminationReason: "NO_TOOL_CALL", transcriptPath: readOnlyTranscript },
        { getConfigImpl: () => ({ stopReviewGate: true }), getAvailabilityImpl: () => ({ available: false, detail: "not found" }) }
      ),
      {}
    );
    const missingCodexMut = evaluateStopReviewGate(
      { cwd: workspace, terminationReason: "NO_TOOL_CALL", transcriptPath: mutTranscript },
      { getConfigImpl: () => ({ stopReviewGate: true }), getAvailabilityImpl: () => ({ available: false, detail: "not found" }) }
    );
    assert.equal(missingCodexMut.decision, "continue");
    assert.match(missingCodexMut.reason, /\/codex:setup/);
  } finally {
    if (prevPluginData === undefined) {
      delete process.env.PLUGIN_DATA;
    } else {
      process.env.PLUGIN_DATA = prevPluginData;
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("codex-companion.mjs CLI executes setup, status, task, and transfer with fake codex binary", () => {
  const dir = createTempDir("agy-cli-");
  const binDir = path.join(dir, "bin");
  const dataDir = path.join(dir, "data");
  const workspace = path.join(dir, "ws");
  fs.mkdirSync(workspace, { recursive: true });
  writeFakeCodexBin(binDir);

  const env = {
    ...process.env,
    PATH: `${binDir}:${process.env.PATH}`,
    PLUGIN_DATA: dataDir,
    AGY_CODEX_APP_SERVER_ENDPOINT: ""
  };

  try {
    const setupRes = spawnSync(
      process.execPath,
      [
        path.join(ROOT_DIR, "scripts", "codex-companion.mjs"),
        "setup",
        "--cwd",
        workspace,
        "--enable-review-gate",
        "--sandbox",
        "danger-full-access",
        "--json"
      ],
      { cwd: ROOT_DIR, env, encoding: "utf8" }
    );
    assert.equal(setupRes.status, 0, setupRes.stderr);
    const setupPayload = JSON.parse(setupRes.stdout);
    assert.equal(setupPayload.ready, true);
    assert.equal(setupPayload.reviewGateEnabled, true);
    assert.equal(setupPayload.sandboxMode, "danger-full-access");
    assert.equal(setupPayload.writeSandbox.sandbox, "danger-full-access");
    assert.ok(["read-only", "danger-full-access"].includes(setupPayload.sandbox.sandbox));

    const taskRes = spawnSync(
      process.execPath,
      [path.join(ROOT_DIR, "scripts", "codex-companion.mjs"), "task", "--cwd", workspace, "--json", "check tests"],
      { cwd: ROOT_DIR, env: { ...env, AGY_CODEX_SESSION_ID: "cli-sess-1" }, encoding: "utf8" }
    );
    assert.equal(taskRes.status, 0, taskRes.stderr);
    const taskPayload = JSON.parse(taskRes.stdout);
    assert.equal(taskPayload.threadId, "th-mock-1");

    const resumeCandidateRes = spawnSync(
      process.execPath,
      [path.join(ROOT_DIR, "scripts", "codex-companion.mjs"), "task-resume-candidate", "--cwd", workspace, "--json"],
      { cwd: ROOT_DIR, env: { ...env, AGY_CODEX_SESSION_ID: "cli-sess-1" }, encoding: "utf8" }
    );
    assert.equal(resumeCandidateRes.status, 0, resumeCandidateRes.stderr);
    assert.equal(JSON.parse(resumeCandidateRes.stdout).available, true);

    const transcriptPath = path.join(dir, "agy-session.jsonl");
    fs.writeFileSync(
      transcriptPath,
      JSON.stringify({ type: "USER_INPUT", content: "<USER_REQUEST>Transfer me</USER_REQUEST>" }) + "\n",
      "utf8"
    );
    const transferRes = spawnSync(
      process.execPath,
      [path.join(ROOT_DIR, "scripts", "codex-companion.mjs"), "transfer", "--cwd", workspace, "--source", transcriptPath, "--json"],
      { cwd: ROOT_DIR, env, encoding: "utf8" }
    );
    assert.equal(transferRes.status, 0, transferRes.stderr);
    const transferPayload = JSON.parse(transferRes.stdout);
    assert.equal(transferPayload.sourceKind, "agy");
    assert.equal(transferPayload.threadId, "th-mock-1");

    // Background task -> status --wait -> result
    const bgRes = spawnSync(
      process.execPath,
      [path.join(ROOT_DIR, "scripts", "codex-companion.mjs"), "task", "--cwd", workspace, "--background", "--json", "bg check"],
      { cwd: ROOT_DIR, env, encoding: "utf8" }
    );
    assert.equal(bgRes.status, 0, bgRes.stderr);
    const bgPayload = JSON.parse(bgRes.stdout);
    assert.equal(bgPayload.status, "queued");

    const waitRes = spawnSync(
      process.execPath,
      [
        path.join(ROOT_DIR, "scripts", "codex-companion.mjs"),
        "status",
        bgPayload.jobId,
        "--cwd",
        workspace,
        "--wait",
        "--timeout-ms",
        "5000",
        "--poll-interval-ms",
        "100",
        "--json"
      ],
      { cwd: ROOT_DIR, env, encoding: "utf8" }
    );
    assert.equal(waitRes.status, 0, waitRes.stderr);
    assert.equal(JSON.parse(waitRes.stdout).job.status, "completed");

    const resultRes = spawnSync(
      process.execPath,
      [path.join(ROOT_DIR, "scripts", "codex-companion.mjs"), "result", bgPayload.jobId, "--cwd", workspace, "--json"],
      { cwd: ROOT_DIR, env, encoding: "utf8" }
    );
    assert.equal(resultRes.status, 0, resultRes.stderr);
    assert.equal(JSON.parse(resultRes.stdout).job.id, bgPayload.jobId);

    // Subprocess session-start and stop-review-gate stdin->stdout contracts
    const hookStart = spawnSync(
      process.execPath,
      [path.join(ROOT_DIR, "scripts", "hooks", "session-start.mjs")],
      {
        cwd: ROOT_DIR,
        env,
        input: JSON.stringify({ conversationId: "sub-hook-1", cwd: workspace, workspacePaths: [workspace] }),
        encoding: "utf8"
      }
    );
    assert.equal(hookStart.status, 0, hookStart.stderr);
    assert.match(JSON.parse(hookStart.stdout).injectSteps[0].systemMessage.systemMessage, /review gate is enabled/);

    const hookStopFast = spawnSync(
      process.execPath,
      [path.join(ROOT_DIR, "scripts", "hooks", "stop-review-gate.mjs")],
      {
        cwd: ROOT_DIR,
        env,
        input: JSON.stringify({ conversationId: "sub-hook-1", cwd: workspace, terminationReason: "NO_TOOL_CALL", continuationActive: true }),
        encoding: "utf8"
      }
    );
    assert.equal(hookStopFast.status, 0, hookStopFast.stderr);
    assert.deepEqual(JSON.parse(hookStopFast.stdout), {});

    // Single positional prompt containing CLI-like tokens and quotes is NOT re-tokenized as flags
    const literalPrompt = "investigate --write flag 'keep apostrophes'";
    const prevPluginData = process.env.PLUGIN_DATA;
    process.env.PLUGIN_DATA = dataDir;
    try {
      const litRes = spawnSync(
        process.execPath,
        [path.join(ROOT_DIR, "scripts", "codex-companion.mjs"), "task", literalPrompt],
        { cwd: workspace, env, encoding: "utf8" }
      );
      assert.equal(litRes.status, 0, litRes.stderr);
      const latestJob = listJobs(workspace)[0];
      assert.equal(latestJob.write, false);
      assert.equal(readJobFile(resolveJobFile(workspace, latestJob.id)).write, false);
    } finally {
      if (prevPluginData === undefined) {
        delete process.env.PLUGIN_DATA;
      } else {
        process.env.PLUGIN_DATA = prevPluginData;
      }
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
