import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import * as api from "../src/index.js";
import type { RunId } from "../src/core/operations/contracts.js";
import type { DeslopPreviewReport, EmpiricalEvidenceArtifact } from "../src/index.js";
import { cli, rpc, runId, tree } from "./operational-fixtures.contract.js";
import { commit, fixture, git, repository, write } from "./review-fixtures.contract.js";

const beforeRunId = runId("12345678-1234-4234-8234-123456789abc");
const afterRunId = runId("22345678-1234-4234-8234-123456789abc");
const missingRunId = runId("32345678-1234-4234-8234-123456789abc");
const operations = api as typeof api & {
  compareEvidenceRuns(root: string, before: RunId, after: RunId): object;
  previewDeslop(root: string, options: { readonly changedOnly: true }): DeslopPreviewReport;
};

function savedRun(runId: RunId, passed: boolean, durationMs: number): EmpiricalEvidenceArtifact {
  const status = passed ? "passed" : "failed";
  const diagnostic = "internal-command-log";
  const commands = [{ command: "npm test", passed, status, durationMs, stdout: diagnostic, stderr: "", output: diagnostic, exitCode: passed ? 0 : 1 }] as const;
  return {
    schemaVersion: "1.0.0", runId, timestamp: "2026-11-01T00:00:00.000Z", durationMs: durationMs + 10,
    detectedLanguages: ["typescript"], overallPassed: passed, errors: [],
    gates: {
      typecheck: passed
        ? { passed: true, status: "passed", output: diagnostic, commands }
        : { passed: false, status: "skipped", output: "No configured command.", commands: [] },
      duneAstLinter: { passed: true, checkedFiles: 0, violationCount: 0, violations: [] },
      deslopEngine: { passed: true, scannedFiles: 0, cleanedCommentCount: 0, issueCount: 0, issues: [] },
      safetyAndSecretGate: { passed: true, scannedFiles: 0, findingCount: 0, findings: [] },
      tddContractLock: { passed: true, violations: [] },
      unitAndContractTests: { passed, status, output: diagnostic, commands, summary: diagnostic }
    },
    provenance: { gitHead: "a".repeat(40), sourceTreeHash: (passed ? "a" : "b").repeat(64), nodeVersion: "v22.0.0", toolVersion: "3.0.0" },
    dependencyGraphSummary: { totalMappedFiles: 0, unresolvedImportCount: 0 },
    phase3Orchestration: { status: "known", changedFiles: [], impactedFeatures: [], routingDecision: "review", recommendedTier: "Tier 1", errors: [] }
  };
}

function history(): string {
  return fixture({
    [`.control-glass/evidence/${beforeRunId}.json`]: JSON.stringify(savedRun(beforeRunId, true, 20)),
    [`.control-glass/evidence/${afterRunId}.json`]: JSON.stringify(savedRun(afterRunId, false, 35)),
    ".control-glass/evidence/unrelated.json": "{"
  });
}

const changed = { changedOnly: true } as const;
const source = (value: number): string => `export const sample = ${value}; // explanation\n`;

describe("Saved run comparison", () => {
  it("compares only the requested records and reports signed duration changes without raw logs", () => {
    const root = history();
    const filesBefore = tree(root);
    const report = operations.compareEvidenceRuns(root, beforeRunId, afterRunId);
    expect(report).toMatchObject({
      schemaVersion: "1.0.0", before: { runId: beforeRunId, overallPassed: true }, after: { runId: afterRunId, overallPassed: false },
      sourceChanged: true, overallChanged: true, durationDeltaMs: 15,
      gates: expect.arrayContaining([
        expect.objectContaining({ gate: "unitAndContractTests", beforePassed: true, afterPassed: false, beforeStatus: "passed", afterStatus: "failed", changed: true, beforeDurationMs: 20, afterDurationMs: 35, durationDeltaMs: 15 }),
        expect.objectContaining({ gate: "duneAstLinter", changed: false, durationDeltaMs: null }),
        expect.objectContaining({ gate: "typecheck", durationDeltaMs: null })
      ])
    });
    expect(JSON.stringify(report)).not.toContain("internal-command-log");
    expect(operations.compareEvidenceRuns(root, afterRunId, beforeRunId)).toMatchObject({ durationDeltaMs: -15 });
    expect(operations.compareEvidenceRuns(root, beforeRunId, beforeRunId)).toMatchObject({ overallChanged: false, sourceChanged: false, durationDeltaMs: 0 });
    expect(tree(root)).toEqual(filesBefore);
  });

  it("rejects a missing or damaged selected record", () => {
    const root = history();
    expect(() => operations.compareEvidenceRuns(root, beforeRunId, missingRunId)).toThrow(/ENOENT|EVIDENCE_RUN_NOT_FOUND/);
    write(root, `.control-glass/evidence/${afterRunId}.json`, "{");
    expect(() => operations.compareEvidenceRuns(root, beforeRunId, afterRunId)).toThrow();
  });

  it("prints human and JSON comparisons with a successful operation exit when a saved run failed", () => {
    const root = history();
    const human = cli(root, ["history", "compare", beforeRunId, afterRunId]);
    expect(human.status).toBe(0);
    expect(human.stdout).toContain(beforeRunId);
    expect(human.stdout).toContain("unitAndContractTests");
    const json = cli(root, ["history", "compare", beforeRunId.toUpperCase(), afterRunId, "--json"]);
    expect(json.status).toBe(0);
    expect(json.stderr).toBe("");
    expect(JSON.parse(json.stdout)).toMatchObject({ before: { runId: beforeRunId }, after: { overallPassed: false }, durationDeltaMs: 15 });
  }, 20_000);

  it.each([[beforeRunId], ["../outside", afterRunId], [beforeRunId, afterRunId, "--limit", "1"]])("returns a JSON error for invalid compare arguments %s", (...args) => {
    const result = cli(history(), ["history", "compare", ...args, "--json"]);
    expect(result.status).toBe(1);
    expect(result.stderr).toBe("");
    expect(JSON.parse(result.stdout)).toMatchObject({ error: { code: expect.any(String) } });
  }, 20_000);

  it("exposes comparison through MCP with strict arguments", () => {
    const root = history();
    const good = rpc(root, "control_glass_evidence_compare", { beforeRunId, afterRunId });
    expect(good.isError).toBe(false);
    expect(good.payload).toMatchObject({ overallChanged: true, durationDeltaMs: 15 });
    expect(rpc(root, "control_glass_evidence_compare", { beforeRunId, afterRunId: "../outside" }).response?.error?.code).toBe(-32602);
  });
});

