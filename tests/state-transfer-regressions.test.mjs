import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { migrateLegacyWorkspaceState } from "../lib/legacy-migration.mjs";
import { isMainModule } from "../lib/fs.mjs";
import { getConfig, resolveStateFile, saveState, setConfig } from "../lib/state.mjs";
import { extractAgyConversationForTransfer } from "../lib/transcript.mjs";
import { evaluateStopReviewGate } from "../scripts/hooks/stop-review-gate.mjs";

const scripts = fileURLToPath(new URL("../scripts", import.meta.url));

function workspace(t) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "agy-state-transfer-"));
  const previous = process.env.PLUGIN_DATA;
  process.env.PLUGIN_DATA = path.join(cwd, "data");
  t.after(() => {
    if (previous === undefined) delete process.env.PLUGIN_DATA;
    else process.env.PLUGIN_DATA = previous;
    fs.rmSync(cwd, { recursive: true, force: true });
  });
  return cwd;
}

function runScript(cwd, script, args = [], input = "") {
  return spawnSync(process.execPath, [script, ...args], {
    cwd, input, encoding: "utf8", env: { ...process.env, PATH: cwd }, timeout: 5000
  });
}

test("only absent state defaults, corrupt state blocks reads and writes without replacement", (t) => {
  const cwd = workspace(t);
  assert.deepEqual(getConfig(cwd), { stopReviewGate: false, sandboxMode: "auto" });
  setConfig(cwd, "stopReviewGate", true);
  assert.equal(getConfig(cwd).stopReviewGate, true);
  const file = resolveStateFile(cwd);
  const namesFile = (error) => error instanceof Error && error.message.includes(file);
  for (const raw of ['{"config":', "[]", "null", "false", "42", '"string"']) {
    fs.writeFileSync(file, raw);
    assert.throws(() => getConfig(cwd), namesFile);
    assert.throws(() => setConfig(cwd, "sandboxMode", "auto"), namesFile);
    assert.throws(() => saveState(cwd, {}), namesFile);
    assert.equal(fs.readFileSync(file, "utf8"), raw);
  }
  fs.unlinkSync(file);
  fs.mkdirSync(file);
  assert.throws(() => getConfig(cwd), namesFile);
  assert.throws(() => setConfig(cwd, "stopReviewGate", false), namesFile);
  assert.ok(fs.statSync(file).isDirectory());
});

test("legacy migration cannot replace corrupt destination state", (t) => {
  const cwd = workspace(t);
  const target = resolveStateFile(cwd);
  const legacyParent = path.join(cwd, "legacy");
  const legacyStateDir = path.join(legacyParent, "state", "workspace");
  fs.mkdirSync(legacyStateDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(legacyStateDir, "state.json"), "{}", { mode: 0o600 });
  setConfig(cwd, "stopReviewGate", true);
  for (const raw of ["{", "[]"]) {
    fs.writeFileSync(target, raw);
    assert.throws(() => migrateLegacyWorkspaceState({
      legacyParent, legacyStateDir, targetParent: process.env.PLUGIN_DATA,
      targetStateRoot: path.dirname(path.dirname(target)), targetStateDir: path.dirname(target)
    }), /state\.json/);
    assert.equal(fs.readFileSync(target, "utf8"), raw);
  }
});

test("stop gate fails closed on config exceptions and top-level input errors", (t) => {
  const cwd = workspace(t);
  const decision = evaluateStopReviewGate({ cwd }, { getConfigImpl() { throw new Error("unreadable"); } });
  assert.equal(decision.decision, "continue");
  assert.match(decision.reason, /could not read workspace state\/config \(unreadable\).*repair state\.json/);
  const result = runScript(cwd, path.join(scripts, "hooks/stop-review-gate.mjs"), [], "{");
  assert.equal(result.status, 0);
  assert.equal(JSON.parse(result.stdout).decision, "continue");
});

