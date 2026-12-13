import { AsyncLocalStorage } from "node:async_hooks";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";

import { readJsonFile, writeJsonAtomic } from "./fs.mjs";
import { assertTrustedStatePaths, ensureStateDir, resolveStateDir } from "./state.mjs";

const SESSIONS_DIR_NAME = "sessions";
const ACTIVE_SESSION_FILE = "active-session.json";
const sessionContextStore = new AsyncLocalStorage();

export function runWithSessionContext({ sessionId = null, transcriptPath = null }, fn) {
  return sessionContextStore.run({ sessionId, transcriptPath }, fn);
}

export function getSessionId(env = process.env) {
  const id = sessionContextStore.getStore()?.sessionId || env?.AGY_CODEX_SESSION_ID || env?.CODEX_COMPANION_SESSION_ID || "";
  return id.trim() || null;
}

function sanitizeSessionId(sessionId) {
  return String(sessionId).replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || "session";
}

function resolveSessionsDir(cwd) {
  return path.join(resolveStateDir(cwd), SESSIONS_DIR_NAME);
}

function resolveSessionFile(cwd, conversationId) {
  return path.join(resolveSessionsDir(cwd), `${sanitizeSessionId(conversationId)}.json`);
}

function resolveActiveSessionFile(cwd) {
  return path.join(resolveStateDir(cwd), ACTIVE_SESSION_FILE);
}

export function recordSessionContext(
  cwd,
  { conversationId = null, transcriptPath = null, artifactDirectoryPath = null, workspacePaths = null } = {}
) {
  const normalizedWorkspacePaths = Array.isArray(workspacePaths) ? workspacePaths.filter(Boolean) : [];
  const effectiveCwd = cwd || normalizedWorkspacePaths[0] || process.cwd();
  const payload = {
    conversationId: conversationId || null,
    transcriptPath: transcriptPath || null,
    artifactDirectoryPath: artifactDirectoryPath || null,
    workspacePaths: normalizedWorkspacePaths,
    cwd: effectiveCwd,
    updatedAt: new Date().toISOString()
  };

  if (conversationId) {
    ensureStateDir(effectiveCwd);
    writeJsonAtomic(resolveSessionFile(effectiveCwd, conversationId), payload);
  }
  ensureStateDir(effectiveCwd);
  writeJsonAtomic(resolveActiveSessionFile(effectiveCwd), payload);
  return payload;
}

function readRecordedSessions(cwd) {
  const sessionsDir = resolveSessionsDir(cwd);
  if (!fs.existsSync(sessionsDir)) {
    return { records: [], unreadableFiles: [] };
  }
  const entries = fs.readdirSync(sessionsDir).filter((name) => name.endsWith(".json"));
  const records = [];
  const unreadableFiles = [];
  for (const name of entries) {
    try {
      const parsed = readJsonFile(path.join(sessionsDir, name));
      if (parsed && typeof parsed === "object" && typeof parsed.conversationId === "string" && parsed.conversationId.trim()) {
        records.push(parsed);
      } else {
        unreadableFiles.push(name);
      }
    } catch {
      unreadableFiles.push(name);
    }
  }
  records.sort((left, right) => String(right.updatedAt ?? "").localeCompare(String(left.updatedAt ?? "")));
  return { records, unreadableFiles };
}

export function resolveSessionContext(cwd, env = process.env) {
  assertTrustedStatePaths(cwd, env);
  const sessionId = getSessionId(env);
  const transcriptPath = sessionContextStore.getStore()?.transcriptPath;
  if (transcriptPath?.trim()) {
    return { conversationId: sessionId, transcriptPath };
  }
  if (sessionId) {
    const sessionFile = resolveSessionFile(cwd, sessionId);
    if (!fs.existsSync(sessionFile)) {
      return { unavailable: true, sessionId, reason: "missing-session" };
    }
    try {
      const parsed = readJsonFile(sessionFile);
      if (parsed?.conversationId !== sessionId) {
        return {
          ambiguous: true,
          unreadableCount: 1,
          sessionId,
          reason: "mismatched-session",
          candidates: []
        };
      }
      if (typeof parsed.transcriptPath !== "string" || !parsed.transcriptPath.trim()) {
        return { unavailable: true, sessionId, reason: "missing-transcript-path" };
      }
      return parsed;
    } catch {
      return {
        ambiguous: true,
        unreadableCount: 1,
        sessionId,
        reason: "corrupt-session",
        candidates: []
      };
    }
  }

  const { records, unreadableFiles } = readRecordedSessions(cwd);
  if (unreadableFiles.length > 0 || records.length > 1) {
    return {
      ambiguous: true,
      unreadableCount: unreadableFiles.length,
      candidates: records.slice(0, 5).map((record) => ({
        conversationId: record.conversationId,
        updatedAt: record.updatedAt ?? null,
        transcriptPath: record.transcriptPath ?? null
      }))
    };
  }

  if (records.length === 1) {
    return records[0];
  }

  const activeFile = resolveActiveSessionFile(cwd);
  if (fs.existsSync(activeFile)) {
    try {
      return readJsonFile(activeFile);
    } catch {
      return null;
    }
  }

  return null;
}
