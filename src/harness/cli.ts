#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { isDirectExecution } from "./runtime.js";
import { createSecretRedactor, redactedJson } from "./secret-redaction.js";
import { createRunId, REPORT_SCHEMA_VERSION } from "../core/operations/contracts.js";
import { runDoctor } from "./doctor.js";
import { auditEvidenceHistory, compareEvidenceRuns, listEvidenceHistory, readEvidenceRun } from "./evidence-history.js";
import {
  buildVendorRequestPayload,
  createVendorModelConfig,
  detectAvailableVendors
} from "../vendors/llm-gateway.js";
import { buildDependencyGraph } from "./auto-mapper.js";
import { runPerformanceBenchmark } from "./bench.js";
import { runControlGlass } from "./control-glass.js";
import { runDeslopEngine, previewDeslop, parseDeslopMode } from "./deslop.js";
import { analyzeDiffAndTier, type DiffOptions } from "./diff-reviewer.js";
import { runDuneLinter } from "./dune-linter.js";
import { installGitAndCiHooks } from "./hook-installer.js";
import { startMcpStdioServer } from "./mcp-server.js";
import {
  POLYGLOT_CONTRACT_TEMPLATES,
  detectProjectLanguages,
  type SupportedLanguage
} from "./polyglot-engine.js";
import { runSafetyGate } from "./safety-gate.js";
import { verifyTddLock, writeTddLockManifest } from "./tdd-guard.js";
import { syncVendorConfigs } from "./vendor-sync.js";

const DEFAULT_FEATURE_MAP = {
  schemaVersion: "1.0.0",
  description: "Materialized Memory (Feature Map) for Control Glass & Tiered Review Routing",
  architecturalBoundaries: {
    ui: {
      pathPrefix: "src/ui/",
      forbiddenImports: ["src/infra/", "node:fs", "node:child_process", "node:crypto", "fs", "child_process", "crypto"],
      description: "Renderer / Presentation layer (must maintain 60-120 FPS, zero blocking I/O)"
    },
    features: {
      pathPrefix: "src/features/",
      forbiddenImports: ["node:child_process", "child_process"],
      description: "Single Paved Path domain features using pure Branded Contracts"
    },
    core: {
      pathPrefix: "src/core/",
      forbiddenImports: ["src/ui/", "src/features/"],
      description: "Foundational Branded Types, Result monads, and interface contracts"
    }
  },
  features: []
};

const DEFAULT_AGENTS_MD = `# AGENTS.md — Control Glass (Michelin Kitchen & Bottleneck-Free Contract)

> **Core Principle:** Make the easy path the right path. Do not rely on human babysitting; rely on deterministic verification and strict architectural contracts.

## 1. Allowed Commands (Single Paved Path)
- \`npx control-glass verify\` — Full verification gate (Typecheck + Dune AST Linter + Safety/Secret Gate + TDD Lock Check + Tests + Tiered Risk Classification).
- \`npx control-glass lint\` — Custom AST static analysis (no-comments, boundary locks, no-any).
- \`npx control-glass deslop\` — AST Slop detector and comment cleaner (\`--fix\`).
- \`npx control-glass map\` — Auto-build AST dependency graph (\`.control-glass/dependency-graph.json\`).
- \`npx control-glass bench\` — Run runtime & V8 heap delta benchmarks (\`.control-glass/bench-latest.json\`).
- \`npx control-glass safety\` — Scans for leaked secrets and destructive operations.
- \`npx control-glass lock --phase=spec-freeze\` — Locks SHA-256 hashes of tests and contracts during Phase 1 Spec Freeze.
- \`npx control-glass diff\` — Generates Diff & Consequence Report and calculates Review Tier (\`Tier 0 | 1 | 2\`).
- \`npx control-glass sync-vendors\` — Generates instructions & slash commands for Claude, OpenAI Codex, Cursor, Copilot, Windsurf, and MCP.
- \`npx control-glass mcp\` — Starts the Universal Model Context Protocol (MCP) Server over stdio.
- \`npx control-glass install-hooks\` — Installs Git pre-commit hook and GitHub Actions CI workflow.

## 2. Continuum of Control (Non-Negotiable Rules)
1. **Read Materialized Memory First:** Always read \`feature-map.json\` before locating or modifying features.
2. **Zero Comments in Source Code (\`src/\`):** Comments are strictly prohibited by AST Linter.
3. **Branded Types & Explicit Contracts:** Never use \`any\`, \`@ts-ignore\`, or \`as unknown as\`.
4. **Architectural Boundary Lock:** Respect \`architecturalBoundaries\` in \`feature-map.json\`.
5. **Anti-Closed-Loop Testing (TDD Lock):** Never modify locked test files in \`tests/\` to make broken code pass.
`;