test("symlinked session and stop entrypoints run and corrupt workspace state blocks stopping", (t) => {
  const cwd = workspace(t);
  const start = path.join(cwd, "session.mjs");
  const stop = path.join(cwd, "stop.mjs");
  fs.symlinkSync(path.join(scripts, "hooks/session-start.mjs"), start);
  fs.symlinkSync(path.join(scripts, "hooks/stop-review-gate.mjs"), stop);
  const input = JSON.stringify({ cwd, conversationId: "linked" });
  const started = runScript(cwd, start, [], input);
  assert.equal(started.status, 0, started.stderr);
  assert.ok(JSON.parse(started.stdout).injectSteps.length);
  setConfig(cwd, "stopReviewGate", true);
  const file = resolveStateFile(cwd);
  fs.writeFileSync(file, "{");
  const stopped = runScript(cwd, stop, [], input);
  assert.equal(stopped.status, 0, stopped.stderr);
  const decision = JSON.parse(stopped.stdout);
  assert.equal(decision.decision, "continue");
  assert.ok(decision.reason.includes(file));
  assert.match(decision.reason, /repair state\.json before stopping/);
  assert.equal(fs.readFileSync(file, "utf8"), "{");
});

test("entrypoint detection falls back to resolved paths when realpath fails", (t) => {
  const cwd = workspace(t);
  const target = path.join(cwd, "not-created.mjs");
  const url = pathToFileURL(target).href;
  assert.equal(isMainModule(undefined, url), false);
  assert.equal(isMainModule(path.relative(process.cwd(), target), url), true);
  assert.equal(isMainModule(path.join(cwd, "another.mjs"), url), false);
});

test("task rejects conflicting --read-only sandbox flags before reading any prompt", (t) => {
  const cwd = workspace(t);
  const task = (...flags) => runScript(cwd, path.join(scripts, "codex-companion.mjs"),
    ["task", "--prompt-file", "missing.txt", ...flags]);
  for (const mode of ["auto", "workspace-write", "danger-full-access", ""]) {
    const result = task(`--sandbox=${mode}`, "--read-only");
    assert.equal(result.status, 1);
    assert.equal(result.stderr.trim(),
      `Cannot combine --read-only with --sandbox "${mode}". Remove --sandbox or use --sandbox read-only.`);
  }
  assert.match(task("--read-only", "--sandbox", "read-only").stderr, /missing\.txt/);
  assert.match(task("--sandbox", "workspace-write").stderr, /missing\.txt/);
});

test("transfer caps touched-file metadata, counts omissions and keeps the latest request", (t) => {
  const cwd = workspace(t);
  const file = path.join(cwd, "session.jsonl");
  const paths = Array.from({ length: 1000 }, (_, i) => `/project/src/path-${i}.mjs`);
  const entries = [
    { type: "USER_INPUT", content: "First" },
    { type: "PLANNER_RESPONSE", content: "x".repeat(3000),
      tool_calls: paths.map((p) => ({ name: "write_file", args: { path: p } })) },
    { type: "USER_INPUT", content: "Latest request" }
  ];
  fs.writeFileSync(file, entries.map((e) => JSON.stringify(e)).join("\n"));
  for (const maxChars of [256, 1023, 4800]) {
    const { text, touchedFiles } = extractAgyConversationForTransfer(file, { maxChars });
    assert.deepEqual(touchedFiles, paths);
    assert.ok(text.length <= maxChars);
    assert.match(text, /## Conversation History[\s\S]*First[\s\S]*Latest request/);
    const block = text.split("\n\n")[1];
    assert.ok(block.length <= Math.floor(maxChars / 4));
    const listed = block.split("\n").slice(1, -1);
    assert.deepEqual(listed, paths.slice(0, listed.length).map((p) => `- ${p}`));
    assert.ok(block.endsWith(`- ... and ${paths.length - listed.length} more file(s)`));
  }
});

test("transfer includes an exact-fit path but never clips a long path or a short conversation", (t) => {
  const file = path.join(workspace(t), "single.jsonl");
  const prefix = "\nTouched files:\n- ";
  const exact = "x".repeat(64 - prefix.length - 1);
  for (const name of [exact, "y".repeat(5000)]) {
    const entries = [
      { type: "USER_INPUT", content: "Ship this" },
      { type: "PLANNER_RESPONSE", content: "Done", tool_calls: [{ name: "write_file", args: { path: name } }] }
    ];
    fs.writeFileSync(file, entries.map((e) => JSON.stringify(e)).join("\n"));
    const { text, touchedFiles } = extractAgyConversationForTransfer(file, { maxChars: 256 });
    assert.deepEqual(touchedFiles, [name]);
    assert.ok(text.includes(prefix + (name === exact ? exact : "... and 1 more file(s)") + "\n"));
    assert.ok(text.endsWith("### User\nShip this\n\n### Assistant\nDone"));
    assert.ok(text.length <= 256);
  }
});
