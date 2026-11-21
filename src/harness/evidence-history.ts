import fs from "node:fs";
import path from "node:path";
import { createRunId, REPORT_SCHEMA_VERSION, type RunId } from "../core/operations/contracts.js";
import type { EmpiricalEvidenceArtifact } from "./control-glass.js";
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
