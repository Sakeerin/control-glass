import fs from "node:fs";
import path from "node:path";
import { createRunId, REPORT_SCHEMA_VERSION, type RunId } from "../core/operations/contracts.js";
import type { EmpiricalEvidenceArtifact, GateStatus } from "./control-glass.js";
import type { ReviewTier } from "./diff-reviewer.js";
import { parseEvidence } from "./evidence-schema.js";
import { writeJsonArtifact } from "./artifact-writer.js";
import { redactReportStrings } from "./secret-redaction.js";

const MAX_EVIDENCE_BYTES = 16 * 1024 * 1024;

export interface EvidenceHistoryOptions { readonly limit?: number; }
export interface EvidenceHistoryEntry { readonly runId: RunId; readonly timestamp: string; readonly overallPassed: boolean; }
export interface EvidenceHistoryReport {
  readonly schemaVersion: typeof REPORT_SCHEMA_VERSION;
  readonly passed: boolean;
  readonly runs: readonly EvidenceHistoryEntry[];
  readonly issues: readonly { readonly code: "INVALID_EVIDENCE_RECORD"; readonly file: string }[];
}

type EvidenceGate = keyof EmpiricalEvidenceArtifact["gates"];
type EvidenceGateResult = EmpiricalEvidenceArtifact["gates"][EvidenceGate];
const EVIDENCE_GATES = ["typecheck", "duneAstLinter", "deslopEngine", "safetyAndSecretGate", "tddContractLock", "unitAndContractTests"] as const satisfies readonly EvidenceGate[];

export interface EvidenceComparisonRun extends EvidenceHistoryEntry {
  readonly durationMs: number;
  readonly sourceTreeHash: string;
  readonly gitHead: string | null;
  readonly reviewTier: ReviewTier;
}

export interface EvidenceGateComparison {
  readonly gate: EvidenceGate;
  readonly beforePassed: boolean;
  readonly afterPassed: boolean;
  readonly beforeStatus: GateStatus;
  readonly afterStatus: GateStatus;
  readonly changed: boolean;
  readonly beforeDurationMs: number | null;
  readonly afterDurationMs: number | null;
  readonly durationDeltaMs: number | null;
}

export interface EvidenceComparisonReport {
  readonly schemaVersion: typeof REPORT_SCHEMA_VERSION;
  readonly before: EvidenceComparisonRun;
  readonly after: EvidenceComparisonRun;
  readonly overallChanged: boolean;
  readonly sourceChanged: boolean;
  readonly durationDeltaMs: number;
  readonly gates: readonly EvidenceGateComparison[];
}

function safePath(rootDir: string, ...parts: string[]): string {
  let current = path.resolve(rootDir);
  for (const part of [".control-glass", ...parts]) {
    current = path.join(current, part);
    const stat = fs.lstatSync(current, { throwIfNoEntry: false });
    if (stat?.isSymbolicLink()) throw new Error("UNSAFE_EVIDENCE_PATH");
  }
  return current;
}

export function persistEvidence(rootDir: string, artifact: EmpiricalEvidenceArtifact): void {
  const parsed = createRunId(artifact.runId);
  if (!parsed.ok) throw new Error("INVALID_RUN_ID");
  const directory = safePath(rootDir, "evidence");
  const record = safePath(rootDir, "evidence", parsed.value + ".json");
  const latest = safePath(rootDir, "evidence-latest.json");
  fs.mkdirSync(directory, { recursive: true });
  writeJsonArtifact(record, artifact, { exclusive: true, maxBytes: MAX_EVIDENCE_BYTES });
  writeJsonArtifact(latest, artifact, { maxBytes: MAX_EVIDENCE_BYTES });
}

export function readEvidenceRun(rootDir: string, runId: RunId): EmpiricalEvidenceArtifact {
  const parsed = createRunId(runId);
  if (!parsed.ok) throw new Error("INVALID_RUN_ID");
  const record = safePath(rootDir, "evidence", parsed.value + ".json");
  const descriptor = fs.openSync(record, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    const stat = fs.fstatSync(descriptor);
    if (!stat.isFile() || stat.size > MAX_EVIDENCE_BYTES) throw new Error("INVALID_EVIDENCE_RECORD");
    const evidence = parseEvidence(JSON.parse(fs.readFileSync(descriptor, "utf8")));
    if (evidence.runId !== parsed.value) throw new Error("INVALID_EVIDENCE_RECORD");
    return redactReportStrings(evidence);
  } finally { fs.closeSync(descriptor); }
}

