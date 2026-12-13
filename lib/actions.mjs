import path from "node:path";
import process from "node:process";

import {
  buildPersistentTaskThreadName,
  getCodexAuthStatus,
  getCodexAvailability,
  getSessionRuntimeStatus,
  importExternalAgentSession,
  interruptAppServerTurn,
  runAppServerTurn
} from "./codex.mjs";
import { resolveReviewTarget } from "./git.mjs";
import {
  buildSingleJobSnapshot,
  buildStatusSnapshot,
  readStoredJob,
  resolveCancelableJob,
  resolveResultJob,
  sortJobsNewestFirst
} from "./job-control.mjs";
import {
  buildReviewJobMetadata,
  buildTaskRunMetadata,
  createCompanionJob,
  createTrackedProgress,
  enqueueBackgroundJob,
  ensureCodexAvailable,
  executeReviewRun,
  executeTaskRun,
  findLatestResumableTaskJob,
  normalizeReasoningEffort,
  normalizeRequestedModel,
  resolveEffectiveSandbox,
  validateNativeReviewRequest,
  waitForSingleJobSnapshot
} from "./job-runner.mjs";
import { binaryAvailable, terminateProcessTree } from "./process.mjs";
import {
  renderCancelReport,
  renderJobStatusReport,
  renderQueuedJobLaunch,
  renderSetupReport,
  renderStatusReport,
  renderStoredJobResult,
  renderTransferResult
} from "./render.mjs";
import { isValidSandboxMode, resolveSandboxPolicy, SANDBOX_MODES } from "./sandbox.mjs";
import { getSessionId, resolveSessionContext } from "./session-context.mjs";
import { getConfig, listJobs, setConfig, upsertJob, writeJobFile } from "./state.mjs";
import { appendLogLine, nowIso, runTrackedJob } from "./tracked-jobs.mjs";
import { extractAgyConversationForTransfer, resolveTransferSource } from "./transcript.mjs";
import { resolveWorkspaceRoot } from "./workspace.mjs";

function resolveCwd(cwd) {
  return cwd ? path.resolve(process.cwd(), cwd) : process.cwd();
}

export async function actionSetup({ cwd, enableReviewGate = false, disableReviewGate = false, sandboxMode = null } = {}) {
  if (enableReviewGate && disableReviewGate) {
    throw new Error("Choose either --enable-review-gate or --disable-review-gate.");
  }
  const effectiveCwd = resolveCwd(cwd);
  const workspaceRoot = resolveWorkspaceRoot(effectiveCwd);
  const actionsTaken = [];

  if (enableReviewGate) {
    setConfig(workspaceRoot, "stopReviewGate", true);
    actionsTaken.push(`Enabled the stop-time review gate for ${workspaceRoot}.`);
  } else if (disableReviewGate) {
    setConfig(workspaceRoot, "stopReviewGate", false);
    actionsTaken.push(`Disabled the stop-time review gate for ${workspaceRoot}.`);
  }

  if (sandboxMode != null) {
    const normalizedMode = String(sandboxMode).trim();
    if (!isValidSandboxMode(normalizedMode)) {
      throw new Error(`Unsupported sandbox mode "${sandboxMode}". Use one of: ${SANDBOX_MODES.join(", ")}.`);
    }
    setConfig(workspaceRoot, "sandboxMode", normalizedMode);
    actionsTaken.push(`Set sandboxMode to "${normalizedMode}" for ${workspaceRoot}.`);
  }

  const nodeStatus = binaryAvailable("node", ["--version"], { cwd: effectiveCwd });
  const npmStatus = binaryAvailable("npm", ["--version"], { cwd: effectiveCwd });
  const codexStatus = getCodexAvailability(effectiveCwd);
  const authStatus = await getCodexAuthStatus(effectiveCwd);
  const config = getConfig(workspaceRoot);

  let sandbox;
  try {
    sandbox = resolveSandboxPolicy({ configured: config.sandboxMode, env: process.env, write: false });
  } catch (error) {
    sandbox = {
      sandbox: null,
      source: "blocked",
      warning: null,
      error: error instanceof Error ? error.message : String(error)
    };
  }

  const nextSteps = [];
  if (!codexStatus.available) {
    nextSteps.push("Install Codex with `npm install -g @openai/codex`.");
  }
  if (codexStatus.available && !authStatus.loggedIn && authStatus.requiresOpenaiAuth) {
    nextSteps.push("Run `codex login` (or `codex login --device-auth` / `codex login --with-api-key`).");
  }
  if (sandbox.error) {
    nextSteps.push(sandbox.error);
  }
  if (!config.stopReviewGate) {
    nextSteps.push("Optional: run `/codex:setup --enable-review-gate` to require a fresh review before stop.");
  }

  const payload = {
    ready: nodeStatus.available && codexStatus.available && authStatus.loggedIn && !sandbox.error,
    node: nodeStatus,
    npm: npmStatus,
    codex: codexStatus,
    auth: authStatus,
    sandbox,
    sessionRuntime: getSessionRuntimeStatus(process.env, workspaceRoot),
    reviewGateEnabled: Boolean(config.stopReviewGate),
    actionsTaken,
    nextSteps
  };

  return { payload, rendered: renderSetupReport(payload), exitStatus: 0 };
}

