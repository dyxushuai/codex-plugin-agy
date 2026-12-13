import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";

import { ensureAbsolutePath } from "./fs.mjs";

const CLAUDE_PROJECTS_DIR = path.join(os.homedir(), ".claude", "projects");
const EXPLICIT_MUTATING_TOOLS = new Set([
  "write_file",
  "write_to_file",
  "edit_file",
  "replace_file_content",
  "multi_replace_file_content",
  "run_command",
  "mcp_agy-dart_fast_apply_edits",
  "mcp_codex_companion_rescue"
]);
const MUTATING_TOOL_PATTERN = /(write|edit|replace|apply|patch|delete|remove|create)/i;
const FILE_TOUCH_TOOL_PATTERN = /(write|edit|replace|apply|patch|create|delete|remove)/i;

function resolveUserPath(cwd, value) {
  if (value === "~") {
    return os.homedir();
  }
  if (String(value).startsWith("~/")) {
    return path.join(os.homedir(), String(value).slice(2));
  }
  return ensureAbsolutePath(cwd, value);
}

function readJsonlEntriesWithStats(transcriptPath) {
  if (!transcriptPath || !fs.existsSync(transcriptPath)) {
    return { entries: [], malformedCount: 0, totalLines: 0 };
  }
  const raw = fs.readFileSync(transcriptPath, "utf8");
  const entries = [];
  let malformedCount = 0;
  let totalLines = 0;
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) {
      continue;
    }
    totalLines += 1;
    try {
      entries.push(JSON.parse(trimmed));
    } catch {
      malformedCount += 1;
    }
  }
  return { entries, malformedCount, totalLines };
}

function readJsonlEntries(transcriptPath) {
  return readJsonlEntriesWithStats(transcriptPath).entries;
}

export function cleanUserRequestContent(content) {
  if (typeof content !== "string" || !content.trim()) {
    return "";
  }
  let text = content;
  const userReqMatch = text.match(/<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/);
  if (userReqMatch) {
    text = userReqMatch[1];
  } else {
    text = text
      .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/g, "")
      .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/g, "");
  }
  text = text.replace(/<external_system_instructions>[\s\S]*?<\/external_system_instructions>/g, "");
  return text.trim();
}

export function isMutatingToolName(name) {
  if (typeof name !== "string" || !name) {
    return false;
  }
  return EXPLICIT_MUTATING_TOOLS.has(name) || MUTATING_TOOL_PATTERN.test(name);
}

function unquoteArgValue(value) {
  if (typeof value !== "string") {
    return value;
  }
  const trimmed = value.trim();
  if (trimmed.startsWith("\"") && trimmed.endsWith("\"")) {
    try {
      return JSON.parse(trimmed);
    } catch {
      return trimmed.slice(1, -1);
    }
  }
  return trimmed;
}

function extractPathsFromToolCall(toolCall) {
  const name = toolCall?.name ?? "";
  if (!FILE_TOUCH_TOOL_PATTERN.test(name)) {
    return [];
  }
  let args = toolCall?.args;
  if (typeof args === "string") {
    try {
      args = JSON.parse(args);
    } catch {
      return [];
    }
  }
  if (!args || typeof args !== "object") {
    return [];
  }

  const paths = [];
  for (const key of ["Path", "path", "file_path", "TargetFile", "targetFile", "target_file", "filePath"]) {
    if (typeof args[key] === "string") {
      const cleaned = unquoteArgValue(args[key]);
      if (cleaned) {
        paths.push(cleaned);
      }
    }
  }

  let edits = args.edits;
  if (typeof edits === "string") {
    try {
      edits = JSON.parse(edits);
    } catch {
      edits = null;
    }
  }
  if (Array.isArray(edits)) {
    for (const edit of edits) {
      if (edit && typeof edit.path === "string") {
        const cleaned = unquoteArgValue(edit.path);
        if (cleaned) {
          paths.push(cleaned);
        }
      }
    }
  }

  return paths;
}

export function extractLastAgyTurn(transcriptPath) {
  const { entries, malformedCount } = readJsonlEntriesWithStats(transcriptPath);
  if (entries.length === 0) {
    return {
      userRequest: "",
      lastAssistantMessage: "",
      toolNames: [],
      hadMutatingTool: false,
      malformedLineCount: malformedCount,
      evidenceComplete: false
    };
  }

  let lastUserIdx = -1;
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    if (entries[index]?.type === "USER_INPUT") {
      lastUserIdx = index;
      break;
    }
  }

  const userRequest = lastUserIdx >= 0 ? cleanUserRequestContent(entries[lastUserIdx]?.content) : "";
  const slice = lastUserIdx >= 0 ? entries.slice(lastUserIdx + 1) : entries;
  const toolNames = [];
  const seenTools = new Set();
  let lastAssistantMessage = "";
  let hasPlannerResponse = false;

  for (const entry of slice) {
    if (entry?.type === "PLANNER_RESPONSE") {
      hasPlannerResponse = true;
      if (typeof entry.content === "string" && entry.content.trim()) {
        lastAssistantMessage = entry.content.trim();
      }
    }
    if (Array.isArray(entry?.tool_calls)) {
      for (const toolCall of entry.tool_calls) {
        const name = typeof toolCall?.name === "string" ? toolCall.name.trim() : "";
        if (name && !seenTools.has(name)) {
          seenTools.add(name);
          toolNames.push(name);
        }
      }
    }
  }

  const hasRecognizableTurn = lastUserIdx >= 0 && hasPlannerResponse;
  return {
    userRequest,
    lastAssistantMessage,
    toolNames,
    hadMutatingTool: toolNames.some((name) => isMutatingToolName(name)),
    malformedLineCount: malformedCount,
    evidenceComplete: entries.length > 0 && malformedCount === 0 && hasRecognizableTurn
  };
}

