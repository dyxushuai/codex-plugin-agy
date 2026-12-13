import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";

import { ensureAbsolutePath } from "./fs.mjs";

const CLAUDE_PROJECTS_DIR = path.join(os.homedir(), ".claude", "projects");
const EXPLICIT_MUTATING_TOOLS = new Set([
  "write_file", "write_to_file", "edit_file", "replace_file_content",
  "multi_replace_file_content", "run_command", "mcp_agy-dart_fast_apply_edits", "mcp_codex_companion_rescue"
]);
const EXPLICIT_READ_ONLY_TOOLS = new Set([
  "read_file", "view_file", "view_file_outline", "view_code_item",
  "list_dir", "find_by_name", "grep_search", "search_web", "read_url_content",
  "read_terminal", "command_status", "list_resources", "read_resource",
  "ask_question", "update_steps",
  "mcp_agy-dart_fast_batch_search", "mcp_agy-dart_fast_read_slices",
  "mcp_codex_companion_review", "mcp_codex_companion_adversarial_review",
  "mcp_codex_companion_status", "mcp_codex_companion_result", "mcp_codex_companion_setup",
  "mcp_magpie_magpie-memory__memory_search", "mcp_magpie_magpie-artifacts__artifact_guide"
]);
const MUTATING_TOOL_PATTERN = /(write|edit|replace|apply|patch|delete|remove|create)/i;
const FILE_TOUCH_TOOL_PATTERN = /(write|edit|replace|apply|patch|create|delete|remove)/i;

function resolveUserPath(cwd, value) {
  if (value === "~") return os.homedir();
  if (String(value).startsWith("~/")) return path.join(os.homedir(), String(value).slice(2));
  return ensureAbsolutePath(cwd, value);
}

const OMITTED_NOTICE = "[Earlier intermediate turns omitted to fit transfer budget]";
const SHORT_OMITTED_NOTICE = "[...omitted...]";

function readJsonlEntriesWithStats(transcriptPath) {
  if (!transcriptPath || !fs.existsSync(transcriptPath)) {
    return { entries: [], malformedCount: 0, totalLines: 0, readError: null };
  }
  let raw;
  try {
    raw = fs.readFileSync(transcriptPath, "utf8");
  } catch (error) {
    return { entries: [], malformedCount: 0, totalLines: 0, readError: error instanceof Error ? error.message : String(error) };
  }
  const entries = [];
  let malformedCount = 0;
  let totalLines = 0;
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    totalLines += 1;
    try { entries.push(JSON.parse(trimmed)); } catch { malformedCount += 1; }
  }
  return { entries, malformedCount, totalLines, readError: null };
}

function readJsonlEntries(transcriptPath) {
  return readJsonlEntriesWithStats(transcriptPath).entries;
}

export function cleanUserRequestContent(content) {
  if (typeof content !== "string" || !content.trim()) return "";
  let text = content;
  const userReqMatch = text.match(/<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/);
  if (userReqMatch) {
    text = userReqMatch[1];
  } else {
    text = text
      .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/g, "")
      .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/g, "");
  }
  return text.replace(/<external_system_instructions>[\s\S]*?<\/external_system_instructions>/g, "").trim();
}

export function isMutatingToolName(name) {
  if (typeof name !== "string" || !name) return false;
  return EXPLICIT_MUTATING_TOOLS.has(name) || MUTATING_TOOL_PATTERN.test(name);
}

