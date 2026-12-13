import {
  collectTouchedFiles,
  describeCompletedItem,
  describeStartedItem,
  extractReasoningSections,
  labelForThread,
  mergeReasoningSections,
  shorten
} from "./codex-items.mjs";

export { collectTouchedFiles, describeCompletedItem, describeStartedItem, extractReasoningSections };

function extractThreadId(message) {
  return message?.params?.threadId ?? null;
}

function extractTurnId(message) {
  if (message?.params?.turnId) {
    return message.params.turnId;
  }
  return message?.params?.turn?.id ?? null;
}

function emitProgress(onProgress, message, phase = null, extra = {}) {
  if (!onProgress || !message) {
    return;
  }
  if (!phase && Object.keys(extra).length === 0) {
    onProgress(message);
    return;
  }
  onProgress({ message, phase, ...extra });
}

function emitLogEvent(onProgress, options = {}) {
  if (!onProgress) {
    return;
  }
  onProgress({
    message: options.message ?? "",
    phase: options.phase ?? null,
    stderrMessage: options.stderrMessage ?? null,
    logTitle: options.logTitle ?? null,
    logBody: options.logBody ?? null
  });
}

function registerThread(state, threadId, options = {}) {
  if (!threadId) {
    return;
  }
  state.threadIds.add(threadId);
  const label =
    options.threadName ??
    options.name ??
    options.agentNickname ??
    options.agentRole ??
    state.threadLabels.get(threadId) ??
    null;
  if (label) {
    state.threadLabels.set(threadId, label);
  }
}

export function createTurnCaptureState(threadId, options = {}) {
  let resolveCompletion;
  let rejectCompletion;
  const completion = new Promise((resolve, reject) => {
    resolveCompletion = resolve;
    rejectCompletion = reject;
  });

  return {
    threadId,
    rootThreadId: threadId,
    threadIds: new Set([threadId]),
    threadTurnIds: new Map(),
    threadLabels: new Map(),
    turnId: null,
    bufferedNotifications: [],
    completion,
    resolveCompletion,
    rejectCompletion,
    finalTurn: null,
    completed: false,
    finalAnswerMessage: "",
    lastUnphasedAgentMessage: "",
    lastAgentMessage: "",
    reviewText: "",
    reasoningSummary: [],
    error: null,
    lastTransientError: null,
    messages: [],
    fileChanges: [],
    commandExecutions: [],
    onProgress: options.onProgress ?? null
  };
}

function completeTurn(state, turn = null) {
  if (state.completed) {
    return;
  }

  state.completed = true;

  if (turn && typeof turn === "object") {
    state.finalTurn = turn;
    if (!state.turnId && turn.id) {
      state.turnId = turn.id;
    }
    if (turn.error) {
      state.error = turn.error;
    } else if (!state.error && turn.status === "failed" && state.lastTransientError) {
      state.error = state.lastTransientError;
    }
  } else if (!state.finalTurn) {
    state.finalTurn = { id: state.turnId ?? "unknown-turn", status: "unknown" };
  }

  state.resolveCompletion(state);
}

function belongsToTurn(state, message) {
  const messageThreadId = extractThreadId(message);
  if (!messageThreadId || !state.threadIds.has(messageThreadId)) {
    return false;
  }
  const trackedTurnId = state.threadTurnIds.get(messageThreadId) ?? null;
  const messageTurnId = extractTurnId(message);
  return trackedTurnId === null || messageTurnId === null || messageTurnId === trackedTurnId;
}

