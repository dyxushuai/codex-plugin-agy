import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { readOutputSchema } from "./codex.mjs";
import { interpolateTemplate, loadPromptTemplate } from "./prompts.mjs";

export const ROOT_DIR = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const REVIEW_SCHEMA_PATH = path.join(ROOT_DIR, "schemas", "review-output.schema.json");

const FALLBACK_ADVERSARIAL_TEMPLATE = [
  "Perform an adversarial review of the following repository changes.",
  "Target: {{TARGET_LABEL}}",
  "User focus: {{USER_FOCUS}}",
  "{{REVIEW_COLLECTION_GUIDANCE}}",
  "Return valid JSON matching the required review schema.",
  "",
  "{{REVIEW_INPUT}}"
].join("\n");

const FALLBACK_REVIEW_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["verdict", "summary", "findings", "next_steps"],
  properties: {
    verdict: { type: "string", enum: ["approve", "needs-attention"] },
    summary: { type: "string", minLength: 1 },
    findings: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["severity", "title", "body", "file", "line_start", "line_end", "confidence", "recommendation"],
        properties: {
          severity: { type: "string", enum: ["critical", "high", "medium", "low"] },
          title: { type: "string", minLength: 1 },
          body: { type: "string", minLength: 1 },
          file: { type: "string", minLength: 1 },
          line_start: { type: "integer", minimum: 1 },
          line_end: { type: "integer", minimum: 1 },
          confidence: { type: "number", minimum: 0, maximum: 1 },
          recommendation: { type: "string" }
        }
      }
    },
    next_steps: { type: "array", items: { type: "string", minLength: 1 } }
  }
};

export function loadReviewSchema() {
  return fs.existsSync(REVIEW_SCHEMA_PATH) ? readOutputSchema(REVIEW_SCHEMA_PATH) : FALLBACK_REVIEW_SCHEMA;
}

const VALID_VERDICTS = new Set(["approve", "needs-attention"]);
const VALID_SEVERITIES = new Set(["critical", "high", "medium", "low"]);
const REVIEW_TOP_KEYS = new Set(["verdict", "summary", "findings", "next_steps"]);
const FINDING_KEYS = new Set([
  "severity",
  "title",
  "body",
  "file",
  "line_start",
  "line_end",
  "confidence",
  "recommendation"
]);

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function validateFindingShape(finding, index) {
  if (!isPlainObject(finding)) {
    return `Finding ${index} must be an object.`;
  }
  for (const key of Object.keys(finding)) {
    if (!FINDING_KEYS.has(key)) {
      return `Finding ${index} contains unexpected property \`${key}\`.`;
    }
  }
  if (!VALID_SEVERITIES.has(finding.severity)) {
    return `Finding ${index} has invalid \`severity\`.`;
  }
  for (const field of ["title", "body", "file"]) {
    if (typeof finding[field] !== "string" || !finding[field].trim()) {
      return `Finding ${index} is missing non-empty string \`${field}\`.`;
    }
  }
  if (!Number.isInteger(finding.line_start) || finding.line_start < 1) {
    return `Finding ${index} has invalid \`line_start\`.`;
  }
  if (!Number.isInteger(finding.line_end) || finding.line_end < finding.line_start) {
    return `Finding ${index} has invalid \`line_end\`.`;
  }
  if (typeof finding.confidence !== "number" || !Number.isFinite(finding.confidence) || finding.confidence < 0 || finding.confidence > 1) {
    return `Finding ${index} has invalid \`confidence\`.`;
  }
  if (typeof finding.recommendation !== "string") {
    return `Finding ${index} is missing string \`recommendation\`.`;
  }
  return null;
}

export function validateReviewResultShape(data) {
  if (!isPlainObject(data)) {
    return "Expected a top-level JSON object.";
  }
  for (const key of Object.keys(data)) {
    if (!REVIEW_TOP_KEYS.has(key)) {
      return `Unexpected top-level property \`${key}\`.`;
    }
  }
  if (!VALID_VERDICTS.has(data.verdict)) {
    return "Invalid `verdict`; expected `approve` or `needs-attention`.";
  }
  if (typeof data.summary !== "string" || !data.summary.trim()) {
    return "Missing non-empty string `summary`.";
  }
  if (!Array.isArray(data.findings)) {
    return "Missing array `findings`.";
  }
  for (let i = 0; i < data.findings.length; i += 1) {
    const findingError = validateFindingShape(data.findings[i], i);
    if (findingError) {
      return findingError;
    }
  }
  if (!Array.isArray(data.next_steps) || data.next_steps.some((step) => typeof step !== "string" || !step.trim())) {
    return "Invalid `next_steps`; expected array of non-empty strings.";
  }
  return null;
}

export function buildAdversarialReviewPrompt(context, focusText) {
  let template;
  try {
    template = loadPromptTemplate(ROOT_DIR, "adversarial-review");
  } catch {
    template = FALLBACK_ADVERSARIAL_TEMPLATE;
  }
  return interpolateTemplate(template, {
    REVIEW_KIND: "Adversarial Review",
    TARGET_LABEL: context.target.label,
    USER_FOCUS: focusText || "No extra focus provided.",
    REVIEW_COLLECTION_GUIDANCE: context.collectionGuidance,
    REVIEW_INPUT: context.content
  });
}
