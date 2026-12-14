import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";

import { resolveCodexHomeScope } from "./broker-lifecycle.mjs";

import { buildPersistentTaskThreadName, DEFAULT_CONTINUE_PROMPT, findLatestTaskThread, getCodexAvailability, parseStructuredOutput, runAppServerReview, runAppServerTurn } from "./codex.mjs";
import { collectReviewContext, ensureGitRepository, resolveReviewTarget } from "./git.mjs";
import { buildSingleJobSnapshot, sortJobsNewestFirst } from "./job-control.mjs";
import { captureProcessIdentity, isPidAlive } from "./job-reconcile.mjs";
import { renderNativeReviewResult, renderReviewResult, renderTaskResult } from "./render.mjs";
import { buildAdversarialReviewPrompt, loadReviewSchema, ROOT_DIR, validateReviewResultShape } from "./review-prompts.mjs";
import { terminateProcessTree, verifyWorkerProcess } from "./process.mjs";
import { resolveSandboxPolicy } from "./sandbox.mjs";
import { getSessionId } from "./session-context.mjs";
import { createJobFiles, finalizeJobRecord, generateJobId, getConfig, listJobs, publishQueuedWorkerPid, resolveAbsoluteStateEnv } from "./state.mjs";
import { appendLogLine, createJobLogFile, createJobProgressUpdater, createJobRecord, createProgressReporter } from "./tracked-jobs.mjs";
import { resolveWorkspaceRoot } from "./workspace.mjs";

const DEFAULT_STATUS_WAIT_TIMEOUT_MS = 240000;
const DEFAULT_STATUS_POLL_INTERVAL_MS = 2000;
const VALID_REASONING_EFFORTS = new Set(["none", "minimal", "low", "medium", "high", "xhigh"]);
const MODEL_ALIASES = new Map([["spark", "gpt-5.3-codex-spark"]]);
const STOP_REVIEW_TASK_PATTERN = /Run a stop-gate review of the previous (?:Antigravity|Claude) turn\./i;

export function normalizeRequestedModel(model) {
  if (model == null) return null;
  const normalized = String(model).trim();
  return normalized ? MODEL_ALIASES.get(normalized.toLowerCase()) ?? normalized : null;
}

export function normalizeReasoningEffort(effort) {
  if (effort == null) return null;
  const normalized = String(effort).trim().toLowerCase();
  if (!normalized) return null;
  if (!VALID_REASONING_EFFORTS.has(normalized)) {
    throw new Error(`Unsupported reasoning effort "${effort}". Use one of: none, minimal, low, medium, high, xhigh.`);
  }
  return normalized;
}

export function shorten(text, limit = 96) {
  const normalized = String(text ?? "").trim().replace(/\s+/g, " ");
  if (!normalized) return "";
  return normalized.length <= limit ? normalized : `${normalized.slice(0, limit - 3)}...`;
}

export function firstMeaningfulLine(text, fallback) {
  return String(text ?? "").split(/\r?\n/).map((v) => v.trim()).find(Boolean) ?? fallback;
}

export function ensureCodexAvailable(cwd) {
  const availability = getCodexAvailability(cwd);
  if (!availability.available) {
    throw new Error("Codex CLI is not installed or is missing required runtime support. Install it with `npm install -g @openai/codex`, then rerun `/codex:setup`.");
  }
}

export function resolveEffectiveSandbox(cwd, { requested = null, write = false, codexHome = null } = {}) {
  const workspaceRoot = resolveWorkspaceRoot(cwd);
  const config = getConfig(workspaceRoot);
  const effectiveCodexHome = codexHome ?? resolveCodexHomeScope(process.env, workspaceRoot).codexHome;
  return resolveSandboxPolicy({ requested, configured: config.sandboxMode, env: process.env, write, codexHome: effectiveCodexHome });
}

export function validateNativeReviewRequest(target, focusText = "") {
  if (focusText.trim()) {
    throw new Error(
      `\`/codex:review\` maps directly to the built-in reviewer and does not support custom focus text. Retry with \`/codex:adversarial-review ${focusText.trim()}\` for focused review instructions.`
    );
  }
  if (target.mode === "working-tree") {
    return { type: "uncommittedChanges" };
  }
  if (target.mode === "branch") {
    return { type: "baseBranch", branch: target.baseRef };
  }
  throw new Error(
    "This `/codex:review` target is not supported by the built-in reviewer. Retry with `/codex:adversarial-review` for custom targeting."
  );
}