function recordItem(state, item, lifecycle, threadId = null) {
  if (item.type === "collabAgentToolCall") {
    for (const receiverThreadId of item.receiverThreadIds ?? []) {
      registerThread(state, receiverThreadId);
    }
  }

  if (item.type === "agentMessage") {
    state.messages.push({ lifecycle, phase: item.phase ?? null, text: item.text ?? "" });
    if (item.text) {
      if (lifecycle === "completed" && (!threadId || threadId === state.threadId)) {
        if (item.phase === "final_answer") {
          state.finalAnswerMessage = item.text;
        } else if (!item.phase) {
          state.lastUnphasedAgentMessage = item.text;
        }
        state.lastAgentMessage = state.finalAnswerMessage || state.lastUnphasedAgentMessage;
      }
      if (lifecycle === "completed") {
        const sourceLabel = labelForThread(state, threadId);
        emitLogEvent(state.onProgress, {
          message: sourceLabel
            ? `Subagent ${sourceLabel}: ${shorten(item.text, 96)}`
            : `Assistant message captured: ${shorten(item.text, 96)}`,
          stderrMessage: null,
          phase: item.phase === "final_answer" ? "finalizing" : null,
          logTitle: sourceLabel ? `Subagent ${sourceLabel} message` : "Assistant message",
          logBody: item.text
        });
      }
    }
    return;
  }

  if (item.type === "exitedReviewMode") {
    state.reviewText = item.review ?? "";
    if (lifecycle === "completed" && item.review) {
      emitLogEvent(state.onProgress, {
        message: "Review output captured.",
        stderrMessage: null,
        phase: "finalizing",
        logTitle: "Review output",
        logBody: item.review
      });
    }
    return;
  }

  if (item.type === "reasoning" && lifecycle === "completed") {
    const nextSections = extractReasoningSections(item.summary);
    state.reasoningSummary = mergeReasoningSections(state.reasoningSummary, nextSections);
    if (nextSections.length > 0) {
      const sourceLabel = labelForThread(state, threadId);
      emitLogEvent(state.onProgress, {
        message: sourceLabel
          ? `Subagent ${sourceLabel} reasoning: ${shorten(nextSections[0], 96)}`
          : `Reasoning summary captured: ${shorten(nextSections[0], 96)}`,
        stderrMessage: null,
        logTitle: sourceLabel ? `Subagent ${sourceLabel} reasoning summary` : "Reasoning summary",
        logBody: nextSections.map((section) => `- ${section}`).join("\n")
      });
    }
    return;
  }

  if (item.type === "fileChange" && lifecycle === "completed") {
    state.fileChanges.push(item);
    return;
  }

  if (item.type === "commandExecution" && lifecycle === "completed") {
    state.commandExecutions.push(item);
  }
}

export function applyTurnNotification(state, message) {
  switch (message.method) {
    case "thread/started":
      registerThread(state, message.params.thread.id, {
        threadName: message.params.thread.name,
        name: message.params.thread.name,
        agentNickname: message.params.thread.agentNickname,
        agentRole: message.params.thread.agentRole
      });
      break;
    case "thread/name/updated":
      registerThread(state, message.params.threadId, { threadName: message.params.threadName ?? null });
      break;
    case "turn/started":
      registerThread(state, message.params.threadId);
      state.threadTurnIds.set(message.params.threadId, message.params.turn.id);
      emitProgress(
        state.onProgress,
        `Turn started (${message.params.turn.id}).`,
        "starting",
        (message.params.threadId ?? null) === state.threadId
          ? { threadId: message.params.threadId ?? null, turnId: message.params.turn.id ?? null }
          : {}
      );
      break;
    case "item/started": {
      recordItem(state, message.params.item, "started", message.params.threadId ?? null);
      const update = describeStartedItem(state, message.params.item);
      emitProgress(state.onProgress, update?.message, update?.phase ?? null);
      break;
    }
    case "item/completed": {
      recordItem(state, message.params.item, "completed", message.params.threadId ?? null);
      const update = describeCompletedItem(state, message.params.item);
      emitProgress(state.onProgress, update?.message, update?.phase ?? null);
      break;
    }
    case "error": {
      const error = message.params?.error ?? null;
      const willRetry = Boolean(message.params?.willRetry || error?.willRetry);
      const detail = error?.message || "Unknown Codex error";
      if (willRetry) {
        state.lastTransientError = error;
        emitProgress(state.onProgress, `Codex transient error (retrying): ${detail}`, null);
      } else {
        state.error = error;
        emitProgress(state.onProgress, `Codex error: ${detail}`, "failed");
      }
      break;
    }
    case "turn/completed":
      if ((message.params.threadId ?? null) !== state.threadId) {
        break;
      }
      {
        const status = message.params?.turn?.status ?? "unknown";
        emitProgress(state.onProgress, `Turn ${status}.`, "finalizing");
        completeTurn(state, message.params?.turn ?? null);
      }
      break;
    default:
      break;
  }
}