export function initControlGlassProject(
  targetDir: string = process.cwd(),
  requestedLang?: SupportedLanguage | "all"
): {
  readonly createdFiles: readonly string[];
  readonly conflicts: readonly string[];
} {
  const created: string[] = [];
  const featureMapPath = path.join(targetDir, "feature-map.json");
  if (!fs.existsSync(featureMapPath)) {
    fs.writeFileSync(featureMapPath, JSON.stringify(DEFAULT_FEATURE_MAP, null, 2) + "\n", "utf8");
    created.push("feature-map.json");
  }

  const agentsMdPath = path.join(targetDir, "AGENTS.md");
  if (!fs.existsSync(agentsMdPath)) {
    fs.writeFileSync(agentsMdPath, DEFAULT_AGENTS_MD, "utf8");
    created.push("AGENTS.md");
  }

  if (requestedLang === "python" || requestedLang === "all") {
    const pyTemplate = POLYGLOT_CONTRACT_TEMPLATES.python;
    const pyPath = path.join(targetDir, pyTemplate.targetPath);
    if (!fs.existsSync(pyPath)) {
      fs.mkdirSync(path.dirname(pyPath), { recursive: true });
      fs.writeFileSync(pyPath, pyTemplate.content, "utf8");
      created.push(pyTemplate.targetPath);
    }
  }

  if (requestedLang === "go" || requestedLang === "all") {
    const goTemplate = POLYGLOT_CONTRACT_TEMPLATES.go;
    const goPath = path.join(targetDir, goTemplate.targetPath);
    if (!fs.existsSync(goPath)) {
      fs.mkdirSync(path.dirname(goPath), { recursive: true });
      fs.writeFileSync(goPath, goTemplate.content, "utf8");
      created.push(goTemplate.targetPath);
    }
  }

  if (requestedLang === "php" || requestedLang === "all") {
    const phpTemplate = POLYGLOT_CONTRACT_TEMPLATES.php;
    const phpPath = path.join(targetDir, phpTemplate.targetPath);
    if (!fs.existsSync(phpPath)) {
      fs.mkdirSync(path.dirname(phpPath), { recursive: true });
      fs.writeFileSync(phpPath, phpTemplate.content, "utf8");
      created.push(phpTemplate.targetPath);
    }
  }

  const vendorReport = syncVendorConfigs(targetDir);
  created.push(...vendorReport.generatedFiles);

  if (!fs.existsSync(path.join(targetDir, ".control-glass/tdd-lock.json"))) {
    writeTddLockManifest(targetDir, { phase: "initialization" });
    created.push(".control-glass/tdd-lock.json");
  }

  return { createdFiles: created, conflicts: vendorReport.conflicts };
}

function parseDiffArguments(args: readonly string[]): DiffOptions {
  const options: { baseRef?: string; headRef?: string } = {};
  for (let index = 0; index < args.length; index++) {
    const flag = args[index];
    if (flag !== "--base" && flag !== "--head") throw new Error("UNKNOWN_DIFF_ARGUMENT: " + flag);
    const key = flag === "--base" ? "baseRef" : "headRef";
    if (options[key] !== undefined) throw new Error("REPEATED_DIFF_ARGUMENT: " + flag);
    const value = args[++index];
    if (value === undefined || value.trim().length === 0 || value.startsWith("-")) throw new Error("MISSING_DIFF_ARGUMENT_VALUE: " + flag);
    options[key] = value;
  }
  return options;
}