export function buildReviewJobMetadata(reviewName, target) {
  return {
    kind: reviewName === "Adversarial Review" ? "adversarial-review" : "review",
    title: reviewName === "Review" ? "Codex Review" : `Codex ${reviewName}`,
    summary: `${reviewName} ${target.label}`
  };
}

export function buildTaskRunMetadata({ prompt, resumeLast = false, jobKind = "task" }) {
  if (jobKind === "stop-gate" || (!resumeLast && STOP_REVIEW_TASK_PATTERN.test(String(prompt ?? "")))) {
    return { title: "Codex Stop Gate Review", summary: "Stop-gate review of previous Antigravity turn", kind: "stop-gate", jobClass: "stop-gate" };
  }
  return { title: resumeLast ? "Codex Resume" : "Codex Task", summary: shorten(prompt || (resumeLast ? DEFAULT_CONTINUE_PROMPT : "Task")), kind: "task", jobClass: "task" };
}

export function createCompanionJob({ prefix, kind, title, workspaceRoot, jobClass, summary, write = false, executionMode = "foreground", resumable = null }) {
  return createJobRecord({
    id: generateJobId(prefix),
    kind,
    kindLabel: kind === "stop-gate" || jobClass === "stop-gate" ? "stop-gate" : kind === "adversarial-review" ? "adversarial-review" : jobClass === "review" ? "review" : "rescue",
    title,
    workspaceRoot,
    jobClass,
    executionMode,
    resumable: resumable ?? (jobClass === "task" && kind === "task"),
    summary,
    write
  });
}

export function createTrackedProgress(job, options = {}) {
  const logFile = options.logFile ?? createJobLogFile(job.workspaceRoot, job.id, job.title);
  const updateJobProgress = createJobProgressUpdater(job.workspaceRoot, job.id);
  return {
    logFile,
    progress: createProgressReporter({
      stderr: Boolean(options.stderr),
      logFile,
      onEvent: (event) => { updateJobProgress(event); options.onProgress?.(event); }
    })
  };
}

async function waitForChildSpawn(child, jobId) {
  if (!child) throw new Error(`Failed to spawn background worker for ${jobId}.`);
  if (typeof child.on === "function") {
    await new Promise((resolve, reject) => {
      let settled = false;
      const done = (fn, arg) => {
        if (settled) return;
        settled = true;
        child.off?.("spawn", onSpawn);
        fn(arg);
      };
      const onSpawn = () => done(resolve);
      child.on("error", (error) => done(reject, error));
      child.once("spawn", onSpawn);
    });
  }
  if (!Number.isInteger(child.pid)) throw new Error(`Failed to obtain PID when spawning background worker for ${jobId}.`);
}

export async function enqueueBackgroundJob(cwd, job, request, options = {}) {
  const { logFile } = createTrackedProgress(job);
  appendLogLine(logFile, "Queued for background execution.");

  const queuedRecord = {
    ...job,
    executionMode: "background",
    status: "queued",
    phase: "queued",
    owner: captureProcessIdentity(process.pid, "launcher"),
    workerPid: null,
    pid: null,
    logFile,
    request
  };
  createJobFiles(job.workspaceRoot, job.id, queuedRecord);

  const scriptPath = path.join(ROOT_DIR, "scripts", "codex-companion.mjs");
  const spawnImpl = options.spawnImpl ?? spawn;
  const activeSessionId = job.sessionId || getSessionId();
  let child;
  try {
    const workerEnv = {
      ...process.env,
      ...resolveAbsoluteStateEnv(process.env),
      ...(activeSessionId ? { AGY_CODEX_SESSION_ID: activeSessionId } : {}),
      ...(shouldPinCodexHome(job.brokerCodexHome) ? { CODEX_HOME: job.brokerCodexHome } : {})
    };
    child = spawnImpl(process.execPath, [scriptPath, "task-worker", "--cwd", cwd, "--job-id", job.id], {
      cwd, env: workerEnv, detached: true, stdio: "ignore", windowsHide: true
    });
    await waitForChildSpawn(child, job.id);
    child.unref?.();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const failedAt = new Date().toISOString();
    finalizeJobRecord(job.workspaceRoot, job.id, ({ indexRecord, fileRecord, merged }) => {
      const failPatch = { status: "failed", phase: "failed", workerPid: null, pid: null, errorMessage: message, completedAt: failedAt, updatedAt: failedAt };
      return { fileRecord: { ...merged, ...failPatch }, indexRecord: { ...(indexRecord ?? fileRecord), ...failPatch } };
    });
    throw error;
  }

  const workerPid = child.pid;
  const workerOwner = !options.spawnImpl || isPidAlive(workerPid) ? captureProcessIdentity(workerPid, "worker") : null;
  const published = publishQueuedWorkerPid(job.workspaceRoot, job.id, workerPid, workerOwner);
  if (!published.transitioned && published.status === "cancelled") {
    const check = (options.verifyWorkerFn ?? verifyWorkerProcess)(workerPid, job.id);
    if (check.verified && check.alive) (options.terminateFn ?? terminateProcessTree)(workerPid);
  }

  return { jobId: job.id, status: "queued", title: job.title, summary: job.summary, logFile, workerPid };
}

