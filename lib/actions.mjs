import path from "node:path";
import process from "node:process";

import { resolveCodexHomeScope } from "./broker-lifecycle.mjs";

import {
  buildPersistentTaskThreadName,
  buildTransferThreadName,
  getCodexAuthStatus,
  getCodexAvailability,
  getSessionRuntimeStatus,
  importExternalAgentSession,
  runAppServerTurn
} from "./codex.mjs";
import { resolveReviewTarget } from "./git.mjs";
import { executeCancelJob } from "./job-cancel.mjs";
import {
  buildSingleJobSnapshot,
  buildStatusSnapshot,
  readStoredJob,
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
import { binaryAvailable } from "./process.mjs";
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
import { claimQueuedJob, getConfig, listJobs, setConfig, updateState } from "./state.mjs";
import { runTrackedJob } from "./tracked-jobs.mjs";
import { extractAgyConversationForTransfer, resolveTransferSource } from "./transcript.mjs";
import { resolveWorkspaceRoot } from "./workspace.mjs";

function resolveCwd(cwd) {
  return cwd ? path.resolve(process.cwd(), cwd) : process.cwd();
}

function resolveSetupSandbox(configured, write, codexHome = null) {
  try {
    return resolveSandboxPolicy({ configured, env: process.env, write, codexHome });
  } catch (error) {
    return { sandbox: null, source: "blocked", warning: null, error: error instanceof Error ? error.message : String(error) };
  }
}

export async function actionSetup({ cwd, enableReviewGate = false, disableReviewGate = false, sandboxMode = null, signal = null } = {}) {
  if (signal?.aborted) {
    throw signal.reason instanceof Error ? signal.reason : new Error("Codex setup cancelled.");
  }
  if (enableReviewGate && disableReviewGate) {
    throw new Error("Choose either --enable-review-gate or --disable-review-gate.");
  }
  const effectiveCwd = resolveCwd(cwd);
  const workspaceRoot = resolveWorkspaceRoot(effectiveCwd);
  const actionsTaken = [];
  const configPatch = {};

  if (enableReviewGate) {
    configPatch.stopReviewGate = true;
    actionsTaken.push(`Enabled the stop-time review gate for ${workspaceRoot}.`);
  } else if (disableReviewGate) {
    configPatch.stopReviewGate = false;
    actionsTaken.push(`Disabled the stop-time review gate for ${workspaceRoot}.`);
  }

  if (sandboxMode != null) {
    const normalizedMode = String(sandboxMode).trim();
    if (!isValidSandboxMode(normalizedMode)) {
      throw new Error(`Unsupported sandbox mode "${sandboxMode}". Use one of: ${SANDBOX_MODES.join(", ")}.`);
    }
    configPatch.sandboxMode = normalizedMode;
    actionsTaken.push(`Set sandboxMode to "${normalizedMode}" for ${workspaceRoot}.`);
  }

  if (Object.keys(configPatch).length > 0) {
    updateState(workspaceRoot, (state) => {
      state.config = { ...state.config, ...configPatch };
    });
  }

  const nodeStatus = binaryAvailable("node", ["--version"], { cwd: effectiveCwd });
  const npmStatus = binaryAvailable("npm", ["--version"], { cwd: effectiveCwd });
  const codexStatus = getCodexAvailability(workspaceRoot);
  const authStatus = await getCodexAuthStatus(workspaceRoot, { signal });
  const config = getConfig(workspaceRoot);

  const setupCodexHome = resolveCodexHomeScope(process.env, workspaceRoot).codexHome;
  const sandbox = resolveSetupSandbox(config.sandboxMode, false, setupCodexHome);
  const writeSandbox = resolveSetupSandbox(config.sandboxMode, true, setupCodexHome);

  const nextSteps = [];
  if (!codexStatus.available) {
    nextSteps.push("Install Codex with `npm install -g @openai/codex`.");
  }
  if (codexStatus.available && !authStatus.loggedIn && authStatus.requiresOpenaiAuth) {
    nextSteps.push("Run `codex login` (or `codex login --device-auth` / `codex login --with-api-key`).");
  }
  if (sandbox.error) {
    nextSteps.push(sandbox.error);
  } else if (writeSandbox.error) {
    nextSteps.push(writeSandbox.error);
  }
  if (!config.stopReviewGate) {
    nextSteps.push("Optional: run `/codex:setup --enable-review-gate` to require a fresh review before stop.");
  }

  const payload = {
    ready: nodeStatus.available && codexStatus.available && authStatus.loggedIn && !sandbox.error && !writeSandbox.error,
    node: nodeStatus,
    npm: npmStatus,
    codex: codexStatus,
    auth: authStatus,
    sandboxMode: config.sandboxMode,
    sandbox,
    writeSandbox,
    sessionRuntime: getSessionRuntimeStatus(process.env, workspaceRoot),
    reviewGateEnabled: Boolean(config.stopReviewGate),
    actionsTaken,
    nextSteps
  };

  return { payload, rendered: renderSetupReport(payload), exitStatus: 0 };
}

async function runReviewAction({
  cwd,
  base,
  scope,
  model,
  sandbox,
  focusText = "",
  background = false,
  onProgress = null,
  signal = null,
  reviewName
}) {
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
    executionMode: background ? "background" : "foreground",
    summary: metadata.summary
  });

  const request = {
    cwd: effectiveCwd,
    base: base ?? null,
    scope: scope ?? "auto",
    target,
    model: normalizedModel,
    sandbox: sandbox ?? null,
    focusText: normalizedFocus,
    reviewName,
    jobId: job.id,
    brokerCodexHome: job.brokerCodexHome ?? null
  };

  if (background) {
    ensureCodexAvailable(effectiveCwd);
    resolveEffectiveSandbox(workspaceRoot, { requested: sandbox, write: false, codexHome: job.brokerCodexHome ?? null });
    const payload = await enqueueBackgroundJob(effectiveCwd, job, request);
    return { payload, rendered: renderQueuedJobLaunch(payload), exitStatus: 0 };
  }

  const { logFile, progress } = createTrackedProgress(job, { onProgress });
  const execution = await runTrackedJob(
    job,
    () => executeReviewRun({ ...request, onProgress: progress, signal }),
    { logFile, executionMode: "foreground" }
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
  ephemeral = false,
  jobKind = "task",
  onProgress = null,
  signal = null
} = {}) {
  if (typeof write !== "boolean") {
    throw new Error(`Invalid "write" option: expected boolean, got ${typeof write}.`);
  }
  const writeEnabled = write === true;
  const effectiveCwd = resolveCwd(cwd);
  const workspaceRoot = resolveWorkspaceRoot(effectiveCwd);
  const normalizedModel = normalizeRequestedModel(model);
  const normalizedEffort = normalizeReasoningEffort(effort);
  const resumeLast = Boolean(resume);
  if (resumeLast && fresh) {
    throw new Error("Choose either --resume/--resume-last or --fresh.");
  }

  const taskMetadata = buildTaskRunMetadata({ prompt, resumeLast, jobKind });
  const isEphemeral = Boolean(ephemeral) || taskMetadata.jobClass === "stop-gate";
  const job = createCompanionJob({
    prefix: taskMetadata.jobClass === "stop-gate" ? "gate" : "task",
    kind: taskMetadata.kind,
    title: taskMetadata.title,
    workspaceRoot,
    jobClass: taskMetadata.jobClass,
    executionMode: background ? "background" : "foreground",
    resumable: !isEphemeral && taskMetadata.jobClass === "task" && taskMetadata.kind === "task",
    summary: taskMetadata.summary,
    write: writeEnabled
  });

  const request = {
    cwd: effectiveCwd,
    model: normalizedModel,
    effort: normalizedEffort,
    prompt,
    write: writeEnabled,
    resumeLast,
    sandbox: sandbox ?? null,
    ephemeral: Boolean(ephemeral) || taskMetadata.jobClass === "stop-gate",
    jobKind: taskMetadata.kind,
    jobId: job.id,
    brokerCodexHome: job.brokerCodexHome ?? null
  };

  if (background) {
    ensureCodexAvailable(effectiveCwd);
    if (!prompt && !resumeLast) {
      throw new Error("Provide a prompt, a prompt file, piped stdin, or use --resume-last.");
    }
    resolveEffectiveSandbox(workspaceRoot, { requested: sandbox, write: writeEnabled, codexHome: job.brokerCodexHome ?? null });
    const payload = await enqueueBackgroundJob(effectiveCwd, job, request);
    return { payload, rendered: renderQueuedJobLaunch(payload), exitStatus: 0 };
  }

  const { logFile, progress } = createTrackedProgress(job, { onProgress });
  const execution = await runTrackedJob(job, () => executeTaskRun({ ...request, onProgress: progress, signal }), {
    logFile,
    executionMode: "foreground"
  });
  return { payload: execution.payload, rendered: execution.rendered, exitStatus: execution.exitStatus };
}

