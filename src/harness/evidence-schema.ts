import { z } from "zod";
import { createRunId, REPORT_SCHEMA_VERSION } from "../core/operations/contracts.js";
import type { CommandGateResult, EmpiricalEvidenceArtifact } from "./control-glass.js";
import { consistentRouting } from "./review-policy.js";

const count = z.number().int().nonnegative();
const commit = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/).nullable().optional();
const strings = z.array(z.string());
const status = z.enum(["passed", "failed", "skipped", "error"]);
const tier = z.enum(["Tier 0", "Tier 1", "Tier 2"]);
const command = z.object({ command: z.string(), passed: z.boolean(), status, output: z.string(), stdout: z.string(), stderr: z.string(), outputTruncated: z.boolean().optional(), exitCode: z.number().int().nullable(), durationMs: count });
const commandGate = z.object({ passed: z.boolean(), status, output: z.string(), commands: z.array(command) });
const language = z.enum(["typescript", "python", "go", "php"]);
const lint = z.object({ file: z.string(), language: language.optional(), line: count, ruleId: z.enum(["DUNE_NO_COMMENTS", "DUNE_NO_LINTER_SUPPRESSION", "DUNE_BOUNDARY_VIOLATION", "DUNE_NO_EXPLICIT_ANY", "DUNE_NO_TYPE_ASSERTION_ESCAPE", "DUNE_NO_CONSOLE_IN_DOMAIN", "DUNE_PHP_STRICT_TYPES_REQUIRED", "DUNE_INVALID_CONFIGURATION", "DUNE_INVALID_SYNTAX"]), message: z.string() });
const slop = z.object({ file: z.string(), line: count, kind: z.enum(["COMMENT_SLOP", "EMPTY_CATCH_BLOCK", "TRIVIAL_PASS_THROUGH_WRAPPER", "DEBUG_LEFTOVER", "SWALLOWED_ERROR_RESULT", "INVALID_SOURCE"]), description: z.string() });
const safety = z.object({ file: z.string(), line: count, category: z.enum(["SECRET_LEAK", "DESTRUCTIVE_COMMAND", "UNSAFE_EXECUTION", "INVALID_TEXT_ENCODING"]), detail: z.string() });
const evidence = z.object({
  schemaVersion: z.literal(REPORT_SCHEMA_VERSION),
  runId: z.string().transform((value, context) => {
    const parsed = createRunId(value);
    if (parsed.ok) return parsed.value;
    context.addIssue({ code: z.ZodIssueCode.custom, message: "INVALID_RUN_ID" });
    return z.NEVER;
  }),
  timestamp: z.string().datetime(), durationMs: count,
  detectedLanguages: z.array(language),
  overallPassed: z.boolean(), errors: strings,
  gates: z.object({
    typecheck: commandGate,
    duneAstLinter: z.object({ passed: z.boolean(), checkedFiles: count, violations: z.array(lint), violationCount: count }),
    deslopEngine: z.object({ passed: z.boolean(), scannedFiles: count, cleanedCommentCount: count, issues: z.array(slop), issueCount: count }),
    safetyAndSecretGate: z.object({ passed: z.boolean(), scannedFiles: count, findings: z.array(safety), findingCount: count }),
    tddContractLock: z.object({ passed: z.boolean(), violations: strings }),
    unitAndContractTests: commandGate.extend({ summary: z.string() })
  }),
  provenance: z.object({
    gitHead: z.string().nullable(), sourceTreeHash: z.string(), nodeVersion: z.string(), toolVersion: z.string(),
    baseCommit: commit, mergeBase: commit, requestedHead: commit, verifiedHead: commit,
    workingTreeDirty: z.boolean().nullable().optional(), snapshotVerified: z.boolean().optional()
  }),
  dependencyGraphSummary: z.object({ totalMappedFiles: count, unresolvedImportCount: count }),
  phase3Orchestration: z.object({ changedFiles: strings, impactedFeatures: z.array(z.object({ id: z.string(), name: z.string(), tier, riskReason: z.string() })), recommendedTier: tier, routingDecision: z.string(), status: z.enum(["known", "unavailable"]), errors: strings })
});

function consistentCommandGate(gate: CommandGateResult): boolean {
  if (gate.passed !== (gate.status === "passed")) return false;
  if (gate.commands.length === 0) return gate.status === "skipped" || gate.status === "error";
  for (const command of gate.commands) {
    if (command.passed !== (command.status === "passed") || command.status === "skipped") return false;
    if (command.passed && command.exitCode !== 0) return false;
    if (command.status === "failed" && (command.exitCode === 0 || command.exitCode === null)) return false;
  }
  const expected = gate.commands.some(command => command.status === "error") ? "error"
    : gate.commands.every(command => command.passed) ? "passed" : "failed";
  return gate.status === expected;
}

export function parseEvidence(value: unknown): EmpiricalEvidenceArtifact {
  const parsed = evidence.parse(value);
  const gates = parsed.gates;
  if (gates.duneAstLinter.violationCount !== gates.duneAstLinter.violations.length || gates.deslopEngine.issueCount !== gates.deslopEngine.issues.length || gates.safetyAndSecretGate.findingCount !== gates.safetyAndSecretGate.findings.length) throw new Error("INVALID_EVIDENCE_COUNTS");
  const diff = parsed.phase3Orchestration;
  const passed = Object.values(gates).every(gate => gate.passed) && parsed.errors.length === 0 && diff.status === "known";
  const p = parsed.provenance;
  if (p.snapshotVerified === true) {
    if (!p.verifiedHead || p.verifiedHead !== p.gitHead || p.workingTreeDirty !== false ||
      (p.requestedHead && (p.requestedHead !== p.verifiedHead || !p.baseCommit || !p.mergeBase))) throw new Error("INCONSISTENT_EVIDENCE");
  } else if (p.verifiedHead || (passed && p.requestedHead)) throw new Error("INCONSISTENT_EVIDENCE");
  if (parsed.overallPassed !== passed || !consistentRouting(parsed) || (passed && !/^[a-f0-9]{64}$/.test(parsed.provenance.sourceTreeHash)) ||
    (diff.status === "known") !== (diff.errors.length === 0) ||
    !consistentCommandGate(gates.typecheck) || !consistentCommandGate(gates.unitAndContractTests) ||
    (gates.duneAstLinter.passed && gates.duneAstLinter.violationCount > 0) ||
    (gates.deslopEngine.passed && gates.deslopEngine.issueCount > 0) ||
    (gates.safetyAndSecretGate.passed && gates.safetyAndSecretGate.findingCount > 0) ||
    (gates.tddContractLock.passed && gates.tddContractLock.violations.length > 0)) throw new Error("INCONSISTENT_EVIDENCE");
  return parsed;
}