async function abortableDelay(ms, signal) {
  if (signal?.aborted) throw signal.reason instanceof Error ? signal.reason : new Error("Status wait cancelled.");
  let timer = null;
  let onAbort = null;
  try {
    await new Promise((resolve, reject) => {
      onAbort = () => reject(signal.reason instanceof Error ? signal.reason : new Error("Status wait cancelled."));
      timer = setTimeout(resolve, ms);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  } finally {
    if (timer) clearTimeout(timer);
    if (signal && onAbort) signal.removeEventListener("abort", onAbort);
  }
}

export async function waitForSingleJobSnapshot(cwd, reference, options = {}) {
  const rawTimeout = options.timeoutMs;
  const parsedTimeout = rawTimeout === undefined || rawTimeout === null || rawTimeout === "" ? NaN : Number(rawTimeout);
  const timeoutMs = Number.isFinite(parsedTimeout) ? Math.max(0, parsedTimeout) : DEFAULT_STATUS_WAIT_TIMEOUT_MS;
  const pollIntervalMs = Math.max(100, Number(options.pollIntervalMs) || DEFAULT_STATUS_POLL_INTERVAL_MS);
  const deadline = Date.now() + timeoutMs;
  if (options.signal?.aborted) {
    throw options.signal.reason instanceof Error ? options.signal.reason : new Error("Status wait cancelled.");
  }
  const snapshotOpts = { all: Boolean(options.all) };
  let snapshot = buildSingleJobSnapshot(cwd, reference, snapshotOpts);

  while ((snapshot.job.status === "queued" || snapshot.job.status === "running") && Date.now() < deadline) {
    await abortableDelay(Math.min(pollIntervalMs, Math.max(0, deadline - Date.now())), options.signal ?? null);
    snapshot = buildSingleJobSnapshot(cwd, snapshot.job.id, snapshotOpts);
  }

  return { ...snapshot, waitTimedOut: snapshot.job.status === "queued" || snapshot.job.status === "running", timeoutMs };
}

export function findLatestResumableTaskJob(jobs) {
  return jobs.find((j) => j.jobClass === "task" && j.kind === "task" && j.resumable !== false && Boolean(j.threadId) && j.status !== "queued" && j.status !== "running") ?? null;
}

function shouldPinCodexHome(codexHome) {
  const hasExplicit = typeof process.env.CODEX_HOME === "string" && process.env.CODEX_HOME.length > 0;
  return typeof codexHome === "string" && codexHome.length > 0 && (hasExplicit || fs.existsSync(codexHome));
}

function buildBrokerEnv(request) {
  return shouldPinCodexHome(request?.brokerCodexHome)
    ? { ...process.env, CODEX_HOME: request.brokerCodexHome }
    : process.env;
}

async function resolveLatestTrackedTaskThread(cwd, options = {}) {
  const workspaceRoot = resolveWorkspaceRoot(cwd);
  const sessionId = getSessionId();
  const targetHome = resolveCodexHomeScope(options.env ?? process.env, workspaceRoot).codexHome;
  const jobs = sortJobsNewestFirst(listJobs(workspaceRoot)).filter(
    (job) => job.id !== options.excludeJobId && (!job.brokerCodexHome || job.brokerCodexHome === targetHome)
  );
  const visibleJobs = sessionId ? jobs.filter((job) => job.sessionId === sessionId) : jobs;
  const activeTask = visibleJobs.find((j) => j.jobClass === "task" && (j.status === "queued" || j.status === "running"));
  if (activeTask) throw new Error(`Task ${activeTask.id} is still running. Use /codex:status before continuing it.`);
  const trackedTask = findLatestResumableTaskJob(visibleJobs);
  return trackedTask ? { id: trackedTask.threadId } : (sessionId ? null : findLatestTaskThread(workspaceRoot, { env: options.env }));
}

function resolvePersistedReviewTarget(request) {
  const s = request.target;
  if (s?.mode === "working-tree") return { mode: "working-tree", label: s.label || "working tree diff", explicit: Boolean(s.explicit) };
  if (s?.mode === "branch" && typeof s.baseRef === "string" && s.baseRef.trim()) {
    return { mode: "branch", label: s.label || `branch diff against ${s.baseRef}`, baseRef: s.baseRef, explicit: Boolean(s.explicit) };
  }
  return resolveReviewTarget(request.cwd, { base: request.base, scope: request.scope });
}

export async function executeReviewRun(request) {
  const workspaceRoot = resolveWorkspaceRoot(request.cwd);
  const brokerEnv = buildBrokerEnv(request);
  ensureCodexAvailable(request.cwd);
  ensureGitRepository(request.cwd);

  const target = resolvePersistedReviewTarget(request);
  const focusText = request.focusText?.trim() ?? "";
  const reviewName = request.reviewName ?? "Review";
  const sandboxPolicy = resolveEffectiveSandbox(workspaceRoot, {
    requested: request.sandbox,
    write: false,
    codexHome: request.brokerCodexHome ?? null
  });

  if (reviewName === "Review") {
    const reviewTarget = validateNativeReviewRequest(target, focusText);
    const result = await runAppServerReview(workspaceRoot, {
      target: reviewTarget,
      model: request.model,
      sandbox: sandboxPolicy.sandbox,
      env: brokerEnv,
      onProgress: request.onProgress,
      signal: request.signal ?? null
    });
    const errorMessage = result.error?.message ?? (typeof result.error === "string" ? result.error : null);
    const payload = {
      review: reviewName,
      target,
      threadId: result.threadId,
      sourceThreadId: result.sourceThreadId,
      sandboxWarning: sandboxPolicy.warning ?? null,
      codex: { status: result.status, stderr: result.stderr, stdout: result.reviewText, error: errorMessage, reasoning: result.reasoningSummary }
    };
    const rendered = renderNativeReviewResult(
      { status: result.status, stdout: result.reviewText, stderr: result.stderr, errorMessage },
      { reviewLabel: reviewName, targetLabel: target.label, reasoningSummary: result.reasoningSummary, sandboxWarning: sandboxPolicy.warning ?? null }
    );
    return {
      exitStatus: result.status, turnStatus: result.turn?.status ?? null,
      threadId: result.threadId,
      turnId: result.turnId,
      resumable: false,
      payload,
      rendered,
      summary: firstMeaningfulLine(result.reviewText, firstMeaningfulLine(errorMessage || result.stderr, `${reviewName} ${result.status === 0 ? "completed" : "failed"}.`)),
      jobTitle: `Codex ${reviewName}`,
      jobClass: "review",
      targetLabel: target.label
    };
  }

  const context = collectReviewContext(request.cwd, target);
  const prompt = buildAdversarialReviewPrompt(context, focusText);
  const result = await runAppServerTurn(context.repoRoot, {
    prompt,
    model: request.model,
    sandbox: sandboxPolicy.sandbox,
    env: brokerEnv,
    outputSchema: loadReviewSchema(),
    onProgress: request.onProgress,
    signal: request.signal ?? null
  });
  const errorMessage = result.error?.message ?? (typeof result.error === "string" ? result.error : null);
  const parsed = parseStructuredOutput(result.finalMessage, {
    status: result.status,
    failureMessage: errorMessage ?? result.stderr
  });
  const shapeError = parsed.parseError ? null : validateReviewResultShape(parsed.parsed);
  const parseError = parsed.parseError || shapeError || null;
  const exitStatus = result.status === 0 && !parseError ? 0 : 1;
  const payload = {
    review: reviewName,
    target,
    threadId: result.threadId,
    sandboxWarning: sandboxPolicy.warning ?? null,
    context: { repoRoot: context.repoRoot, branch: context.branch, summary: context.summary },
    codex: { status: result.status, stderr: result.stderr, stdout: result.finalMessage, error: errorMessage, reasoning: result.reasoningSummary },
    result: parsed.parsed,
    rawOutput: parsed.rawOutput,
    parseError,
    reasoningSummary: result.reasoningSummary
  };
  return {
    exitStatus, turnStatus: result.turn?.status ?? null,
    threadId: result.threadId,
    turnId: result.turnId,
    resumable: false,
    payload,
    rendered: renderReviewResult(parsed, {
      reviewLabel: reviewName,
      targetLabel: context.target.label,
      reasoningSummary: result.reasoningSummary,
      sandboxWarning: sandboxPolicy.warning ?? null
    }),
    summary: result.status !== 0
      ? firstMeaningfulLine(errorMessage || result.stderr, `${reviewName} failed.`)
      : ((!shapeError ? parsed.parsed?.summary : null) ?? parseError ?? firstMeaningfulLine(result.finalMessage, `${reviewName} finished.`)),
    jobTitle: `Codex ${reviewName}`,
    jobClass: "review",
    targetLabel: context.target.label
  };
}

export async function executeTaskRun(request) {
  const workspaceRoot = resolveWorkspaceRoot(request.cwd);
  const brokerEnv = buildBrokerEnv(request);
  ensureCodexAvailable(request.cwd);

  const taskMetadata = buildTaskRunMetadata({
    prompt: request.prompt,
    resumeLast: request.resumeLast,
    jobKind: request.jobKind
  });
  const isEphemeral = Boolean(request.ephemeral) || taskMetadata.jobClass === "stop-gate";
  let resumeThreadId = null;
  if (request.resumeLast) {
    const latestThread = await resolveLatestTrackedTaskThread(workspaceRoot, { excludeJobId: request.jobId, env: brokerEnv });
    if (!latestThread) {
      throw new Error("No previous Codex task thread was found for this repository.");
    }
    resumeThreadId = latestThread.id;
  }
  if (!request.prompt && !resumeThreadId) {
    throw new Error("Provide a prompt, a prompt file, piped stdin, or use --resume-last.");
  }

  const sandboxPolicy = resolveEffectiveSandbox(workspaceRoot, {
    requested: request.sandbox,
    write: Boolean(request.write),
    codexHome: request.brokerCodexHome ?? null
  });

  const result = await runAppServerTurn(workspaceRoot, {
    resumeThreadId,
    prompt: request.prompt,
    defaultPrompt: resumeThreadId ? DEFAULT_CONTINUE_PROMPT : "",
    model: request.model,
    effort: request.effort,
    sandbox: sandboxPolicy.sandbox,
    env: brokerEnv,
    onProgress: request.onProgress,
    signal: request.signal ?? null,
    persistThread: !isEphemeral,
    threadName: resumeThreadId || isEphemeral ? null : buildPersistentTaskThreadName(request.prompt || DEFAULT_CONTINUE_PROMPT)
  });

  const rawOutput = typeof result.finalMessage === "string" ? result.finalMessage : "";
  const missingTaskOutput = result.status === 0 && !rawOutput.trim();
  const exitStatus = missingTaskOutput ? 1 : result.status;
  const failureMessage = exitStatus !== 0
    ? (result.error?.message ?? (result.stderr || (missingTaskOutput ? "Codex did not return a final message." : "")))
    : "";
  const rendered = renderTaskResult({ rawOutput, failureMessage, reasoningSummary: result.reasoningSummary, sandboxWarning: sandboxPolicy.warning ?? null });
  return {
    exitStatus, turnStatus: result.turn?.status ?? null,
    threadId: isEphemeral ? null : result.threadId,
    turnId: result.turnId,
    resumable: !isEphemeral && Boolean(result.threadId),
    payload: {
      status: exitStatus,
      threadId: result.threadId,
      sandbox: sandboxPolicy.sandbox,
      sandboxWarning: sandboxPolicy.warning ?? null,
      rawOutput,
      errorMessage: failureMessage || null,
      touchedFiles: result.touchedFiles,
      reasoningSummary: result.reasoningSummary
    },
    rendered,
    summary: firstMeaningfulLine(rawOutput, firstMeaningfulLine(failureMessage, `${taskMetadata.title} finished.`)),
    jobTitle: taskMetadata.title,
    jobClass: taskMetadata.jobClass,
    write: Boolean(request.write)
  };
}
