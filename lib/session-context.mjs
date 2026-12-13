import fs from "node:fs";
import path from "node:path";
import process from "node:process";

import { readJsonFile, writeJsonAtomic } from "./fs.mjs";
import { resolveStateDir } from "./state.mjs";

const SESSIONS_DIR_NAME = "sessions";
const ACTIVE_SESSION_FILE = "active-session.json";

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

export function resolveSessionContext(cwd, env = process.env) {
  const sessionId = getSessionId(env);
  if (sessionId) {
    const sessionFile = resolveSessionFile(cwd, sessionId);
    if (fs.existsSync(sessionFile)) {
      try {
        return readJsonFile(sessionFile);
      } catch {
        // Fall through to active-session.json when per-session file is unreadable.
      }
    }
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