function formatTranscriptTurn(turn) {
  const label = turn.role === "user" ? "User" : "Assistant";
  return `### ${label}\n${turn.text}`;
}

export function extractAgyConversationForTransfer(transcriptPath, { maxChars = 48000 } = {}) {
  const entries = readJsonlEntries(transcriptPath);
  const allTurns = [];
  const touchedFiles = [];
  const seenFiles = new Set();

  for (const entry of entries) {
    if (entry?.type === "USER_INPUT") {
      const text = cleanUserRequestContent(entry.content);
      if (text) {
        allTurns.push({ role: "user", text });
      }
      continue;
    }

    if (entry?.type === "PLANNER_RESPONSE") {
      if (typeof entry.content === "string" && entry.content.trim()) {
        allTurns.push({ role: "assistant", text: entry.content.trim() });
      }
      if (Array.isArray(entry.tool_calls)) {
        for (const toolCall of entry.tool_calls) {
          for (const filePath of extractPathsFromToolCall(toolCall)) {
            if (!seenFiles.has(filePath)) {
              seenFiles.add(filePath);
              touchedFiles.push(filePath);
            }
          }
        }
      }
    }
  }

  const headerParts = [
    "# Transferred Antigravity Session",
    touchedFiles.length > 0 ? `\nTouched files:\n${touchedFiles.map((file) => `- ${file}`).join("\n")}` : "",
    "\n## Conversation History"
  ].filter(Boolean);
  const header = `${headerParts.join("\n")}\n\n`;

  const budget = Math.max(256, Number(maxChars) || 48000);
  if (allTurns.length === 0) {
    return {
      turns: [],
      touchedFiles,
      text: "",
      truncated: false
    };
  }

  const firstGoalTurn = allTurns[0];
  const firstFormatted = formatTranscriptTurn(firstGoalTurn);
  const remainingBudget = budget - header.length;

  const recentSelected = [];
  let usedChars = firstFormatted.length;
  let truncated = false;

  for (let index = allTurns.length - 1; index >= 1; index -= 1) {
    const formatted = formatTranscriptTurn(allTurns[index]);
    const separatorCost = 2;
    if (usedChars + separatorCost + formatted.length > remainingBudget) {
      truncated = true;
      continue;
    }
    usedChars += separatorCost + formatted.length;
    recentSelected.unshift({ turn: allTurns[index], formatted });
  }

  const selectedTurns = [firstGoalTurn, ...recentSelected.map((item) => item.turn)];
  const bodyBlocks = [
    firstFormatted,
    ...(truncated ? ["[Earlier intermediate turns omitted to fit transfer budget]"] : []),
    ...recentSelected.map((item) => item.formatted)
  ];

  let text = `${header}${bodyBlocks.join("\n\n")}`.trimEnd();
  if (text.length > budget) {
    text = text.slice(0, budget).trimEnd();
    truncated = true;
  }

  return {
    turns: selectedTurns,
    touchedFiles,
    text,
    truncated
  };
}

export function resolveTransferSource(cwd, { source = null, sessionContext = null, claudeProjectsDir = CLAUDE_PROJECTS_DIR } = {}) {
  if (!source && sessionContext?.ambiguous) {
    const ids = (sessionContext.candidates ?? [])
      .map((candidate) => candidate.conversationId)
      .filter(Boolean)
      .join(", ");
    const unreadable = sessionContext.unreadableCount ? ` and ${sessionContext.unreadableCount} unreadable record(s)` : "";
    throw new Error(
      `Cannot uniquely identify the current Antigravity session (${ids || "0 readable"}${unreadable}). Retry with --source <path-to-transcript-jsonl>.`
    );
  }

  if (!source && sessionContext?.unavailable) {
    throw new Error(
      `Cannot resolve transcript for session "${sessionContext.sessionId ?? "unknown"}" (${sessionContext.reason ?? "unavailable"}). Retry with --source <path-to-transcript-jsonl>.`
    );
  }

  const requestedPath =
    source ||
    sessionContext?.transcriptPath ||
    process.env.AGY_CODEX_TRANSCRIPT_PATH ||
    process.env.CODEX_COMPANION_TRANSCRIPT_PATH ||
    "";

  if (!requestedPath) {
    throw new Error(
      "Could not identify the current Antigravity or Claude transcript. Retry with --source <path-to-transcript-jsonl>."
    );
  }

  const resolvedInput = resolveUserPath(cwd, requestedPath);
  if (path.extname(resolvedInput) !== ".jsonl") {
    throw new Error(`Session transcript source must be a .jsonl file: ${resolvedInput}`);
  }

  let realSource;
  try {
    realSource = fs.realpathSync(resolvedInput);
  } catch {
    throw new Error(`Session transcript file not found: ${resolvedInput}`);
  }

  let realClaudeDir = null;
  try {
    realClaudeDir = fs.realpathSync(claudeProjectsDir);
  } catch {
    realClaudeDir = null;
  }

  if (realClaudeDir) {
    const rel = path.relative(realClaudeDir, realSource);
    if (rel && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)) {
      return { kind: "claude", path: realSource };
    }
  }

  return { kind: "agy", path: realSource };
}
