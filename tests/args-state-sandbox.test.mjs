import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { parseArgs, splitRawArgumentString } from "../lib/args.mjs";
import { createTempDir, readJsonFile, writeJsonAtomic } from "../lib/fs.mjs";
import {
  probeBwrapSupport,
  readCodexConfigSandboxMode,
  resetBwrapProbeCache,
  resolveSandboxPolicy,
  SANDBOX_MODES
} from "../lib/sandbox.mjs";
import { recordSessionContext, resolveSessionContext, getSessionId } from "../lib/session-context.mjs";
import {
  cancelQueuedJob,
  getConfig,
  listJobs,
  loadState,
  MAX_JOBS,
  resolveJobFile,
  resolveJobLogFile,
  resolveStateDir,
  resolveStateFile,
  resolveStateRoot,
  setConfig,
  upsertJob,
  writeJobFile
} from "../lib/state.mjs";
import { resolveTransferSource } from "../lib/transcript.mjs";

test("parseArgs and splitRawArgumentString handle flags, inline values, aliases, quotes, and passthrough", () => {
  const tokens = splitRawArgumentString('--base main --focus "check auth \\"edge\\" cases" -- --raw');
  assert.deepEqual(tokens, ["--base", "main", "--focus", 'check auth "edge" cases', "--", "--raw"]);

  const parsed = parseArgs(["-m", "spark", "--sandbox=read-only", "--json", "-C", "/tmp/work", "--", "--literal"], {
    valueOptions: ["model", "sandbox", "cwd"],
    booleanOptions: ["json"],
    aliasMap: { m: "model", C: "cwd" }
  });
  assert.deepEqual(parsed.options, {
    model: "spark",
    sandbox: "read-only",
    json: true,
    cwd: "/tmp/work"
  });
  assert.deepEqual(parsed.positionals, ["--literal"]);

  assert.throws(() => parseArgs(["--model"], { valueOptions: ["model"] }), /Missing value for --model/);
});