function printHelp(): void {
  console.log(`
🔬 Control Glass CLI v3.0 — Universal Polyglot & Multi-Vendor Agentic Engineering Harness

Usage:
  control-glass <command> [options]

Commands:
  init            Initialize Control Glass & multi-vendor configs in any repository (--lang python|go|php|all)
  languages       Detect active project languages (.ts, .tsx, .py, .go, .php) and polyglot engines
  sync-vendors    Generate instruction files & slash commands for Claude, OpenAI, Cursor, Copilot, Windsurf & MCP
  mcp             Start the Control Glass MCP (Model Context Protocol) stdio server for any AI client
  vendors         Inspect supported AI vendor adapters (Anthropic Claude, OpenAI, Gemini, Ollama/OpenRouter)
  doctor          Check runtimes, parsers, Git, locks and configured tools without running project scripts (--json)
  verify          Run full verification and retain evidence (--base <ref> --head <ref> --json)
  history         List evidence (--limit 1..100), read (--run <runId>), audit, or compare <beforeRunId> <afterRunId>. Supports --json
  lint            Run Polyglot Dune AST Linter (No-Comment, Boundary Lock, No-Any, No-Console, Strict-Types)
  deslop          Detect AI slop; --preview [--changed] shows a validated patch, --fix applies comment cleanup
  map             Auto-generate Polyglot AST Dependency & Export Graph (.control-glass/dependency-graph.json)
  bench           Run empirical performance & V8 heap memory hill-climbing benchmark
  safety          Run Phase 2 Safety & Secret Gate (API key leak & destructive command blocker)
  tdd-check       Verify Phase 1 TDD & Contract SHA-256 immutability lock
  lock            Update Phase 1 TDD & Contract SHA-256 lock (.control-glass/tdd-lock.json)
  diff            Analyze changes and calculate Review Tier (--base <ref> --head <ref>)
  install-hooks   Install zero-bypass Git pre-commit hook and GitHub Actions CI workflow
`);
}

function reportCliError(message: string): void {
  console.error(createSecretRedactor()(message));
}

function parseReportArguments(args: readonly string[], valuedFlags: readonly string[] = []): { readonly json: boolean; readonly values: Readonly<Record<string, string>> } {
  const values: Record<string, string> = {};
  let json = false;
  for (let index = 0; index < args.length; index++) {
    const flag = args[index];
    if (flag === "--json") {
      if (json) throw new Error("REPEATED_ARGUMENT: --json");
      json = true;
    } else {
      if (flag === undefined || !valuedFlags.includes(flag)) throw new Error("UNKNOWN_ARGUMENT: " + flag);
      if (values[flag] !== undefined) throw new Error("REPEATED_ARGUMENT: " + flag);
      const value = args[++index];
      if (!value || !value.trim() || value.startsWith("-")) throw new Error("MISSING_ARGUMENT_VALUE: " + flag);
      values[flag] = value;
    }
  }
  return { json, values };
}

