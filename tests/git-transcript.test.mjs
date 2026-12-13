import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { createTempDir } from "../lib/fs.mjs";
import { collectReviewContext, ensureGitRepository, resolveReviewTarget } from "../lib/git.mjs";
import { runCommandChecked } from "../lib/process.mjs";
import {
  extractAgyConversationForTransfer,
  extractLastAgyTurn,
  resolveTransferSource
} from "../lib/transcript.mjs";

function initTempGitRepo() {
  const repoDir = createTempDir("agy-git-");
  runCommandChecked("git", ["init", "-b", "main"], { cwd: repoDir });
  runCommandChecked("git", ["config", "user.name", "Test User"], { cwd: repoDir });
  runCommandChecked("git", ["config", "user.email", "test@example.com"], { cwd: repoDir });
  fs.writeFileSync(path.join(repoDir, "README.md"), "hello\n", "utf8");
  runCommandChecked("git", ["add", "README.md"], { cwd: repoDir });
  runCommandChecked("git", ["commit", "-m", "init"], { cwd: repoDir });
  return repoDir;
}

test("git.mjs resolves working-tree and branch review targets and collects inline vs self-collect context", () => {
  const repoDir = initTempGitRepo();
  try {
    assert.equal(ensureGitRepository(repoDir), fs.realpathSync(repoDir));

    runCommandChecked("git", ["checkout", "-b", "feat/demo"], { cwd: repoDir });
    fs.writeFileSync(path.join(repoDir, "a.js"), "export const a = 1;\n", "utf8");
    runCommandChecked("git", ["add", "a.js"], { cwd: repoDir });
    runCommandChecked("git", ["commit", "-m", "add a"], { cwd: repoDir });

    const cleanTarget = resolveReviewTarget(repoDir, { scope: "auto" });
    assert.equal(cleanTarget.mode, "branch");
    assert.equal(cleanTarget.baseRef, "main");

    const branchCtx = collectReviewContext(repoDir, cleanTarget);
    assert.equal(branchCtx.inputMode, "inline-diff");
    assert.deepEqual(branchCtx.changedFiles, ["a.js"]);

    fs.writeFileSync(path.join(repoDir, "b.js"), "export const b = 2;\n", "utf8");
    const dirtyTarget = resolveReviewTarget(repoDir, { scope: "auto" });
    assert.equal(dirtyTarget.mode, "working-tree");

    const wtCtx = collectReviewContext(repoDir, dirtyTarget, { maxInlineFiles: 0 });
    assert.equal(wtCtx.inputMode, "self-collect");
    assert.match(wtCtx.collectionGuidance, /lightweight summary/i);
    assert.equal(wtCtx.content.includes("export const b = 2;"), false);
    assert.match(wtCtx.content, /b\.js/);

    // Untracked symlink pointing outside repository must be skipped and never disclose external contents
    const outsideDir = createTempDir("agy-outside-");
    const outsideSecret = path.join(outsideDir, "secret-outside.txt");
    fs.writeFileSync(outsideSecret, "TOP_SECRET_OUTSIDE_TOKEN\n", "utf8");
    const symPath = path.join(repoDir, "leak.txt");
    try {
      fs.symlinkSync(outsideSecret, symPath);
      const inlineCtx = collectReviewContext(repoDir, dirtyTarget, { includeDiff: true });
      assert.match(inlineCtx.content, /\(skipped: symlink\)/);
      assert.equal(inlineCtx.content.includes("TOP_SECRET_OUTSIDE_TOKEN"), false);
    } finally {
      if (fs.existsSync(symPath)) {
        fs.unlinkSync(symPath);
      }
      fs.rmSync(outsideDir, { recursive: true, force: true });
    }

    // Large untracked files count toward diffBytes and force self-collect
    fs.writeFileSync(path.join(repoDir, "b.js"), "x".repeat(400), "utf8");
    const boundedCtx = collectReviewContext(repoDir, dirtyTarget, { maxInlineFiles: 10, maxInlineDiffBytes: 100 });
    assert.equal(boundedCtx.inputMode, "self-collect");
    assert.equal(boundedCtx.content.includes("x".repeat(50)), false);

    // Default branch detection preserves remote-tracking origin/<branch> from origin/HEAD when no local main exists
    const remoteRepo = createTempDir("agy-remote-git-");
    try {
      runCommandChecked("git", ["init", "-b", "feat/only"], { cwd: remoteRepo });
      runCommandChecked("git", ["config", "user.name", "Test User"], { cwd: remoteRepo });
      runCommandChecked("git", ["config", "user.email", "test@example.com"], { cwd: remoteRepo });
      fs.writeFileSync(path.join(remoteRepo, "f.txt"), "base\n", "utf8");
      runCommandChecked("git", ["add", "f.txt"], { cwd: remoteRepo });
      runCommandChecked("git", ["commit", "-m", "base"], { cwd: remoteRepo });
      const headOid = runCommandChecked("git", ["rev-parse", "HEAD"], { cwd: remoteRepo }).stdout.trim();
      runCommandChecked("git", ["update-ref", "refs/remotes/origin/main", headOid], { cwd: remoteRepo });
      runCommandChecked("git", ["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"], { cwd: remoteRepo });

      const remoteTarget = resolveReviewTarget(remoteRepo, { scope: "branch" });
      assert.equal(remoteTarget.mode, "branch");
      assert.equal(remoteTarget.baseRef, "origin/main");
    } finally {
      fs.rmSync(remoteRepo, { recursive: true, force: true });
    }

    // Subdirectory cwd still detects repo-root untracked files and NUL-delimited non-ASCII filenames
    const subRepo = initTempGitRepo();
    try {
      fs.mkdirSync(path.join(subRepo, "src"), { recursive: true });
      fs.writeFileSync(path.join(subRepo, "src", "index.js"), "export const ok = 1;\n", "utf8");
      runCommandChecked("git", ["add", "src/index.js"], { cwd: subRepo });
      runCommandChecked("git", ["commit", "-m", "add src"], { cwd: subRepo });
      runCommandChecked("git", ["checkout", "-b", "feat/unicode"], { cwd: subRepo });
      fs.writeFileSync(path.join(subRepo, "分支文件.txt"), "branch unicode\n", "utf8");
      runCommandChecked("git", ["add", "分支文件.txt"], { cwd: subRepo });
      runCommandChecked("git", ["commit", "-m", "add unicode branch file"], { cwd: subRepo });

      const branchOnlyTarget = resolveReviewTarget(path.join(subRepo, "src"), { scope: "auto" });
      assert.equal(branchOnlyTarget.mode, "branch");
      const unicodeBranchCtx = collectReviewContext(path.join(subRepo, "src"), branchOnlyTarget, { maxInlineFiles: 10 });
      assert.deepEqual(unicodeBranchCtx.changedFiles, ["分支文件.txt"]);

      fs.writeFileSync(path.join(subRepo, "文件.txt"), "root-level-non-ascii-content\n", "utf8");
      const subTarget = resolveReviewTarget(path.join(subRepo, "src"), { scope: "auto" });
      assert.equal(subTarget.mode, "working-tree");
      const subCtx = collectReviewContext(path.join(subRepo, "src"), subTarget, { includeDiff: true });
      assert.ok(subCtx.changedFiles.includes("文件.txt"));
      assert.match(subCtx.content, /root-level-non-ascii-content/);
      assert.equal(subCtx.content.includes("broken symlink or unreadable file"), false);
    } finally {
      fs.rmSync(subRepo, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test("transcript.mjs extracts last AGY turn, mutating status, bounded transfer history, and source kind", () => {
  const dir = createTempDir("agy-transcript-");
  try {
    const transcriptPath = path.join(dir, "transcript.jsonl");
    const lines = [
      {
        step_index: 0,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        content:
          "<USER_REQUEST>\nFix the login bug in app.mjs\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\ntime: 2026-12-13\n</ADDITIONAL_METADATA>"
      },
      {
        step_index: 1,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        content: "Updating app.mjs now.",
        tool_calls: [
          { name: "edit_file", args: { Path: '"/repo/app.mjs"' } },
          { name: "mcp_agy-dart_fast_apply_edits", args: { edits: [{ path: "/repo/auth.mjs" }] } }
        ]
      },
      {
        step_index: 2,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        content: "<USER_REQUEST>\nWhat is the current status?\n</USER_REQUEST>\n<ADDITIONAL_METADATA>meta</ADDITIONAL_METADATA>"
      },
      {
        step_index: 3,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        content: "Checking git status.",
        tool_calls: [{ name: "read_file", args: { Path: "/repo/app.mjs" } }]
      }
    ];
    fs.writeFileSync(transcriptPath, lines.map((entry) => JSON.stringify(entry)).join("\n") + "\n", "utf8");

    const lastTurn = extractLastAgyTurn(transcriptPath);
    assert.equal(lastTurn.userRequest, "What is the current status?");
    assert.equal(lastTurn.lastAssistantMessage, "Checking git status.");
    assert.deepEqual(lastTurn.toolNames, ["read_file"]);
    assert.equal(lastTurn.hadMutatingTool, false);

    // Append a mutating turn and re-check
    const mutatingLines = [
      ...lines,
      {
        step_index: 4,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        content: "<USER_REQUEST>\nApply the patch\n</USER_REQUEST>"
      },
      {
        step_index: 5,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        content: "Applied the patch.",
        tool_calls: [{ name: "mcp_agy-dart_fast_apply_edits", args: { path: "/repo/lib.mjs" } }]
      }
    ];
    const mutPath = path.join(dir, "mutating.jsonl");
    fs.writeFileSync(mutPath, mutatingLines.map((e) => JSON.stringify(e)).join("\n") + "\n", "utf8");
    const mutTurn = extractLastAgyTurn(mutPath);
    assert.equal(mutTurn.hadMutatingTool, true);
    assert.deepEqual(mutTurn.toolNames, ["mcp_agy-dart_fast_apply_edits"]);

    const transfer = extractAgyConversationForTransfer(mutPath, { maxChars: 350 });
    assert.deepEqual(transfer.touchedFiles, ["/repo/app.mjs", "/repo/auth.mjs", "/repo/lib.mjs"]);
    assert.ok(transfer.text.length <= 350);
    assert.match(transfer.text, /Fix the login bug in app\.mjs/);
    assert.equal(transfer.text.includes("ADDITIONAL_METADATA"), false);

    // Antigravity replacement tools count as mutating and record TargetFile in touchedFiles
    const replacePath = path.join(dir, "replace.jsonl");
    fs.writeFileSync(
      replacePath,
      [
        { type: "USER_INPUT", content: "<USER_REQUEST>Update handler</USER_REQUEST>" },
        {
          type: "PLANNER_RESPONSE",
          content: "Updated handler.",
          tool_calls: [
            { name: "replace_file_content", args: { TargetFile: "/repo/handler.mjs" } },
            { name: "multi_replace_file_content", args: { TargetFile: "/repo/routes.mjs" } }
          ]
        }
      ]
        .map((e) => JSON.stringify(e))
        .join("\n") + "\n",
      "utf8"
    );
    const replaceTurn = extractLastAgyTurn(replacePath);
    assert.equal(replaceTurn.hadMutatingTool, true);
    assert.deepEqual(replaceTurn.toolNames, ["replace_file_content", "multi_replace_file_content"]);
    const replaceTransfer = extractAgyConversationForTransfer(replacePath);
    assert.deepEqual(replaceTransfer.touchedFiles, ["/repo/handler.mjs", "/repo/routes.mjs"]);

    // Empty, malformed, and unsupported .jsonl transcripts yield 0 turns and empty text
    for (const [name, content] of [
      ["empty.jsonl", ""],
      ["malformed.jsonl", "{broken json\nstill broken\n"],
      ["unsupported.jsonl", `${JSON.stringify({ kind: "unknown_event", text: "ignored" })}\n`]
    ]) {
      const badPath = path.join(dir, name);
      fs.writeFileSync(badPath, content, "utf8");
      const emptyTransfer = extractAgyConversationForTransfer(badPath);
      assert.deepEqual(emptyTransfer.turns, []);
      assert.equal(emptyTransfer.text, "");
    }

    // resolveTransferSource distinguishes claude vs agy
    const claudeDir = path.join(dir, "claude-projects");
    const claudeFile = path.join(claudeDir, "proj", "session.jsonl");
    fs.mkdirSync(path.dirname(claudeFile), { recursive: true });
    fs.writeFileSync(claudeFile, "{}\n", "utf8");

    const claudeResolved = resolveTransferSource(dir, { source: claudeFile, claudeProjectsDir: claudeDir });
    assert.equal(claudeResolved.kind, "claude");

    const agyResolved = resolveTransferSource(dir, {
      sessionContext: { transcriptPath },
      claudeProjectsDir: claudeDir
    });
    assert.equal(agyResolved.kind, "agy");
    assert.equal(agyResolved.path, fs.realpathSync(transcriptPath));

    assert.throws(
      () =>
        resolveTransferSource(dir, {
          sessionContext: {
            ambiguous: true,
            unreadableCount: 1,
            candidates: [{ conversationId: "conv-1" }]
          },
          claudeProjectsDir: claudeDir
        }),
      /Cannot uniquely identify the current Antigravity session.*1 unreadable record.*--source/
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
