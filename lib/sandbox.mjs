import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";

import { runCommand } from "./process.mjs";

export const SANDBOX_MODES = ["auto", "read-only", "workspace-write", "danger-full-access"];
const VALID_SANDBOX_SET = new Set(SANDBOX_MODES);

let cachedLinuxBwrapProbe = null;

export function resetBwrapProbeCache() {
  cachedLinuxBwrapProbe = null;
}

export function isValidSandboxMode(value) {
  return typeof value === "string" && VALID_SANDBOX_SET.has(value);
}

export function probeBwrapSupport(options = {}) {
  const platform = options.platform ?? process.platform;
  if (platform !== "linux") {
    return { supported: true, reason: "non-linux" };
  }

  const useCache = !options.runCommandImpl && !options.platform && !options.forceProbe;
  if (useCache && cachedLinuxBwrapProbe) {
    return cachedLinuxBwrapProbe;
  }

  const runCommandImpl = options.runCommandImpl ?? runCommand;
  const result = runCommandImpl("bwrap", ["--ro-bind", "/", "/", "--unshare-pid", "--proc", "/proc", "true"], {
    timeout: options.timeout ?? 5000
  });

  let outcome;
  if (result.error) {
    outcome = {
      supported: false,
      reason: result.error.message || String(result.error)
    };
  } else if (result.status === 0) {
    outcome = { supported: true, reason: "ok" };
  } else {
    const detail = (result.stderr || result.stdout || "").trim();
    outcome = {
      supported: false,
      reason: detail || `exit ${result.status}`
    };
  }

  if (useCache) {
    cachedLinuxBwrapProbe = outcome;
  }
  return outcome;
}

export function readCodexConfigSandboxMode(codexHome = null) {
  const resolvedHome = path.resolve(codexHome || process.env.CODEX_HOME || path.join(os.homedir(), ".codex"));
  const configPath = path.join(resolvedHome, "config.toml");
  if (!fs.existsSync(configPath)) {
    return null;
  }

  let content = "";
  try {
    content = fs.readFileSync(configPath, "utf8");
  } catch {
    return null;
  }

  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) {
      continue;
    }
    if (line.startsWith("[")) {
      // Only top-level sandbox_mode applies globally before table sections.
      break;
    }
    const match = line.match(/^sandbox_mode\s*=\s*(?:"([^"]+)"|'([^']+)')\s*(?:#.*)?$/);
    if (match) {
      const value = (match[1] ?? match[2] ?? "").trim();
      return isValidSandboxMode(value) ? value : null;
    }
  }

  return null;
}

function validateExplicitMode(value, label) {
  if (value == null || value === "") {
    return null;
  }
  const normalized = String(value).trim();
  if (!normalized) {
    return null;
  }
  if (!isValidSandboxMode(normalized)) {
    throw new Error(`Unsupported ${label} "${normalized}". Use one of: ${SANDBOX_MODES.join(", ")}.`);
  }
  return normalized;
}

export function resolveSandboxPolicy({
  requested = null,
  configured = null,
  env = process.env,
  write = false,
  bwrapProbe = null,
  codexConfigMode = undefined
} = {}) {
  const explicitRequested = validateExplicitMode(requested, "sandbox mode");
  if (explicitRequested && explicitRequested !== "auto") {
    return { sandbox: explicitRequested, source: "requested", warning: null };
  }

  const envMode = validateExplicitMode(env?.AGY_CODEX_SANDBOX, "AGY_CODEX_SANDBOX");
  if (envMode && envMode !== "auto") {
    return { sandbox: envMode, source: "env", warning: null };
  }

  const configuredMode = validateExplicitMode(configured, "configured sandboxMode");
  if (configuredMode && configuredMode !== "auto") {
    return { sandbox: configuredMode, source: "config", warning: null };
  }

  const probe = bwrapProbe ?? probeBwrapSupport();
  if (probe.supported) {
    return {
      sandbox: write ? "workspace-write" : "read-only",
      source: "default",
      warning: null
    };
  }

  const fallbackMode = codexConfigMode !== undefined ? codexConfigMode : readCodexConfigSandboxMode();
  if (fallbackMode === "danger-full-access") {
    return {
      sandbox: "danger-full-access",
      source: "codex-config-fallback",
      warning: "Host blocks bwrap; inherited danger-full-access from ~/.codex/config.toml."
    };
  }

  throw new Error(
    `Linux bwrap sandboxing is unavailable (${probe.reason || "Operation not permitted"}). ` +
      `Either configure sandbox_mode = "danger-full-access" in ~/.codex/config.toml or run /codex:setup --sandbox danger-full-access.`
  );
}