describe("Changed-only Deslop preview", () => {
  it("scans staged, unstaged and untracked source, excluding unchanged errors, deletes and ignored paths", () => {
    const root = repository({ ".gitignore": "ignored/\n", "staged.ts": source(0), "unstaged.ts": source(0), "old.ts": source(0), "deleted.ts": source(0), "unchanged.ts": "export const bad = ;\n" });
    commit(root, "baseline");
    write(root, "staged.ts", source(1));
    git(root, "add", "staged.ts");
    git(root, "mv", "old.ts", "new name.ts");
    write(root, "unstaged.ts", source(2));
    write(root, "ไทย.ts", source(3));
    write(root, "ignored/value.ts", source(4));
    fs.unlinkSync(path.join(root, "deleted.ts"));
    const filesBefore = tree(root);
    const report = operations.previewDeslop(root, changed);
    expect(report).toMatchObject({ passed: true, scannedFiles: 4, proposedCommentCount: 4 });
    expect(report.changes.map(item => item.file).sort()).toEqual(["new name.ts", "staged.ts", "unstaged.ts", "ไทย.ts"].sort());
    expect(report.changes.every(item => item.applicable)).toBe(true);
    expect(tree(root)).toEqual(filesBefore);
  }, 20_000);

  it("returns an empty preview for a clean tree and fails explicitly outside Git", () => {
    const root = repository({ "existing.ts": source(0) });
    commit(root, "baseline");
    expect(operations.previewDeslop(root, changed)).toMatchObject({ passed: true, changes: [], scannedFiles: 0 });
    expect(() => operations.previewDeslop(fixture({ "existing.ts": source(0) }), changed)).toThrow(/GIT_STATUS_UNAVAILABLE/);
  });

  it("keeps a subdirectory preview inside that subdirectory", () => {
    const root = repository({ "inside/original.ts": source(0), "outside.ts": source(0) });
    commit(root, "baseline");
    write(root, "inside/original.ts", source(1));
    write(root, "outside.ts", source(2));
    const report = operations.previewDeslop(path.join(root, "inside"), changed);
    expect(report.changes.map(item => item.file)).toEqual(["original.ts"]);
  });

  it("prints only changed patches on CLI stdout and rejects --changed with --fix", () => {
    const root = repository({ "unchanged.ts": source(0) });
    commit(root, "baseline");
    write(root, "changed.ts", source(1));
    const filesBefore = tree(root);
    const result = cli(root, ["deslop", "--preview", "--changed"]);
    expect(result.status).toBe(0);
    expect(result.stdout).toMatch(/^--- a\/changed\.ts\n/);
    expect(result.stdout).not.toContain("unchanged.ts");
    expect(cli(root, ["deslop", "--fix", "--changed"]).status).toBe(1);
    expect(tree(root)).toEqual(filesBefore);
  }, 20_000);

  it("exposes changed-only preview through MCP with no fix mode", () => {
    const root = repository({ "stable.ts": source(0) });
    commit(root, "baseline");
    write(root, "edited.ts", source(1));
    expect(rpc(root, "control_glass_deslop", { preview: true, changedOnly: true }).payload).toMatchObject({ scannedFiles: 1, changes: [expect.objectContaining({ file: "edited.ts" })] });
    expect(rpc(root, "control_glass_deslop", { changedOnly: true }).response?.error?.code).toBe(-32602);
  });
});