export async function actionStatus({ cwd, jobId = "", all = false, wait = false, timeoutMs, pollIntervalMs, signal = null } = {}) {
  const effectiveCwd = resolveCwd(cwd);
  const reference = String(jobId ?? "").trim();
  if (reference) {
    const allJobs = Boolean(all);
    const snapshot = wait
      ? await waitForSingleJobSnapshot(effectiveCwd, reference, { timeoutMs, pollIntervalMs, signal, all: allJobs })
      : buildSingleJobSnapshot(effectiveCwd, reference, { all: allJobs });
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

export async function actionCancel({ cwd, jobId = "", interruptFn, verifyWorkerFn, terminateFn } = {}) {
  const { nextJob, payload } = await executeCancelJob({
    cwd: resolveCwd(cwd),
    jobId,
    interruptFn,
    verifyWorkerFn,
    terminateFn
  });
  return { payload, rendered: renderCancelReport(nextJob), exitStatus: 0 };
}

export async function actionTransfer({ cwd, source = null, signal = null } = {}) {
  const effectiveCwd = resolveCwd(cwd);
  const workspaceRoot = resolveWorkspaceRoot(effectiveCwd);
  const sessionContext = resolveSessionContext(workspaceRoot);
  const resolved = resolveTransferSource(effectiveCwd, { source, sessionContext });

  if (resolved.kind === "claude") {
    const result = await importExternalAgentSession(effectiveCwd, { sourcePath: resolved.path, signal });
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
  if (!Array.isArray(extracted.turns) || extracted.turns.length === 0 || !extracted.text.trim()) {
    throw new Error(
      `No usable conversation turns found in "${resolved.path}". Ensure the file is a non-empty Antigravity JSONL transcript containing USER_INPUT or PLANNER_RESPONSE entries, or pass a valid --source <path-to-transcript-jsonl>.`
    );
  }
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
    signal,
    threadName: buildTransferThreadName(firstGoal)
  });

  const errorMessage =
    result.error?.message ??
    (typeof result.error === "string" ? result.error : null) ??
    (result.stderr || null);
  const transferError = result.status === 0 ? null : errorMessage || "Codex transfer seed turn failed.";
  const payload = {
    status: result.status,
    threadId: result.threadId,
    resumeCommand: result.threadId ? `codex resume ${result.threadId}` : null,
    sourcePath: resolved.path,
    sourceKind: "agy",
    touchedFiles: extracted.touchedFiles,
    summary: result.finalMessage || "",
    error: transferError
  };
  return { payload, rendered: renderTransferResult(payload), exitStatus: result.status };
}

export function actionTaskResumeCandidate({ cwd } = {}) {
  const effectiveCwd = resolveCwd(cwd);
  const workspaceRoot = resolveWorkspaceRoot(effectiveCwd);
  const sessionId = getSessionId();
  const targetHome = resolveCodexHomeScope(process.env, workspaceRoot).codexHome;
  const sorted = sortJobsNewestFirst(listJobs(workspaceRoot)).filter(
    (job) => !job.brokerCodexHome || job.brokerCodexHome === targetHome
  );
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
  const claimed = claimQueuedJob(workspaceRoot, jobId, { workerPid: process.pid, pid: process.pid });
  if (!claimed) {
    const existing = readStoredJob(workspaceRoot, jobId);
    if (!existing) {
      throw new Error(`No stored job found for ${jobId}.`);
    }
    return { skipped: true, reason: `status-is-${existing.status}`, jobId };
  }
  const request = claimed.request;
  if (!request || typeof request !== "object") {
    throw new Error(`Stored job ${jobId} is missing its request payload.`);
  }

  const { logFile, progress } = createTrackedProgress(
    { ...claimed, workspaceRoot },
    { logFile: claimed.logFile ?? null }
  );
  const isReview = claimed.kind === "review" || claimed.kind === "adversarial-review" || claimed.jobClass === "review";
  return runTrackedJob(
    { ...claimed, workspaceRoot, logFile, executionMode: "background" },
    () => (isReview ? executeReviewRun({ ...request, onProgress: progress }) : executeTaskRun({ ...request, onProgress: progress })),
    { logFile, executionMode: "background", alreadyClaimed: true }
  );
}