function unquoteArgValue(value) {
  if (typeof value !== "string") return value;
  const trimmed = value.trim();
  if (trimmed.startsWith("\"") && trimmed.endsWith("\"")) {
    try { return JSON.parse(trimmed); } catch { return trimmed.slice(1, -1); }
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
  const { entries, malformedCount, readError } = readJsonlEntriesWithStats(transcriptPath);
  if (readError || entries.length === 0) {
    return {
      userRequest: "",
      lastAssistantMessage: "",
      toolNames: [],
      hadMutatingTool: false,
      hasUnverifiedTool: false,
      malformedLineCount: malformedCount,
      readError,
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
  let toolEvidenceValid = true;

  for (const entry of slice) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      toolEvidenceValid = false;
      continue;
    }
    if (entry.type === "PLANNER_RESPONSE") {
      hasPlannerResponse = true;
      if (typeof entry.content === "string" && entry.content.trim()) {
        lastAssistantMessage = entry.content.trim();
      }
    }
    if (entry.tool_calls !== undefined) {
      if (!Array.isArray(entry.tool_calls)) {
        toolEvidenceValid = false;
      } else {
        for (const toolCall of entry.tool_calls) {
          if (!toolCall || typeof toolCall !== "object" || typeof toolCall.name !== "string" || !toolCall.name.trim()) {
            toolEvidenceValid = false;
            continue;
          }
          const name = toolCall.name.trim();
          if (!seenTools.has(name)) {
            seenTools.add(name);
            toolNames.push(name);
          }
        }
      }
    }
  }

  const hasRecognizableTurn = lastUserIdx >= 0 && hasPlannerResponse;
  const hadMutatingTool = toolNames.some((name) => isMutatingToolName(name));
  const hasUnverifiedTool = toolNames.some((name) => !EXPLICIT_READ_ONLY_TOOLS.has(name));
  return {
    userRequest,
    lastAssistantMessage,
    toolNames,
    hadMutatingTool,
    hasUnverifiedTool,
    malformedLineCount: malformedCount,
    readError: null,
    evidenceComplete:
      entries.length > 0 && malformedCount === 0 && hasRecognizableTurn && toolEvidenceValid && (hadMutatingTool || !hasUnverifiedTool)
  };
}

function formatTranscriptTurn(turn) {
  const label = turn.role === "user" ? "User" : "Assistant";
  return `### ${label}\n${turn.text}`;
}

function truncateTurnBlock(text, maxLen) {
  if (text.length <= maxLen) return text;
  const suffix = "\n...[truncated]";
  if (maxLen <= suffix.length + 1) return text.slice(0, Math.max(0, maxLen)).trimEnd();
  return `${text.slice(0, maxLen - suffix.length).trimEnd()}${suffix}`;
}

function formatTouchedFiles(files, limit) {
  if (!files.length) return "";
  let block = "\nTouched files:\n";
  const fullLength = files.reduce((n, file) => n + file.length + 3, block.length);
  const omitted = (n) => `- ... and ${n} more file(s)\n`;
  for (const [index, file] of files.entries()) {
    const line = `- ${file}\n`;
    if (fullLength > limit) {
      const remaining = files.length - index;
      if (block.length + line.length + omitted(remaining - 1).length > limit) {
        return block + omitted(remaining);
      }
    }
    block += line;
  }
  return block;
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

  const budget = Math.max(256, Number(maxChars) || 48000);
  if (allTurns.length === 0) {
    return { turns: [], touchedFiles, text: "", truncated: false };
  }

  const filesHeader = formatTouchedFiles(touchedFiles, Math.floor(budget * 0.25));
  const header = `# Transferred Antigravity Session\n${filesHeader}\n## Conversation History\n\n`;
  const bodyBudget = Math.max(0, budget - header.length);
  const formattedTurns = allTurns.map(formatTranscriptTurn);
  const fullBody = formattedTurns.join("\n\n");
  if (fullBody.length <= bodyBudget) {
    return { turns: allTurns, touchedFiles, text: `${header}${fullBody}`.slice(0, budget).trimEnd(), truncated: false };
  }

  let selectedEntries;
  let noticeText = "";
  if (allTurns.length === 1) {
    selectedEntries = [{ index: 0, turn: allTurns[0], text: truncateTurnBlock(formattedTurns[0], bodyBudget) }];
  } else {
    const lastIdx = allTurns.length - 1;
    let latestUserIdx = lastIdx;
    for (let i = lastIdx; i >= 1; i -= 1) {
      if (allTurns[i].role === "user") {
        latestUserIdx = i;
        break;
      }
    }

    const anchorCount = latestUserIdx === lastIdx ? 2 : 3;
    const maxGaps = (latestUserIdx > 1 ? 1 : 0) + (lastIdx > latestUserIdx + 1 ? 1 : 0);
    const sepCost = (anchorCount - 1) * 2;
    if (maxGaps > 0) {
      if (bodyBudget - maxGaps * (OMITTED_NOTICE.length + 2) - sepCost >= anchorCount * 36) {
        noticeText = OMITTED_NOTICE;
      } else if (bodyBudget - maxGaps * (SHORT_OMITTED_NOTICE.length + 2) - sepCost >= anchorCount * 28) {
        noticeText = SHORT_OMITTED_NOTICE;
      }
    }
    const noticeCost = noticeText ? maxGaps * (noticeText.length + 2) : 0;
    const turnBudget = Math.max(0, bodyBudget - noticeCost - sepCost);
    const maxBodyChars = bodyBudget - noticeCost;
    const latestFull = formattedTurns[latestUserIdx];
    let firstText;
    let tailEntries;
    let used;

    if (latestUserIdx === lastIdx) {
      const latestTarget = Math.min(latestFull.length, Math.floor(turnBudget * 0.6));
      firstText = truncateTurnBlock(
        formattedTurns[0],
        Math.min(formattedTurns[0].length, Math.max(0, turnBudget - latestTarget))
      );
      const latestText = truncateTurnBlock(latestFull, Math.max(0, turnBudget - firstText.length));
      tailEntries = [{ index: latestUserIdx, turn: allTurns[latestUserIdx], text: latestText }];
      used = firstText.length + 2 + latestText.length;
    } else {
      const finalFull = formattedTurns[lastIdx];
      const finalTarget = Math.min(finalFull.length, Math.floor(turnBudget * 0.35));
      const latestTarget = Math.min(latestFull.length, Math.floor((turnBudget - finalTarget) * 0.6));
      firstText = truncateTurnBlock(
        formattedTurns[0],
        Math.min(formattedTurns[0].length, Math.max(0, turnBudget - finalTarget - latestTarget))
      );
      const rem = Math.max(0, turnBudget - firstText.length);
      const bothFit = latestFull.length + finalFull.length <= rem;
      const latestText = bothFit
        ? latestFull
        : truncateTurnBlock(latestFull, Math.min(latestFull.length, Math.max(0, rem - finalTarget)));
      const finalText = bothFit
        ? finalFull
        : truncateTurnBlock(finalFull, Math.max(0, rem - latestText.length));
      const postEntries = [];
      used = firstText.length + 2 + latestText.length + 2 + finalText.length;
      for (let i = lastIdx - 1; i > latestUserIdx; i -= 1) {
        const candidate = formattedTurns[i];
        if (used + 2 + candidate.length > maxBodyChars) break;
        used += 2 + candidate.length;
        postEntries.unshift({ index: i, turn: allTurns[i], text: candidate });
      }
      tailEntries = [
        { index: latestUserIdx, turn: allTurns[latestUserIdx], text: latestText },
        ...postEntries,
        { index: lastIdx, turn: allTurns[lastIdx], text: finalText }
      ];
    }

    for (let i = latestUserIdx - 1; i >= 1; i -= 1) {
      const candidate = formattedTurns[i];
      if (used + 2 + candidate.length > maxBodyChars) break;
      used += 2 + candidate.length;
      tailEntries.unshift({ index: i, turn: allTurns[i], text: candidate });
    }
    selectedEntries = [{ index: 0, turn: allTurns[0], text: firstText }, ...tailEntries];
  }

  const bodyBlocks = [];
  const selectedTurns = [];
  for (let i = 0; i < selectedEntries.length; i += 1) {
    if (noticeText && i > 0 && selectedEntries[i].index > selectedEntries[i - 1].index + 1) {
      bodyBlocks.push(noticeText);
    }
    selectedTurns.push(selectedEntries[i].turn);
    bodyBlocks.push(selectedEntries[i].text);
  }

  let text = `${header}${bodyBlocks.join("\n\n")}`.trimEnd();
  if (text.length > budget) {
    text = text.slice(0, budget).trimEnd();
  }
  return { turns: selectedTurns, touchedFiles, text, truncated: true };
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
