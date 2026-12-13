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