test("writeJsonAtomic writes valid JSON without leaving temp files", () => {
  const dir = createTempDir("agy-fs-");
  try {
    const target = path.join(dir, "nested", "data.json");
    writeJsonAtomic(target, { a: 1 });
    writeJsonAtomic(target, { a: 2, ok: true });
    assert.deepEqual(readJsonFile(target), { a: 2, ok: true });
    const leftover = fs.readdirSync(path.dirname(target)).filter((name) => name.endsWith(".tmp"));
    assert.deepEqual(leftover, []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("state.mjs uses PLUGIN_DATA, stores config, and prunes beyond MAX_JOBS", () => {
  const dir = createTempDir("agy-state-");
  const prevPluginData = process.env.PLUGIN_DATA;
  process.env.PLUGIN_DATA = path.join(dir, "plugin-data");

  try {
    const workspace = path.join(dir, "repo");
    fs.mkdirSync(workspace, { recursive: true });
    const stateDir = resolveStateDir(workspace);
    assert.ok(stateDir.startsWith(path.join(process.env.PLUGIN_DATA, "state")));

    const initial = loadState(workspace);
    assert.deepEqual(initial.config, { stopReviewGate: false, sandboxMode: "auto" });

    setConfig(workspace, "stopReviewGate", true);
    setConfig(workspace, "sandboxMode", "danger-full-access");
    assert.deepEqual(getConfig(workspace), { stopReviewGate: true, sandboxMode: "danger-full-access" });

    for (let i = 0; i < MAX_JOBS + 5; i += 1) {
      const id = `job-${String(i).padStart(3, "0")}`;
      const logFile = resolveJobLogFile(workspace, id);
      fs.writeFileSync(logFile, `log ${i}\n`, "utf8");
      writeJobFile(workspace, id, { id });
      upsertJob(workspace, {
        id,
        status: "completed",
        logFile,
        updatedAt: `2026-01-01T00:${String(i).padStart(2, "0")}:00.000Z`
      });
    }

    const jobs = listJobs(workspace);
    assert.equal(jobs.length, MAX_JOBS);
    assert.equal(fs.existsSync(resolveJobFile(workspace, "job-000")), false);
    assert.equal(fs.existsSync(resolveJobLogFile(workspace, "job-000")), false);

    // Fallback resolveStateRoot isolates per user and POSIX permissions stay 0700/0600
    const fallbackRoot = resolveStateRoot({});
    assert.notEqual(fallbackRoot, path.join(os.tmpdir(), "codex-plugin-agy", "state"));
    if (process.platform !== "win32") {
      assert.equal(fs.statSync(stateDir).mode & 0o777, 0o700);
      assert.equal(fs.statSync(resolveStateFile(workspace)).mode & 0o777, 0o600);
    }
  } finally {
    if (prevPluginData === undefined) {
      delete process.env.PLUGIN_DATA;
    } else {
      process.env.PLUGIN_DATA = prevPluginData;
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("session-context.mjs records per-session and active-session metadata", () => {
  const dir = createTempDir("agy-sess-");
  const prevPluginData = process.env.PLUGIN_DATA;
  process.env.PLUGIN_DATA = path.join(dir, "data");

  try {
    const workspace = path.join(dir, "ws");
    fs.mkdirSync(workspace, { recursive: true });

    recordSessionContext(workspace, {
      conversationId: "conv-1",
      transcriptPath: "/tmp/t1.jsonl",
      artifactDirectoryPath: "/tmp/a1",
      workspacePaths: [workspace]
    });
    recordSessionContext(workspace, {
      conversationId: "conv-2",
      transcriptPath: "/tmp/t2.jsonl",
      artifactDirectoryPath: "/tmp/a2",
      workspacePaths: [workspace]
    });

    assert.equal(getSessionId({ AGY_CODEX_SESSION_ID: "conv-1" }), "conv-1");
    assert.equal(getSessionId({ CODEX_COMPANION_SESSION_ID: "legacy-id" }), "legacy-id");

    const fromEnv = resolveSessionContext(workspace, { AGY_CODEX_SESSION_ID: "conv-1" });
    assert.equal(fromEnv?.transcriptPath, "/tmp/t1.jsonl");

    // Known session ID with missing record or missing transcriptPath MUST fail closed and block ambient env fallback
    const missingExplicit = resolveSessionContext(workspace, { AGY_CODEX_SESSION_ID: "missing-conv" });
    assert.equal(missingExplicit?.unavailable, true);
    assert.equal(missingExplicit?.reason, "missing-session");

    recordSessionContext(workspace, {
      conversationId: "conv-no-transcript",
      transcriptPath: null,
      workspacePaths: [workspace]
    });
    const noTranscriptExplicit = resolveSessionContext(workspace, { AGY_CODEX_SESSION_ID: "conv-no-transcript" });
    assert.equal(noTranscriptExplicit?.unavailable, true);
    assert.equal(noTranscriptExplicit?.reason, "missing-transcript-path");
    fs.unlinkSync(path.join(resolveStateDir(workspace), "sessions", "conv-no-transcript.json"));

    // Unknown session ID with multiple sessions (even mixed-age) MUST flag ambiguity
    const conv1File = path.join(path.dirname(fromEnv.transcriptPath));
    const sessionsDir = path.join(resolveStateDir(workspace), "sessions");
    const conv1JsonPath = path.join(sessionsDir, "conv-1.json");
    const conv1Data = readJsonFile(conv1JsonPath);
    conv1Data.updatedAt = "2020-01-01T00:00:00.000Z";
    writeJsonAtomic(conv1JsonPath, conv1Data);

    const ambiguous = resolveSessionContext(workspace, {});
    assert.equal(ambiguous?.ambiguous, true);
    assert.equal(ambiguous?.candidates?.length, 2);

    // Corrupt session file alongside 1 valid session record MUST still flag ambiguity
    fs.unlinkSync(path.join(sessionsDir, "conv-2.json"));
    fs.writeFileSync(path.join(sessionsDir, "conv-corrupt.json"), "{not valid json", "utf8");
    const corruptAmbiguous = resolveSessionContext(workspace, {});
    assert.equal(corruptAmbiguous?.ambiguous, true);
    assert.equal(corruptAmbiguous?.unreadableCount, 1);

    // Corrupt or unavailable explicitly selected session MUST block ambient env fallback unless --source passed
    const explicitCorrupt = resolveSessionContext(workspace, { AGY_CODEX_SESSION_ID: "conv-corrupt" });
    assert.equal(explicitCorrupt?.ambiguous, true);
    assert.equal(explicitCorrupt?.reason, "corrupt-session");
    const prevAmbient = process.env.AGY_CODEX_TRANSCRIPT_PATH;
    const explicitSourceFile = path.join(dir, "explicit-source.jsonl");
    fs.writeFileSync(explicitSourceFile, "{}\n", "utf8");
    process.env.AGY_CODEX_TRANSCRIPT_PATH = "/tmp/unrelated-ambient.jsonl";
    try {
      assert.throws(
        () => resolveTransferSource(workspace, { sessionContext: explicitCorrupt }),
        /Cannot uniquely identify the current Antigravity session.*--source/
      );
      assert.throws(
        () => resolveTransferSource(workspace, { sessionContext: missingExplicit }),
        /Cannot resolve transcript for session "missing-conv".*--source/
      );
      assert.throws(
        () => resolveTransferSource(workspace, { sessionContext: noTranscriptExplicit }),
        /Cannot resolve transcript for session "conv-no-transcript".*--source/
      );
      assert.equal(
        resolveTransferSource(workspace, { source: explicitSourceFile, sessionContext: noTranscriptExplicit }).path,
        fs.realpathSync(explicitSourceFile)
      );
    } finally {
      if (prevAmbient === undefined) {
        delete process.env.AGY_CODEX_TRANSCRIPT_PATH;
      } else {
        process.env.AGY_CODEX_TRANSCRIPT_PATH = prevAmbient;
      }
    }
    void conv1File;
    void cancelQueuedJob;
  } finally {
    if (prevPluginData === undefined) {
      delete process.env.PLUGIN_DATA;
    } else {
      process.env.PLUGIN_DATA = prevPluginData;
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("sandbox.mjs probes bwrap, reads codex config.toml, and enforces fallback vs explicit error", () => {
  assert.deepEqual(SANDBOX_MODES, ["auto", "read-only", "workspace-write", "danger-full-access"]);
  resetBwrapProbeCache();

  assert.deepEqual(probeBwrapSupport({ platform: "darwin" }), { supported: true, reason: "non-linux" });
  const failProbe = probeBwrapSupport({
    platform: "linux",
    runCommandImpl: () => ({ status: 1, stderr: "Operation not permitted", stdout: "", error: null })
  });
  assert.equal(failProbe.supported, false);
  assert.match(failProbe.reason, /Operation not permitted/);

  const okProbe = probeBwrapSupport({
    platform: "linux",
    runCommandImpl: () => ({ status: 0, stderr: "", stdout: "", error: null })
  });
  assert.deepEqual(okProbe, { supported: true, reason: "ok" });

  const codexDir = createTempDir("agy-codex-home-");
  try {
    fs.writeFileSync(
      path.join(codexDir, "config.toml"),
      [
        "# Top-level config",
        'model = "gpt-5.3-codex"',
        'sandbox_mode = "danger-full-access" # inherited',
        "",
        "[profiles.strict]",
        'sandbox_mode = "read-only"'
      ].join("\n"),
      "utf8"
    );
    assert.equal(readCodexConfigSandboxMode(codexDir), "danger-full-access");
  } finally {
    fs.rmSync(codexDir, { recursive: true, force: true });
  }

  const okBwrap = { supported: true, reason: "ok" };

  // Priority when write: true and bwrap supported: requested > env > configured > auto
  assert.deepEqual(
    resolveSandboxPolicy({
      requested: "read-only",
      env: { AGY_CODEX_SANDBOX: "workspace-write" },
      configured: "danger-full-access",
      write: true,
      bwrapProbe: okBwrap
    }),
    { sandbox: "read-only", source: "requested", warning: null }
  );
  assert.deepEqual(
    resolveSandboxPolicy({
      requested: "auto",
      env: { AGY_CODEX_SANDBOX: "workspace-write" },
      configured: "danger-full-access",
      write: true,
      bwrapProbe: okBwrap
    }),
    { sandbox: "workspace-write", source: "env", warning: null }
  );
  assert.deepEqual(
    resolveSandboxPolicy({
      configured: "danger-full-access",
      env: {},
      write: true,
      bwrapProbe: okBwrap
    }),
    { sandbox: "danger-full-access", source: "config", warning: null }
  );

  // Read-only ceiling when bwrap supported: configured/env write modes clamp to read-only; explicit requested refuses
  const clampedConfig = resolveSandboxPolicy({
    configured: "workspace-write",
    env: {},
    write: false,
    bwrapProbe: okBwrap
  });
  assert.equal(clampedConfig.sandbox, "read-only");
  assert.equal(clampedConfig.source, "read-only-ceiling");

  const clampedEnv = resolveSandboxPolicy({
    env: { AGY_CODEX_SANDBOX: "danger-full-access" },
    write: false,
    bwrapProbe: okBwrap
  });
  assert.equal(clampedEnv.sandbox, "read-only");
  assert.equal(clampedEnv.source, "read-only-ceiling");

  for (const mode of ["workspace-write", "danger-full-access"]) {
    assert.throws(
      () =>
        resolveSandboxPolicy({
          requested: mode,
          env: {},
          write: false,
          bwrapProbe: okBwrap
        }),
      /Cannot elevate read-only operation/
    );
  }

  // Auto + bwrap supported
  assert.deepEqual(
    resolveSandboxPolicy({ write: false, bwrapProbe: okBwrap, env: {} }),
    { sandbox: "read-only", source: "default", warning: null }
  );
  assert.deepEqual(
    resolveSandboxPolicy({ write: true, bwrapProbe: okBwrap, env: {} }),
    { sandbox: "workspace-write", source: "default", warning: null }
  );

  // Auto + bwrap blocked + ~/.codex/config.toml danger-full-access fallback
  const inherited = resolveSandboxPolicy({
    bwrapProbe: { supported: false, reason: "Operation not permitted" },
    codexConfigMode: "danger-full-access",
    env: {},
    write: false
  });
  assert.equal(inherited.sandbox, "danger-full-access");
  assert.equal(inherited.source, "codex-config-fallback");
  assert.match(inherited.warning, /Host blocks bwrap/);

  // Explicit read-only on bwrap-blocked host refuses silent elevation
  assert.throws(
    () =>
      resolveSandboxPolicy({
        requested: "read-only",
        bwrapProbe: { supported: false, reason: "Operation not permitted" },
        codexConfigMode: "danger-full-access",
        env: {}
      }),
    /\/codex:setup --sandbox danger-full-access/
  );

  // Auto + bwrap blocked + no opt-in => explicit actionable error
  assert.throws(
    () =>
      resolveSandboxPolicy({
        bwrapProbe: { supported: false, reason: "Operation not permitted" },
        codexConfigMode: null,
        env: {}
      }),
    /\/codex:setup --sandbox danger-full-access/
  );
});