function runCli(): void {
  const cmd = process.argv[2] ?? "verify";
  const cwd = process.cwd();

  switch (cmd) {
    case "init": {
      const langFlagIdx = process.argv.indexOf("--lang");
      const langVal =
        langFlagIdx !== -1
          ? (process.argv[langFlagIdx + 1] as SupportedLanguage | "all" | undefined)
          : undefined;
      if (langVal !== undefined && !["typescript", "ts", "python", "go", "php", "all"].includes(langVal)) throw new Error("UNSUPPORTED_LANGUAGE");
      const res = initControlGlassProject(cwd, langVal);
      if (res.conflicts.length > 0) { reportCliError("Preserved conflicting files: " + res.conflicts.join(", ")); process.exitCode = 1; }
      console.log(`✅ Control Glass initialized (${res.createdFiles.length} files configured).`);
      break;
    }
    case "languages": {
      const langs = detectProjectLanguages(cwd);
      console.log(`🌐 Detected Project Languages: ${langs.join(", ")}`);
      console.log("  Supported Polyglot Engines: typescript (.ts/.tsx), python (.py), go (.go), php (.php)");
      break;
    }
    case "sync-vendors": {
      const report = syncVendorConfigs(cwd);
      if (report.conflicts.length > 0) { reportCliError("Preserved conflicting files: " + report.conflicts.join(", ")); process.exitCode = 1; }
      console.log(
        `🌐 Synced Multi-Vendor AI configs (${report.syncedTargets.join(", ")}):\n  - ${report.generatedFiles.join("\n  - ")}`
      );
      break;
    }
    case "mcp": {
      startMcpStdioServer(cwd);
      break;
    }
    case "vendors": {
      const active = detectAvailableVendors();
      const claudeCfg = createVendorModelConfig("anthropic");
      const openaiCfg = createVendorModelConfig("openai");
      const geminiCfg = createVendorModelConfig("gemini");
      const localCfg = createVendorModelConfig("openai-compatible");
      console.log("🤖 Control Glass Multi-Vendor LLM Gateway:");
      console.log("  Supported Providers: anthropic (Claude), openai (GPT/o-series), gemini, openai-compatible (Ollama/DeepSeek/OpenRouter)");
      console.log(`  Detected Active API Keys in Env: ${active.length > 0 ? active.join(", ") : "None (Set ANTHROPIC_API_KEY, OPENAI_API_KEY, or GEMINI_API_KEY)"}`);
      if (claudeCfg.ok && openaiCfg.ok && geminiCfg.ok && localCfg.ok) {
        console.log(
          `  Default Models: Claude=${claudeCfg.value.modelId}, OpenAI=${openaiCfg.value.modelId}, Gemini=${geminiCfg.value.modelId}, Local=${localCfg.value.modelId}`
        );
      }
      void buildVendorRequestPayload;
      break;
    }
    case "verify": {
      const args = parseReportArguments(process.argv.slice(3), ["--base", "--head"]);
      const baseRef = args.values["--base"];
      const headRef = args.values["--head"];
      const report = runControlGlass(cwd, { silent: args.json, ...(baseRef === undefined ? {} : { baseRef }), ...(headRef === undefined ? {} : { headRef }) });
      if (args.json) console.log(redactedJson(report));
      if (!report.overallPassed) process.exitCode = 1;
      break;
    }
    case "doctor": {
      const args = parseReportArguments(process.argv.slice(3));
      const report = runDoctor(cwd);
      if (args.json) console.log(redactedJson(report));
      else {
        console.log("Control Glass doctor: " + (report.ready ? "READY" : "NEEDS ATTENTION"));
        for (const check of report.checks) console.log("  " + check.id + ": " + check.status + " — " + check.detail + (check.status !== "passed" && check.remediation ? " " + check.remediation : ""));
      }
      if (!report.ready) process.exitCode = 1;
      break;
    }
    case "history": {
      if (process.argv[3] === "compare") {
        const before = createRunId(process.argv[4] ?? "");
        const after = createRunId(process.argv[5] ?? "");
        if (!before.ok || !after.ok) throw new Error("Expected history compare <beforeRunId> <afterRunId> [--json] with valid run IDs.");
        const { json } = parseReportArguments(process.argv.slice(6));
        const report = compareEvidenceRuns(cwd, before.value, after.value);
        if (json) console.log(redactedJson(report));
        else {
          console.log("Before: " + report.before.runId + " " + (report.before.overallPassed ? "PASS" : "FAIL") + " (" + report.before.durationMs + " ms, " + report.before.reviewTier + ")");
          console.log("After:  " + report.after.runId + " " + (report.after.overallPassed ? "PASS" : "FAIL") + " (" + report.after.durationMs + " ms, " + report.after.reviewTier + ")");
          console.log("Source digest changed: " + (report.sourceChanged === null ? "unknown" : report.sourceChanged ? "yes" : "no"));
          for (const gate of report.gates) {
            const duration = gate.durationDeltaMs === null ? "" : " (" + (gate.durationDeltaMs > 0 ? "+" : "") + gate.durationDeltaMs + " ms)";
            console.log("  " + gate.gate + ": " + gate.beforeStatus + " -> " + gate.afterStatus + duration);
          }
        }
        break;
      }
      const audit = process.argv[3] === "audit";
      const args = audit ? parseReportArguments(process.argv.slice(4)) : parseReportArguments(process.argv.slice(3), ["--run", "--limit"]);
      const selected = args.values["--run"];
      const limit = args.values["--limit"];
      if (selected !== undefined && limit !== undefined) throw new Error("CONFLICTING_HISTORY_ARGUMENTS");
      if (selected !== undefined) {
        const parsed = createRunId(selected);
        if (!parsed.ok) throw new Error("INVALID_RUN_ID");
        console.log(redactedJson(readEvidenceRun(cwd, parsed.value)));
      } else {
        if (limit !== undefined && !/^\d+$/.test(limit)) throw new Error("INVALID_HISTORY_LIMIT");
        const report = audit ? auditEvidenceHistory(cwd) : listEvidenceHistory(cwd, limit === undefined ? {} : { limit: Number(limit) });
        if (args.json) console.log(redactedJson(report));
        else {
          for (const run of report.runs) console.log(run.timestamp + " " + run.runId + " " + (run.overallPassed ? "PASS" : "FAIL"));
          for (const issue of report.issues) reportCliError(issue.code + ": " + issue.file);
          if (report.runs.length === 0 && report.passed) console.log("No recorded evidence runs.");
        }
        if (!report.passed) process.exitCode = 1;
      }
      break;
    }
    case "lint": {
      const res = runDuneLinter(cwd);
      if (!res.passed) {
        for (const v of res.violations) {
          reportCliError(`  [${v.ruleId}] ${v.file}:${v.line} — ${v.message}`);
        }
        process.exit(1);
      }
      console.log(`✅ Dune AST Linter passed (${res.checkedFiles} files verified).`);
      break;
    }
    case "deslop": {
      const { mode, changedOnly } = parseDeslopMode(process.argv.slice(3));
      if (mode === "preview") {
        const report = previewDeslop(cwd, { changedOnly });
        process.stdout.write(report.changes.map(change => change.patch).join(""));
        for (const issue of report.issues) reportCliError("[" + issue.kind + "] " + issue.file + ": " + issue.description);
        if (!report.passed) process.exitCode = 1;
        break;
      }
      const res = runDeslopEngine(cwd, mode === "fix");
      if (res.cleanedCommentCount > 0) {
        console.log(`🧹 Auto-cleaned ${res.cleanedCommentCount} comment block(s).`);
      }
      if (!res.passed) {
        for (const issue of res.issues) {
          reportCliError(`  [${issue.kind}] ${issue.file}:${issue.line} — ${issue.description}`);
        }
        process.exit(1);
      }
      console.log(`✅ Deslop Engine passed (${res.scannedFiles} files verified clean).`);
      break;
    }
    case "map": {
      const graph = buildDependencyGraph(cwd);
      console.log(`🗺️  Auto-Mapper built AST dependency graph (${graph.totalFiles} files -> .control-glass/dependency-graph.json).`);
      break;
    }
    case "bench": {
      const report = runPerformanceBenchmark(cwd);
      for (const m of report.metrics) {
        console.log(
          `  - ${m.name}: ${m.totalDurationMs}ms (${m.opsPerSecond.toLocaleString()} ops/sec, heapΔ: ${(m.heapDeltaBytes / 1024).toFixed(1)} KB)`
        );
      }
      if (!report.overallPassed) {
        process.exit(1);
      }
      break;
    }
    case "safety": {
      const res = runSafetyGate(cwd);
      if (!res.passed) {
        for (const f of res.findings) {
          reportCliError(`  [${f.category}] ${f.file}:${f.line} — ${f.detail}`);
        }
        process.exit(1);
      }
      console.log(`✅ Safety & Secret Gate passed (${res.scannedFiles} files scanned).`);
      break;
    }
    case "tdd-check": {
      const res = verifyTddLock(cwd);
      if (!res.passed) {
        for (const v of res.violations) {
          reportCliError(`  - ${v}`);
        }
        process.exit(1);
      }
      console.log("✅ TDD Guard passed.");
      break;
    }
    case "lock": {
      const manifest = writeTddLockManifest(cwd, process.argv.includes("--phase=spec-freeze") ? { phase: "spec-freeze" } : undefined);
      console.log(`🔒 TDD & Contract Lock updated (${Object.keys(manifest.files).length} files frozen).`);
      break;
    }
    case "diff": {
      const report = analyzeDiffAndTier(cwd, undefined, parseDiffArguments(process.argv.slice(3)));
      if (report.status !== "known") process.exitCode = 1;
      for (const error of report.errors) reportCliError(error);
      console.log(`🎯 Recommended Tier: ${report.recommendedTier}`);
      console.log(`🚦 Decision: ${report.routingDecision}`);
      break;
    }
    case "install-hooks": {
      const res = installGitAndCiHooks(cwd);
      if (res.conflicts.length > 0) { reportCliError("Preserved conflicting files: " + res.conflicts.join(", ")); process.exitCode = 1; }
      console.log(`🔒 Installed Zero-Bypass Hooks & CI Gates: ${res.installedPaths.join(", ")}`);
      break;
    }
    default: {
      if (!["help", "--help", "-h"].includes(cmd)) process.exitCode = 1;
      printHelp();
      break;
    }
  }
}

if (isDirectExecution(import.meta.url)) {
  try { runCli(); }
  catch (error: unknown) {
    const message = error instanceof Error ? error.message : "CLI execution failed.";
    if (["verify", "doctor", "history"].includes(process.argv[2] ?? "verify") && process.argv.slice(3).includes("--json")) console.log(redactedJson({ schemaVersion: REPORT_SCHEMA_VERSION, overallPassed: false, error: { code: "CLI_ERROR", message } }));
    else reportCliError(message);
    process.exitCode = 1;
  }
}
