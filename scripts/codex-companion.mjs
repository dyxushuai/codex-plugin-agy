#!/usr/bin/env node

import fs from "node:fs";
import path from "node:path";
import process from "node:process";

import {
  actionAdversarialReview,
  actionCancel,
  actionResult,
  actionReview,
  actionRunWorker,
  actionSetup,
  actionStatus,
  actionTask,
  actionTaskResumeCandidate,
  actionTransfer
} from "../lib/actions.mjs";
import { parseArgs } from "../lib/args.mjs";
import { readStdinIfPiped } from "../lib/fs.mjs";

function printUsage() {
  console.log(
    [
      "Usage:",
      "  node scripts/codex-companion.mjs setup [--enable-review-gate|--disable-review-gate] [--sandbox <mode>] [--json]",
      "  node scripts/codex-companion.mjs review [--wait|--background] [--base <ref>] [--scope <auto|working-tree|branch>] [--model <model>] [--sandbox <mode>] [--json]",
      "  node scripts/codex-companion.mjs adversarial-review [--wait|--background] [--base <ref>] [--scope <auto|working-tree|branch>] [--model <model>] [--sandbox <mode>] [--json] [focus text]",
      "  node scripts/codex-companion.mjs task [--background] [--write|--read-only] [--resume-last|--resume|--fresh] [--model <model|spark>] [--effort <none|minimal|low|medium|high|xhigh>] [--sandbox <mode>] [--prompt-file <path>] [--json] [prompt]",
      "  node scripts/codex-companion.mjs transfer [--source <transcript-jsonl>] [--json]",
      "  node scripts/codex-companion.mjs status [job-id] [--all] [--wait] [--timeout-ms <ms>] [--poll-interval-ms <ms>] [--json]",
      "  node scripts/codex-companion.mjs result [job-id] [--json]",
      "  node scripts/codex-companion.mjs cancel [job-id] [--json]",
      "  node scripts/codex-companion.mjs task-resume-candidate [--json]",
      "  node scripts/codex-companion.mjs task-worker --job-id <id> [--cwd <path>]"
    ].join("\n")
  );
}

function parseCommandInput(argv, config = {}) {
  return parseArgs(argv, {
    ...config,
    aliasMap: {
      C: "cwd",
      ...(config.aliasMap ?? {})
    }
  });
}

function resolveCommandCwd(options = {}) {
  return options.cwd ? path.resolve(process.cwd(), options.cwd) : process.cwd();
}

function emitActionResult(result, asJson) {
  if (asJson) {
    process.stdout.write(`${JSON.stringify(result.payload, null, 2)}\n`);
  } else {
    process.stdout.write(result.rendered);
  }
  if (result.exitStatus && result.exitStatus !== 0) {
    process.exitCode = result.exitStatus;
  }
}

function createStderrProgress(asJson) {
  if (asJson) {
    return null;
  }
  return (event) => {
    const message = event?.stderrMessage ?? event?.message ?? "";
    if (message) {
      process.stderr.write(`[codex] ${message}\n`);
    }
  };
}

function readTaskPrompt(cwd, options, positionals) {
  if (options["prompt-file"]) {
    return fs.readFileSync(path.resolve(cwd, options["prompt-file"]), "utf8");
  }
  const positionalPrompt = positionals.join(" ");
  return positionalPrompt || readStdinIfPiped();
}

