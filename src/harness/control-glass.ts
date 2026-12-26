import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { buildDependencyGraph } from "./auto-mapper.js";
import { runDeslopEngine } from "./deslop.js";
import { analyzeDiffAndTier, type DiffOptions, type DiffReviewReport } from "./diff-reviewer.js";
import { runDuneLinter } from "./dune-linter.js";
import { detectProjectLanguages, type SupportedLanguage } from "./polyglot-engine.js";
import { runSafetyGate } from "./safety-gate.js";
import { verifyTddLock } from "./tdd-guard.js";
import { loadCommandConfig } from "./project-config.js";
import { collectProvenanceFiles } from "./file-inventory.js";
import { isDirectExecution } from "./runtime.js";
import { beginVerification } from "./git-snapshot.js";
import { startVerificationMonitor } from "./verification-monitor.js";
import { createSecretRedactor, redactReportStrings } from "./secret-redaction.js";
import { persistEvidence } from "./evidence-history.js";
import { createRunId, REPORT_SCHEMA_VERSION, type RunId } from "../core/operations/contracts.js";

export type GateStatus = "passed" | "failed" | "skipped" | "error";
export interface CommandExecution {
  readonly command: string;
  readonly passed: boolean;
  readonly status: GateStatus;
  readonly output: string;
  readonly stdout: string;
  readonly stderr: string;
  readonly outputTruncated?: boolean | undefined;
  readonly exitCode: number | null;
  readonly durationMs: number;
}
export interface CommandGateResult {
  readonly passed: boolean;
  readonly status: GateStatus;
  readonly output: string;
  readonly commands: readonly CommandExecution[];
}
export interface ControlGlassOptions extends DiffOptions { readonly silent?: boolean; }
export interface PolyglotGateCommands {
  readonly staticCheckCommands: readonly string[];
  readonly testCommands: readonly string[];
}
export interface EmpiricalEvidenceArtifact {
  readonly schemaVersion: typeof REPORT_SCHEMA_VERSION;
  readonly runId: RunId;
  readonly timestamp: string;
  readonly durationMs: number;
  readonly detectedLanguages: readonly SupportedLanguage[];
  readonly overallPassed: boolean;
  readonly errors: readonly string[];
  readonly gates: {
    readonly typecheck: CommandGateResult;
    readonly duneAstLinter: ReturnType<typeof runDuneLinter> & { readonly violationCount: number };
    readonly deslopEngine: ReturnType<typeof runDeslopEngine> & { readonly issueCount: number };
    readonly safetyAndSecretGate: ReturnType<typeof runSafetyGate> & { readonly findingCount: number };
    readonly tddContractLock: ReturnType<typeof verifyTddLock>;
    readonly unitAndContractTests: CommandGateResult & { readonly summary: string };
  };
  readonly provenance: {
    readonly gitHead: string | null;
    readonly sourceTreeHash: string;
    readonly nodeVersion: string;
    readonly toolVersion: string;
    readonly baseCommit?: string | null | undefined;
    readonly mergeBase?: string | null | undefined;
    readonly requestedHead?: string | null | undefined;
    readonly verifiedHead?: string | null | undefined;
    readonly workingTreeDirty?: boolean | null | undefined;
    readonly snapshotVerified?: boolean | undefined;
  };
  readonly dependencyGraphSummary: { readonly totalMappedFiles: number; readonly unresolvedImportCount: number };
  readonly phase3Orchestration: DiffReviewReport;
}

export function resolvePolyglotGateCommands(rootDir: string): PolyglotGateCommands {
  const config = loadCommandConfig(rootDir);
  const staticCheckCommands: string[] = [];
  const testCommands: string[] = [];
  if (fs.existsSync(path.join(rootDir, "tsconfig.json"))) staticCheckCommands.push("npx --no-install tsc --noEmit");
  const packagePath = path.join(rootDir, "package.json");
  if (fs.existsSync(packagePath)) {
    const pkg = z.object({ scripts: z.record(z.string()).default({}) }).parse(JSON.parse(fs.readFileSync(packagePath, "utf8")));
    if (pkg.scripts["test"]) {
      if (/control-glass.*verify|npm\s+(?:run\s+)?verify/.test(pkg.scripts["test"])) throw new Error("RECURSIVE_TEST_COMMAND");
      testCommands.push("npm test");
    }
  }
  if (["pyproject.toml", "mypy.ini", "requirements.txt"].some(file => fs.existsSync(path.join(rootDir, file)))) { staticCheckCommands.push("mypy ."); testCommands.push("pytest"); }
  if (fs.existsSync(path.join(rootDir, "go.mod"))) { staticCheckCommands.push("go vet ./..."); testCommands.push("go test ./..."); }
  if (["composer.json", "phpunit.xml"].some(file => fs.existsSync(path.join(rootDir, file)))) { staticCheckCommands.push("vendor/bin/phpstan analyse"); testCommands.push("vendor/bin/phpunit"); }
  return { staticCheckCommands: config.staticCheckCommands ?? staticCheckCommands, testCommands: config.testCommands ?? testCommands };
}