function toReasonError(reason, fallback) {
  if (reason instanceof Error) {
    return reason;
  }
  if (typeof reason === "string" && reason.trim()) {
    return new Error(reason.trim());
  }
  return new Error(fallback);
}

export async function captureTurn(client, threadId, startRequest, options = {}) {
  const state = createTurnCaptureState(threadId, options);
  void state.completion.catch(() => {});
  const previousHandler = client.notificationHandler;
  const signal = options.signal ?? null;
  const interruptTimeoutMs =
    Number.isFinite(options.interruptTimeoutMs) && options.interruptTimeoutMs > 0
      ? Math.floor(options.interruptTimeoutMs)
      : 2000;
  let turnTimer = null;
  let exitWatcherActive = true;

  function abortActiveTurn(reasonError) {
    if (state.completed) {
      return;
    }
    state.completed = true;
    state.error = state.error ?? { message: reasonError.message };
    if (state.threadId && state.turnId && typeof client?.request === "function") {
      try {
        Promise.resolve(
          client.request("turn/interrupt", { threadId: state.threadId, turnId: state.turnId }, { timeoutMs: interruptTimeoutMs })
        ).catch(() => {});
      } catch {
        // Ignore synchronous errors from closed transport during abort.
      }
    }
    state.rejectCompletion(reasonError);
  }

  const onAbort = () => {
    abortActiveTurn(toReasonError(signal?.reason, "Codex turn cancelled."));
  };

  if (signal?.aborted) {
    onAbort();
    return await state.completion;
  }

  client.setNotificationHandler((message) => {
    if (!state.turnId) {
      state.bufferedNotifications.push(message);
      return;
    }
    if (message.method === "thread/started" || message.method === "thread/name/updated") {
      applyTurnNotification(state, message);
      return;
    }
    if (!belongsToTurn(state, message)) {
      previousHandler?.(message);
      return;
    }
    applyTurnNotification(state, message);
  });

  if (Number.isFinite(options.turnTimeoutMs) && options.turnTimeoutMs > 0) {
    const timeoutMs = Math.floor(options.turnTimeoutMs);
    turnTimer = setTimeout(() => {
      abortActiveTurn(new Error(`Timed out waiting for Codex turn/completed event after ${timeoutMs}ms.`));
    }, timeoutMs);
  }
  if (signal) {
    signal.addEventListener("abort", onAbort, { once: true });
  }
  if (client?.exitPromise) {
    client.exitPromise.then(() => {
      if (!exitWatcherActive || state.completed) {
        return;
      }
      state.completed = true;
      state.rejectCompletion(
        client.exitError instanceof Error
          ? client.exitError
          : new Error("codex app-server disconnected before turn completed.")
      );
    });
  }

  try {
    const response = await Promise.race([Promise.resolve().then(() => startRequest()), state.completion]);
    if (state.completed) {
      return await state.completion;
    }
    options.onResponse?.(response, state);
    state.turnId = response.turn?.id ?? null;
    if (state.turnId) {
      state.threadTurnIds.set(state.threadId, state.turnId);
    }
    for (const message of state.bufferedNotifications) {
      if (message.method === "thread/started" || message.method === "thread/name/updated" || belongsToTurn(state, message)) {
        applyTurnNotification(state, message);
      } else {
        previousHandler?.(message);
      }
    }
    state.bufferedNotifications.length = 0;

    if (response.turn?.status && response.turn.status !== "inProgress") {
      completeTurn(state, response.turn);
    }

    return await state.completion;
  } finally {
    exitWatcherActive = false;
    if (turnTimer) {
      clearTimeout(turnTimer);
    }
    if (signal) {
      signal.removeEventListener("abort", onAbort);
    }
    client.setNotificationHandler(previousHandler ?? null);
  }
}