async function main() {
  const [subcommand, ...argv] = process.argv.slice(2);
  if (!subcommand || subcommand === "help" || subcommand === "--help" || subcommand === "-h") {
    printUsage();
    return;
  }

  switch (subcommand) {
    case "setup": {
      const { options } = parseCommandInput(argv, {
        valueOptions: ["cwd", "sandbox"],
        booleanOptions: ["json", "enable-review-gate", "disable-review-gate"]
      });
      const result = await actionSetup({
        cwd: resolveCommandCwd(options),
        enableReviewGate: Boolean(options["enable-review-gate"]),
        disableReviewGate: Boolean(options["disable-review-gate"]),
        sandboxMode: options.sandbox ?? null
      });
      emitActionResult(result, options.json);
      break;
    }

    case "review": {
      const { options, positionals } = parseCommandInput(argv, {
        valueOptions: ["base", "scope", "model", "cwd", "sandbox"],
        booleanOptions: ["json", "background", "wait"],
        aliasMap: { m: "model" }
      });
      if (positionals.length > 0) {
        throw new Error(
          `\`/codex:review\` does not accept focus text (${positionals.join(" ")}). Retry with \`/codex:adversarial-review\`.`
        );
      }
      const result = await actionReview({
        cwd: resolveCommandCwd(options),
        base: options.base,
        scope: options.scope,
        model: options.model,
        sandbox: options.sandbox,
        background: Boolean(options.background) && !options.wait,
        onProgress: createStderrProgress(options.json)
      });
      emitActionResult(result, options.json);
      break;
    }

    case "adversarial-review": {
      const { options, positionals } = parseCommandInput(argv, {
        valueOptions: ["base", "scope", "model", "cwd", "sandbox"],
        booleanOptions: ["json", "background", "wait"],
        aliasMap: { m: "model" }
      });
      const result = await actionAdversarialReview({
        cwd: resolveCommandCwd(options),
        base: options.base,
        scope: options.scope,
        model: options.model,
        sandbox: options.sandbox,
        focusText: positionals.join(" "),
        background: Boolean(options.background) && !options.wait,
        onProgress: createStderrProgress(options.json)
      });
      emitActionResult(result, options.json);
      break;
    }

    case "task": {
      const { options, positionals } = parseCommandInput(argv, {
        valueOptions: ["model", "effort", "cwd", "prompt-file", "sandbox", "job-kind"],
        booleanOptions: ["json", "write", "read-only", "resume-last", "resume", "fresh", "background", "ephemeral"],
        aliasMap: { m: "model" }
      });
      if (options.write && options["read-only"]) {
        throw new Error("Choose either --write or --read-only.");
      }
      if (options["read-only"] && options.sandbox !== undefined && options.sandbox !== "read-only") {
        throw new Error(`Cannot combine --read-only with --sandbox "${options.sandbox}". Remove --sandbox or use --sandbox read-only.`);
      }
      const cwd = resolveCommandCwd(options);
      const result = await actionTask({
        cwd,
        prompt: readTaskPrompt(cwd, options, positionals),
        write: Boolean(options.write),
        resume: Boolean(options["resume-last"] || options.resume),
        fresh: Boolean(options.fresh),
        model: options.model,
        effort: options.effort,
        sandbox: options["read-only"] ? "read-only" : options.sandbox,
        background: Boolean(options.background),
        ephemeral: Boolean(options.ephemeral),
        jobKind: options["job-kind"] ?? "task",
        onProgress: createStderrProgress(options.json)
      });
      emitActionResult(result, options.json);
      break;
    }

    case "transfer": {
      const { options } = parseCommandInput(argv, {
        valueOptions: ["cwd", "source"],
        booleanOptions: ["json"]
      });
      const result = await actionTransfer({
        cwd: resolveCommandCwd(options),
        source: options.source ?? null
      });
      emitActionResult(result, options.json);
      break;
    }

    case "status": {
      const { options, positionals } = parseCommandInput(argv, {
        valueOptions: ["cwd", "timeout-ms", "poll-interval-ms"],
        booleanOptions: ["json", "all", "wait"]
      });
      const result = await actionStatus({
        cwd: resolveCommandCwd(options),
        jobId: positionals[0] ?? "",
        all: Boolean(options.all),
        wait: Boolean(options.wait),
        timeoutMs: options["timeout-ms"],
        pollIntervalMs: options["poll-interval-ms"]
      });
      emitActionResult(result, options.json);
      break;
    }

    case "result": {
      const { options, positionals } = parseCommandInput(argv, {
        valueOptions: ["cwd"],
        booleanOptions: ["json"]
      });
      const result = actionResult({
        cwd: resolveCommandCwd(options),
        jobId: positionals[0] ?? ""
      });
      emitActionResult(result, options.json);
      break;
    }

    case "cancel": {
      const { options, positionals } = parseCommandInput(argv, {
        valueOptions: ["cwd"],
        booleanOptions: ["json"]
      });
      const result = await actionCancel({
        cwd: resolveCommandCwd(options),
        jobId: positionals[0] ?? ""
      });
      emitActionResult(result, options.json);
      break;
    }

    case "task-resume-candidate": {
      const { options } = parseCommandInput(argv, {
        valueOptions: ["cwd"],
        booleanOptions: ["json"]
      });
      const result = actionTaskResumeCandidate({ cwd: resolveCommandCwd(options) });
      emitActionResult(result, options.json);
      break;
    }

    case "task-worker": {
      const { options } = parseCommandInput(argv, {
        valueOptions: ["cwd", "job-id"]
      });
      await actionRunWorker({
        cwd: resolveCommandCwd(options),
        jobId: options["job-id"]
      });
      break;
    }

    default:
      throw new Error(`Unknown subcommand: ${subcommand}`);
  }
}

main().catch((error) => {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`${message}\n`);
  process.exitCode = 1;
});