async function runReviewAction({ cwd, base, scope, model, sandbox, focusText = "", background = false, onProgress = null, reviewName }) {
  const effectiveCwd = resolveCwd(cwd);
  const workspaceRoot = resolveWorkspaceRoot(effectiveCwd);
  const normalizedModel = normalizeRequestedModel(model);
  const normalizedFocus = String(focusText ?? "").trim();
  const target = resolveReviewTarget(effectiveCwd, { base, scope });
  if (reviewName === "Review") {
    validateNativeReviewRequest(target, normalizedFocus);
  }
  const metadata = buildReviewJobMetadata(reviewName, target);
  const job = createCompanionJob({
    prefix: "review",
    kind: metadata.kind,
    title: metadata.title,
    workspaceRoot,
    jobClass: "review",
    summary: metadata.summary
  });

  const request = {
    cwd: effectiveCwd,
    base: base ?? null,
    scope: scope ?? "auto",
    model: normalizedModel,
    sandbox: sandbox ?? null,
    focusText: normalizedFocus,
    reviewName,
    jobId: job.id
  };

  if (background) {
    ensureCodexAvailable(effectiveCwd);
    resolveEffectiveSandbox(workspaceRoot, { requested: sandbox, write: false });
    const payload = enqueueBackgroundJob(effectiveCwd, job, request);
    return { payload, rendered: renderQueuedJobLaunch(payload), exitStatus: 0 };
  }

  const { logFile, progress } = createTrackedProgress(job, { onProgress });
  const execution = await runTrackedJob(
    job,
    () => executeReviewRun({ ...request, onProgress: progress }),
    { logFile }
  );
  return { payload: execution.payload, rendered: execution.rendered, exitStatus: execution.exitStatus };
}

export async function actionReview(options = {}) {
  return runReviewAction({ ...options, reviewName: "Review" });
}

export async function actionAdversarialReview(options = {}) {
  return runReviewAction({ ...options, reviewName: "Adversarial Review" });
}

