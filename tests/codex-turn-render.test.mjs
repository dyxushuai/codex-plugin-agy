import assert from "node:assert/strict";
import test from "node:test";

import {
  captureTurn,
  collectTouchedFiles,
  describeCompletedItem,
  describeStartedItem,
  extractReasoningSections
} from "../lib/codex-turn.mjs";
import { parseStructuredOutput, SERVICE_NAME } from "../lib/codex.mjs";
import { validateReviewResultShape } from "../lib/review-prompts.mjs";
import {
  renderCancelReport,
  renderNativeReviewResult,
  renderReviewResult,
  renderSetupReport,
  renderStatusReport,
  renderStoredJobResult,
  renderTransferResult
} from "../lib/render.mjs";

test("codex-turn.mjs captures buffered notifications, touched files, and reasoning summaries", async () => {
  assert.equal(SERVICE_NAME, "antigravity_codex_plugin");

  const progressEvents = [];
  const fakeClient = {
    notificationHandler: null,
    setNotificationHandler(fn) {
      this.notificationHandler = fn;
    }
  };

  const turnState = await captureTurn(
    fakeClient,
    "thread-1",
    async () => {
      // Simulate notification arriving before startRequest resolves (buffered)
      fakeClient.notificationHandler({
        method: "thread/started",
        params: { thread: { id: "sub-thread-1", name: "worker-alpha", parentThreadId: "thread-1" } }
      });
      fakeClient.notificationHandler({
        method: "turn/started",
        params: { threadId: "thread-1", turn: { id: "turn-1", status: "inProgress" } }
      });
      fakeClient.notificationHandler({
        method: "item/completed",
        params: {
          threadId: "thread-1",
          turnId: "turn-1",
          item: { type: "reasoning", summary: [{ text: "Checked sandbox flags" }] }
        }
      });
      fakeClient.notificationHandler({
        method: "item/completed",
        params: {
          threadId: "thread-1",
          turnId: "turn-1",
          item: { type: "fileChange", status: "completed", changes: [{ path: "lib/foo.mjs" }] }
        }
      });
      fakeClient.notificationHandler({
        method: "item/completed",
        params: {
          threadId: "thread-1",
          turnId: "turn-1",
          item: { type: "agentMessage", phase: "final_answer", text: "Done!" }
        }
      });
      fakeClient.notificationHandler({
        method: "turn/completed",
        params: { threadId: "thread-1", turn: { id: "turn-1", status: "completed" } }
      });
      return { turn: { id: "turn-1", status: "inProgress" } };
    },
    { onProgress: (event) => progressEvents.push(event) }
  );

  assert.equal(turnState.turnId, "turn-1");
  assert.equal(turnState.threadLabels.get("sub-thread-1"), "worker-alpha");
  assert.equal(turnState.lastAgentMessage, "Done!");
  assert.deepEqual(collectTouchedFiles(turnState.fileChanges), ["lib/foo.mjs"]);
  assert.deepEqual(turnState.reasoningSummary, ["Checked sandbox flags"]);
  assert.ok(progressEvents.length > 0);

  assert.deepEqual(extractReasoningSections({ parts: [{ text: "Alpha" }, { summary: "Beta" }] }), ["Alpha", "Beta"]);
  assert.equal(describeStartedItem(turnState, { type: "commandExecution", command: "npm test" }).phase, "verifying");
  assert.equal(describeCompletedItem(turnState, { type: "exitedReviewMode" }).phase, "finalizing");

  // Disconnecting before turn/completed must reject immediately instead of hanging
  let resolveExitError;
  const errClient = {
    notificationHandler: null,
    exitError: new Error("codex app-server crashed"),
    exitPromise: new Promise((resolve) => {
      resolveExitError = resolve;
    }),
    setNotificationHandler(fn) {
      this.notificationHandler = fn;
    }
  };
  setTimeout(() => resolveExitError(), 20);
  await assert.rejects(
    () => captureTurn(errClient, "thread-crash", async () => ({ turn: { id: "turn-crash", status: "inProgress" } })),
    /codex app-server crashed/
  );

  let resolveExitClean;
  const eofClient = {
    notificationHandler: null,
    exitError: null,
    exitPromise: new Promise((resolve) => {
      resolveExitClean = resolve;
    }),
    setNotificationHandler(fn) {
      this.notificationHandler = fn;
    }
  };
  setTimeout(() => resolveExitClean(), 20);
  await assert.rejects(
    () => captureTurn(eofClient, "thread-eof", async () => ({ turn: { id: "turn-eof", status: "inProgress" } })),
    /disconnected before turn completed/
  );

  // Completed final_answer must still wait for authoritative turn/completed (>250ms) and reflect failed outcome
  const delayedClient = {
    notificationHandler: null,
    setNotificationHandler(fn) {
      this.notificationHandler = fn;
    }
  };
  const delayedState = await captureTurn(delayedClient, "thread-delayed", async () => {
    setTimeout(() => {
      delayedClient.notificationHandler({
        method: "item/completed",
        params: {
          threadId: "thread-delayed",
          turnId: "turn-delayed",
          item: { type: "agentMessage", phase: "final_answer", text: "Draft answer before failure" }
        }
      });
    }, 10);
    setTimeout(() => {
      delayedClient.notificationHandler({
        method: "turn/completed",
        params: {
          threadId: "thread-delayed",
          turn: { id: "turn-delayed", status: "failed", error: { message: "Post-answer failure" } }
        }
      });
    }, 360);
    return { turn: { id: "turn-delayed", status: "inProgress" } };
  });
  assert.equal(delayedState.finalTurn.status, "failed");
  assert.equal(delayedState.error.message, "Post-answer failure");

  // Missing turn/completed rejects explicitly on timeout instead of synthesizing success
  const timeoutClient = {
    notificationHandler: null,
    setNotificationHandler(fn) {
      this.notificationHandler = fn;
    }
  };
  await assert.rejects(
    () =>
      captureTurn(
        timeoutClient,
        "thread-timeout",
        async () => {
          setTimeout(() => {
            timeoutClient.notificationHandler({
              method: "item/completed",
              params: {
                threadId: "thread-timeout",
                turnId: "turn-timeout",
                item: { type: "agentMessage", phase: "final_answer", text: "Never completed" }
              }
            });
          }, 10);
          return { turn: { id: "turn-timeout", status: "inProgress" } };
        },
        { turnTimeoutMs: 120 }
      ),
    /Timed out waiting for Codex turn\/completed event/
  );
});