const LOG_TRUNCATION_NOTICE = "\n[Control Glass: log truncated]\n";
const MAX_STREAM_LOG_BYTES = 128 * 1024;
const MAX_GATE_LOG_BYTES = 256 * 1024;

function boundCommandLog(text: string, limit: number): { readonly text: string; readonly truncated: boolean } {
  if (Buffer.byteLength(text, "utf8") <= limit) return { text, truncated: false };
  const markerBytes = Buffer.byteLength(LOG_TRUNCATION_NOTICE, "utf8");
  if (limit <= markerBytes) return { text: "", truncated: true };
  const data = Buffer.from(text, "utf8");
  let head = Math.floor((limit - markerBytes) / 2);
  let tail = data.length - (limit - markerBytes - head);
  while (((data[head] ?? 0) & 0xc0) === 0x80) head--;
  while (((data[tail] ?? 0) & 0xc0) === 0x80) tail++;
  return { text: data.toString("utf8", 0, head) + LOG_TRUNCATION_NOTICE + data.toString("utf8", tail), truncated: true };
}

function runCommands(rootDir: string, commands: readonly string[], timeoutMs: number): CommandGateResult {
  const redact = createSecretRedactor();
  if (commands.length === 0) return { passed: false, status: "skipped", output: "Required gate has no configured command.", commands: [] };
  const streamLimit = Math.min(MAX_STREAM_LOG_BYTES, Math.floor(MAX_GATE_LOG_BYTES / (commands.length * 2)));
  const executions: CommandExecution[] = [];
  for (const command of commands) {
    const started = performance.now();
    try {
      const result = spawnSync(command, { shell: true, cwd: rootDir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024, windowsHide: true });
      const stdout = boundCommandLog(redact(result.stdout ?? ""), streamLimit);
      const stderr = boundCommandLog(redact(result.stderr ?? ""), streamLimit);
      const passed = result.status === 0 && result.error === undefined;
      const status: GateStatus = passed ? "passed" : result.error !== undefined || result.status === null ? "error" : "failed";
      const output = [stdout.text, stderr.text, result.error?.message ?? ""].filter(text => text.length > 0).join("\n").trim();
      executions.push({
        command: redact(command), passed, status, output: redact(output), stdout: stdout.text, stderr: stderr.text,
        ...(stdout.truncated || stderr.truncated ? { outputTruncated: true } : {}),
        exitCode: result.status, durationMs: Math.round(performance.now() - started)
      });
    } catch (error: unknown) {
      executions.push({ command: redact(command), passed: false, status: "error", output: redact(error instanceof Error ? error.message : "Command execution failed."), stdout: "", stderr: "", exitCode: null, durationMs: Math.round(performance.now() - started) });
    }
  }
  const passed = executions.every(command => command.passed);
  return { passed, status: passed ? "passed" : executions.some(command => command.status === "error") ? "error" : "failed", output: executions.map(command => command.command + "\n" + command.output).join("\n"), commands: executions };
}

function attempt<T>(operation: () => T, fallback: T, errors: string[], name: string): T {
  try { return operation(); }
  catch (error: unknown) { errors.push(name + ": " + createSecretRedactor()(error instanceof Error ? error.message : "Unexpected error")); return fallback; }
}

export function hashProjectSource(rootDir: string): string {
  const hash = crypto.createHash("sha256").update("control-glass-provenance-v2\0");
  for (const file of collectProvenanceFiles(rootDir)) {
    const contentHash = crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
    hash.update(path.relative(rootDir, file).split(path.sep).join("/")).update("\0").update(contentHash).update("\0");
  }
  return hash.digest("hex");
}