export async function actionTask({
  cwd,
  prompt = "",
  write = false,
  resume = false,
  fresh = false,
  model = null,
  effort = null,
  sandbox = null,
  background = false,
  onProgress = null
} = {}) {
  const effectiveCwd = resolveCwd(cwd);
  const workspaceRoot = resolveWorkspaceRoot(effectiveCwd);
  const normalizedModel = normalizeRequestedModel(model);
  const normalizedEffort = normalizeReasoningEffort(effort);
  const resumeLast = Boolean(resume);
  if (resumeLast && fresh) {
    throw new Error("Choose either --resume/--resume-last or --fresh.");
  }

  const taskMetadata = buildTaskRunMetadata({ prompt, resumeLast });
  const job = createCompanionJob({
    prefix: "task",
    kind: "task",
    title: taskMetadata.title,
    workspaceRoot,
    jobClass: "task",
    summary: taskMetadata.summary,
    write: Boolean(write)
  });

  const request = {
    cwd: effectiveCwd,
    model: normalizedModel,
    effort: normalizedEffort,
    prompt,
    write: Boolean(write),
    resumeLast,
    sandbox: sandbox ?? null,
    jobId: job.id
  };

  if (background) {
    ensureCodexAvailable(effectiveCwd);
    if (!prompt && !resumeLast) {
      throw new Error("Provide a prompt, a prompt file, piped stdin, or use --resume-last.");
    }
    resolveEffectiveSandbox(workspaceRoot, { requested: sandbox, write: Boolean(write) });
    const payload = enqueueBackgroundJob(effectiveCwd, job, request);
    return { payload, rendered: renderQueuedJobLaunch(payload), exitStatus: 0 };
  }

  const { logFile, progress } = createTrackedProgress(job, { onProgress });
  const execution = await runTrackedJob(job, () => executeTaskRun({ ...request, onProgress: progress }), { logFile });
  return { payload: execution.payload, rendered: execution.rendered, exitStatus: execution.exitStatus };
}

export async function actionStatus({ cwd, jobId = "", all = false, wait = false, timeoutMs, pollIntervalMs } = {}) {
  const effectiveCwd = resolveCwd(cwd);
  const reference = String(jobId ?? "").trim();
  if (reference) {
    const snapshot = wait
      ? await waitForSingleJobSnapshot(effectiveCwd, reference, { timeoutMs, pollIntervalMs })
      : buildSingleJobSnapshot(effectiveCwd, reference);
    return { payload: snapshot, rendered: renderJobStatusReport(snapshot.job), exitStatus: 0 };
  }
  if (wait) {
    throw new Error("`status --wait` requires a job id.");
  }
  const report = buildStatusSnapshot(effectiveCwd, { all: Boolean(all) });
  return { payload: report, rendered: renderStatusReport(report), exitStatus: 0 };
}

export function actionResult({ cwd, jobId = "" } = {}) {
  const effectiveCwd = resolveCwd(cwd);
  const { workspaceRoot, job } = resolveResultJob(effectiveCwd, String(jobId ?? "").trim());
  const storedJob = readStoredJob(workspaceRoot, job.id);
  const payload = { job, storedJob };
  return { payload, rendered: renderStoredJobResult(job, storedJob), exitStatus: 0 };
}

export async function actionCancel({ cwd, jobId = "" } = {}) {
  const effectiveCwd = resolveCwd(cwd);
  const { workspaceRoot, job } = resolveCancelableJob(effectiveCwd, String(jobId ?? "").trim(), { env: process.env });
  const existing = readStoredJob(workspaceRoot, job.id) ?? {};
  const threadId = existing.threadId ?? job.threadId ?? null;
  const turnId = existing.turnId ?? job.turnId ?? null;

  const interrupt = await interruptAppServerTurn(effectiveCwd, { threadId, turnId });
  if (interrupt.attempted) {
    appendLogLine(
      job.logFile,
      interrupt.interrupted
        ? `Requested Codex turn interrupt for ${turnId} on ${threadId}.`
        : `Codex turn interrupt failed${interrupt.detail ? `: ${interrupt.detail}` : "."}`
    );
  }

  terminateProcessTree(job.pid ?? Number.NaN);
  appendLogLine(job.logFile, "Cancelled by user.");

  const completedAt = nowIso();
  const nextJob = {
    ...job,
    status: "cancelled",
    phase: "cancelled",
    pid: null,
    completedAt,
    errorMessage: "Cancelled by user."
  };

  writeJobFile(workspaceRoot, job.id, { ...existing, ...nextJob, cancelledAt: completedAt });
  upsertJob(workspaceRoot, {
    id: job.id,
    status: "cancelled",
    phase: "cancelled",
    pid: null,
    errorMessage: "Cancelled by user.",
    completedAt
  });

  const payload = {
    jobId: job.id,
    status: "cancelled",
    title: job.title,
    turnInterruptAttempted: interrupt.attempted,
    turnInterrupted: interrupt.interrupted
  };
  return { payload, rendered: renderCancelReport(nextJob), exitStatus: 0 };
}