test("render.mjs formats setup sandbox warnings, adversarial findings, and Antigravity hints", () => {
  const setupText = renderSetupReport({
    ready: true,
    node: { detail: "v20.11.0" },
    npm: { detail: "10.0.0" },
    codex: { detail: "codex 0.1.0" },
    auth: { detail: "ChatGPT login active" },
    sessionRuntime: { label: "direct startup" },
    sandbox: { sandbox: "danger-full-access", source: "codex-config-fallback", warning: "Host blocks bwrap; inherited." },
    reviewGateEnabled: true,
    actionsTaken: [],
    nextSteps: []
  });
  assert.match(setupText, /sandbox: danger-full-access \(codex-config-fallback\)/);
  assert.match(setupText, /sandbox warning: Host blocks bwrap/);
  assert.equal(/Claude/i.test(setupText), false);

  const parsed = parseStructuredOutput(
    JSON.stringify({
      verdict: "needs-attention",
      summary: "Found race condition.",
      findings: [
        { severity: "low", title: "Minor", body: "Low issue", file: "a.mjs", line_start: 2, line_end: 2, confidence: 0.5, recommendation: "" },
        { severity: "critical", title: "Race", body: "Critical race", file: "b.mjs", line_start: 10, line_end: 15, confidence: 0.9, recommendation: "Use atomic rename" }
      ],
      next_steps: ["Fix b.mjs"]
    })
  );
  assert.equal(validateReviewResultShape(parsed.parsed), null);
  const reviewText = renderReviewResult(parsed, { reviewLabel: "Adversarial Review", targetLabel: "working tree diff" });
  const criticalIdx = reviewText.indexOf("[critical]");
  const lowIdx = reviewText.indexOf("[low]");
  assert.ok(criticalIdx !== -1 && lowIdx !== -1 && criticalIdx < lowIdx);

  // Full schema validator rejects falsy JSON primitives, invalid verdicts, null findings, and extra keys
  for (const invalid of [
    null,
    false,
    0,
    "",
    [],
    { verdict: "ship", summary: "ok", findings: [], next_steps: [] },
    { verdict: "approve", summary: "ok", findings: [null], next_steps: [] },
    { verdict: "approve", summary: "ok", findings: [{ severity: "high", title: "T", body: "B", file: "f", line_start: 2, line_end: 1, confidence: 0.5, recommendation: "" }], next_steps: [] },
    { verdict: "approve", summary: "ok", findings: [], next_steps: [], extra: true }
  ]) {
    assert.ok(validateReviewResultShape(invalid), `Expected schema error for ${JSON.stringify(invalid)}`);
  }

  const nativeText = renderNativeReviewResult({ status: 0, stdout: "LGTM", stderr: "" }, { reviewLabel: "Review", targetLabel: "main" });
  assert.match(nativeText, /LGTM/);

  const statusText = renderStatusReport({
    sessionRuntime: { label: "direct startup" },
    config: { stopReviewGate: true },
    running: [{ id: "task-1", status: "running", kindLabel: "rescue", phase: "editing", elapsed: "2s", summary: "Fix" }],
    latestFinished: null,
    recent: [],
    needsReview: true
  });
  assert.match(statusText, /\/codex:cancel task-1/);
  assert.equal(/Claude/i.test(statusText), false);

  const storedText = renderStoredJobResult({ id: "task-1", status: "completed", threadId: "th-1" }, { rendered: "Fixed.\n" });
  assert.match(storedText, /codex resume th-1/);

  const cancelText = renderCancelReport({ id: "task-1", title: "Codex Task" });
  assert.match(cancelText, /\/codex:status/);

  const transferText = renderTransferResult({
    sourceKind: "agy",
    threadId: "th-agy",
    resumeCommand: "codex resume th-agy"
  });
  assert.match(transferText, /Antigravity session/);
  assert.match(transferText, /codex resume th-agy/);
});
