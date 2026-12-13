import fs from "node:fs";
import path from "node:path";
import process from "node:process";

import { readJsonFile, writeJsonAtomic } from "./fs.mjs";
import { resolveStateDir } from "./state.mjs";

const SESSIONS_DIR_NAME = "sessions";
const ACTIVE_SESSION_FILE = "active-session.json";
export const AMBIGUITY_WINDOW_MS = 10 * 60 * 1000;

export function getSessionId(env = process.env) {
  const id = env?.AGY_CODEX_SESSION_ID || env?.CODEX_COMPANION_SESSION_ID || "";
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
    writeJsonAtomic(resolveSessionFile(effectiveCwd, conversationId), payload);
  }
  writeJsonAtomic(resolveActiveSessionFile(effectiveCwd), payload);
  return payload;
}

function readRecordedSessions(cwd) {
  const sessionsDir = resolveSessionsDir(cwd);
  if (!fs.existsSync(sessionsDir)) {
    return [];
  }
  const entries = fs.readdirSync(sessionsDir).filter((name) => name.endsWith(".json"));
  const records = [];
  for (const name of entries) {
    try {
      const parsed = readJsonFile(path.join(sessionsDir, name));
      if (parsed && typeof parsed === "object" && parsed.conversationId) {
        records.push(parsed);
      }
    } catch {
      // Ignore corrupt session files.
    }
  }
  return records.sort((left, right) => String(right.updatedAt ?? "").localeCompare(String(left.updatedAt ?? "")));
}

export function resolveSessionContext(cwd, env = process.env, options = {}) {
  const sessionId = getSessionId(env);
  if (sessionId) {
    const sessionFile = resolveSessionFile(cwd, sessionId);
    if (!fs.existsSync(sessionFile)) {
      return null;
    }
    try {
      const parsed = readJsonFile(sessionFile);
      return parsed?.conversationId === sessionId ? parsed : null;
    } catch {
      return null;
    }
  }

  const records = readRecordedSessions(cwd);
  const now = options.now ?? Date.now();
  const windowMs = options.ambiguityWindowMs ?? AMBIGUITY_WINDOW_MS;
  const recent = records.filter((record) => {
    const ts = Date.parse(record.updatedAt ?? "");
    return Number.isFinite(ts) && now - ts <= windowMs;
  });

  if (recent.length > 1) {
    return {
      ambiguous: true,
      candidates: recent.map((record) => ({
        conversationId: record.conversationId,
        updatedAt: record.updatedAt ?? null,
        transcriptPath: record.transcriptPath ?? null
      }))
    };
  }

  if (recent.length === 1) {
    return recent[0];
  }

  if (records.length > 1) {
    return {
      ambiguous: true,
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