export async function actionTransfer({ cwd, source = null } = {}) {
  const effectiveCwd = resolveCwd(cwd);
  const workspaceRoot = resolveWorkspaceRoot(effectiveCwd);
  const sessionContext = resolveSessionContext(workspaceRoot);
  const resolved = resolveTransferSource(effectiveCwd, { source, sessionContext });

  if (resolved.kind === "claude") {
    const result = await importExternalAgentSession(effectiveCwd, { sourcePath: resolved.path });
    const payload = {
      threadId: result.threadId,
      resumeCommand: `codex resume ${result.threadId}`,
      sourcePath: resolved.path,
      sourceKind: "claude",
      sessionId: path.basename(resolved.path, ".jsonl")
    };
    return { payload, rendered: renderTransferResult(payload), exitStatus: 0 };
  }

  const extracted = extractAgyConversationForTransfer(resolved.path);
  const sandboxPolicy = resolveEffectiveSandbox(workspaceRoot, { write: false });
  const seedPrompt = [
    "You are receiving a transferred Antigravity session to continue in Codex.",
    "Acknowledge the context concisely in 2-3 sentences and identify the next concrete step without making edits yet.",
    "",
    extracted.text
  ].join("\n");

  const firstGoal = extracted.turns[0]?.text ?? "Antigravity Session Transfer";
  const result = await runAppServerTurn(workspaceRoot, {
    prompt: seedPrompt,
    sandbox: sandboxPolicy.sandbox,
    persistThread: true,
    threadName: buildPersistentTaskThreadName(firstGoal)
  });

  const payload = {
    threadId: result.threadId,
    resumeCommand: `codex resume ${result.threadId}`,
    sourcePath: resolved.path,
    sourceKind: "agy",
    touchedFiles: extracted.touchedFiles,
    summary: result.finalMessage || ""
  };
  return { payload, rendered: renderTransferResult(payload), exitStatus: result.status };
}

export function actionTaskResumeCandidate({ cwd } = {}) {
  const effectiveCwd = resolveCwd(cwd);
  const workspaceRoot = resolveWorkspaceRoot(effectiveCwd);
  const sessionId = getSessionId();
  const sorted = sortJobsNewestFirst(listJobs(workspaceRoot));
  const jobs = sessionId ? sorted.filter((job) => job.sessionId === sessionId) : sorted;
  const candidate = findLatestResumableTaskJob(jobs);

  const payload = {
    available: Boolean(candidate),
    sessionId,
    candidate:
      candidate == null
        ? null
        : {
            id: candidate.id,
            status: candidate.status,
            title: candidate.title ?? null,
            summary: candidate.summary ?? null,
            threadId: candidate.threadId,
            completedAt: candidate.completedAt ?? null,
            updatedAt: candidate.updatedAt ?? null
          }
  };

  const rendered = candidate
    ? `Resumable task found: ${candidate.id} (${candidate.status}).\n`
    : "No resumable task found for this session.\n";
  return { payload, rendered, exitStatus: 0 };
}

export async function actionRunWorker({ cwd, jobId } = {}) {
  if (!jobId) {
    throw new Error("Missing required --job-id for task-worker.");
  }
  const effectiveCwd = resolveCwd(cwd);
  const workspaceRoot = resolveWorkspaceRoot(effectiveCwd);
  const storedJob = readStoredJob(workspaceRoot, jobId);
  if (!storedJob) {
    throw new Error(`No stored job found for ${jobId}.`);
  }
  const request = storedJob.request;
  if (!request || typeof request !== "object") {
    throw new Error(`Stored job ${jobId} is missing its request payload.`);
  }

  const { logFile, progress } = createTrackedProgress(
    { ...storedJob, workspaceRoot },
    { logFile: storedJob.logFile ?? null }
  );
  const isReview = storedJob.kind === "review" || storedJob.kind === "adversarial-review" || storedJob.jobClass === "review";
  return runTrackedJob(
    { ...storedJob, workspaceRoot, logFile },
    () => (isReview ? executeReviewRun({ ...request, onProgress: progress }) : executeTaskRun({ ...request, onProgress: progress })),
    { logFile }
  );
}