function comparisonRun(artifact: EmpiricalEvidenceArtifact): EvidenceComparisonRun {
  return {
    runId: artifact.runId,
    timestamp: artifact.timestamp,
    overallPassed: artifact.overallPassed,
    durationMs: artifact.durationMs,
    sourceTreeHash: artifact.provenance.sourceTreeHash,
    gitHead: artifact.provenance.gitHead,
    reviewTier: artifact.phase3Orchestration.recommendedTier
  };
}

function gateDuration(gate: EvidenceGateResult): number | null {
  if (!("commands" in gate) || gate.commands.length === 0) return null;
  return gate.commands.reduce((duration, command) => duration + command.durationMs, 0);
}

export function compareEvidenceRuns(rootDir: string, beforeRunId: RunId, afterRunId: RunId): EvidenceComparisonReport {
  const original = readEvidenceRun(rootDir, beforeRunId);
  const updated = beforeRunId === afterRunId ? original : readEvidenceRun(rootDir, afterRunId);
  const before = comparisonRun(original);
  const after = comparisonRun(updated);
  const gates = EVIDENCE_GATES.map((gate): EvidenceGateComparison => {
    const previous = original.gates[gate];
    const current = updated.gates[gate];
    const beforeStatus = "status" in previous ? previous.status : previous.passed ? "passed" : "failed";
    const afterStatus = "status" in current ? current.status : current.passed ? "passed" : "failed";
    const beforeDurationMs = gateDuration(previous);
    const afterDurationMs = gateDuration(current);
    return {
      gate, beforePassed: previous.passed, afterPassed: current.passed, beforeStatus, afterStatus,
      changed: previous.passed !== current.passed || beforeStatus !== afterStatus,
      beforeDurationMs, afterDurationMs,
      durationDeltaMs: beforeDurationMs === null || afterDurationMs === null ? null : afterDurationMs - beforeDurationMs
    };
  });
  return {
    schemaVersion: REPORT_SCHEMA_VERSION, before, after, gates,
    overallChanged: before.overallPassed !== after.overallPassed,
    sourceChanged: before.sourceTreeHash !== after.sourceTreeHash,
    durationDeltaMs: after.durationMs - before.durationMs
  };
}

export function listEvidenceHistory(rootDir: string = process.cwd(), options: EvidenceHistoryOptions = {}): EvidenceHistoryReport {
  const limit = options.limit ?? 20;
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new Error("INVALID_HISTORY_LIMIT");
  const directory = safePath(rootDir, "evidence");
  const runs: EvidenceHistoryEntry[] = [];
  const issues: { code: "INVALID_EVIDENCE_RECORD"; file: string }[] = [];
  if (fs.existsSync(directory)) {
    for (const file of fs.readdirSync(directory).sort()) {
      if (!file.endsWith(".json")) continue;
      const parsed = createRunId(file.slice(0, -5));
      try {
        if (!parsed.ok) throw new Error("INVALID_RUN_ID");
        const artifact = readEvidenceRun(rootDir, parsed.value);
        runs.push({ runId: artifact.runId, timestamp: artifact.timestamp, overallPassed: artifact.overallPassed });
      } catch (error: unknown) {
        if (error instanceof Error && error.message === "UNSAFE_EVIDENCE_PATH") throw error;
        issues.push({ code: "INVALID_EVIDENCE_RECORD", file });
      }
    }
  }
  runs.sort((left, right) => Date.parse(right.timestamp) - Date.parse(left.timestamp) || right.runId.localeCompare(left.runId));
  return redactReportStrings({ schemaVersion: REPORT_SCHEMA_VERSION, passed: issues.length === 0, runs: runs.slice(0, limit), issues });
}