export function runControlGlass(rootDir: string = process.cwd(), options: ControlGlassOptions = {}): EmpiricalEvidenceArtifact {
  const started = performance.now();
  const runId = createRunId(crypto.randomUUID());
  if (!runId.ok) throw new Error("INVALID_RUN_ID");
  const errors: string[] = [];
  const finishMonitor = attempt(() => startVerificationMonitor(rootDir), null, errors, "Verification monitor");
  const snapshot = beginVerification(rootDir, options);
  errors.push(...snapshot.errors);
  const initialSourceHash = attempt(() => hashProjectSource(rootDir), "unavailable", errors, "Initial source provenance");
  const config = attempt(() => loadCommandConfig(rootDir), { timeoutMs: 120_000 }, errors, "configuration");
  const detectedLanguages = attempt(() => detectProjectLanguages(rootDir), [], errors, "language detection");
  const commands = attempt(() => resolvePolyglotGateCommands(rootDir), { staticCheckCommands: [], testCommands: [] }, errors, "command resolution");
  const safety = attempt(() => runSafetyGate(rootDir), { passed: false, scannedFiles: 0, findings: [] }, errors, "Safety");
  const canExecute = safety.passed && snapshot.errors.length === 0 && finishMonitor !== null;
  const blockedCommands: CommandGateResult = { passed: false, status: "error", output: safety.passed ? "Command execution blocked by Git snapshot validation." : "Command execution blocked by the safety gate.", commands: [] };
  const typecheck = canExecute ? runCommands(rootDir, commands.staticCheckCommands, config.timeoutMs) : blockedCommands;
  const dune = attempt(() => runDuneLinter(rootDir), { passed: false, checkedFiles: 0, violations: [] }, errors, "Dune");
  const deslop = attempt(() => runDeslopEngine(rootDir), { passed: false, scannedFiles: 0, cleanedCommentCount: 0, issues: [] }, errors, "Deslop");
  const tdd = attempt(() => verifyTddLock(rootDir, snapshot.pinned), { passed: false, violations: ["TDD gate failed unexpectedly."] }, errors, "TDD");
  const tests = canExecute ? runCommands(rootDir, commands.testCommands, config.timeoutMs) : blockedCommands;
  const sourceTreeHash = attempt(() => hashProjectSource(rootDir), "unavailable", errors, "Source provenance");
  const result = snapshot.finish(sourceTreeHash !== "unavailable" && sourceTreeHash === initialSourceHash);
  if (result.finalFlagError && !errors.includes(result.finalFlagError)) errors.push(result.finalFlagError);
  const observed = finishMonitor && attempt(finishMonitor, null, errors, "Verification monitor");
  if (!observed?.reliable) errors.push("VERIFICATION_MONITOR_UNAVAILABLE");
  if (observed?.sourceChanged || sourceTreeHash !== initialSourceHash) errors.push("SOURCE_CHANGED_DURING_VERIFICATION");
  if (observed?.gitChanged || result.changed) errors.push("GIT_SNAPSHOT_CHANGED");
  const provenance = observed?.reliable && !observed.sourceChanged && !observed.gitChanged
    ? result.provenance : { ...result.provenance, snapshotVerified: false, verifiedHead: null };
  const graph = attempt(() => buildDependencyGraph(rootDir), { totalFiles: 0, generatedAt: new Date().toISOString(), nodes: {}, unresolvedImports: [] }, errors, "Dependency mapping");
  const gatesPassed = typecheck.passed && dune.passed && deslop.passed && safety.passed && tdd.passed && tests.passed && errors.length === 0;
  const diff = analyzeDiffAndTier(rootDir, undefined, { ...snapshot.pinned, gatesPassed });
  const artifact: EmpiricalEvidenceArtifact = redactReportStrings({
    schemaVersion: REPORT_SCHEMA_VERSION, runId: runId.value,
    timestamp: new Date().toISOString(), durationMs: Math.round(performance.now() - started), detectedLanguages,
    overallPassed: gatesPassed && diff.status === "known" && errors.length === 0, errors,
    gates: { typecheck, duneAstLinter: { ...dune, violationCount: dune.violations.length }, deslopEngine: { ...deslop, issueCount: deslop.issues.length }, safetyAndSecretGate: { ...safety, findingCount: safety.findings.length }, tddContractLock: tdd, unitAndContractTests: { ...tests, summary: tests.passed ? "All configured test commands passed." : tests.output } },
    provenance: { ...provenance, sourceTreeHash, nodeVersion: process.version, toolVersion: "3.0.0" },
    dependencyGraphSummary: { totalMappedFiles: graph.totalFiles, unresolvedImportCount: graph.unresolvedImports.length }, phase3Orchestration: diff
  });
  persistEvidence(rootDir, artifact);
  if (!options.silent) {
    for (const [name, result] of Object.entries(artifact.gates)) console.log(name + ": " + (result.passed ? "PASS" : "FAIL"));
    console.log("Review: " + diff.recommendedTier + " — " + diff.routingDecision);
    console.log("Control Glass: " + (artifact.overallPassed ? "PASSED" : "FAILED"));
    if (!artifact.overallPassed) console.error(JSON.stringify(artifact, null, 2));
  }
  return artifact;
}

if (isDirectExecution(import.meta.url)) {
  if (!runControlGlass().overallPassed) process.exitCode = 1;
}
