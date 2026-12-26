import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { auditEvidenceHistory, compareEvidenceRuns, listEvidenceHistory, readEvidenceRun, runControlGlass, type EmpiricalEvidenceArtifact } from "../src/index.js";
import { persistEvidence } from "../src/harness/evidence-history.js";
import { parseEvidence } from "../src/harness/evidence-schema.js";
import { cli, project } from "./operational-fixtures.contract.js";
import { commit, fixture, git, write } from "./review-fixtures.contract.js";

const file = "src/ui/view.ts";
const original = "export const value = 1;\n";
const formatted = "export const value=1;\n";
const auto = "AUTO-MERGE ELIGIBLE: All required gates passed for this low-risk diff.";
const owner = "TASK OWNER REVIEW REQUIRED.";
const expert = "SENIOR / DOMAIN EXPERT REVIEW REQUIRED.";
type Artifact = EmpiricalEvidenceArtifact;
type Review = Artifact["phase3Orchestration"];
let baseline: Artifact | undefined;

function eligible(): Artifact {
  if (!baseline) {
    const root = project({ [file]: original });
    write(root, file, formatted);
    commit(root, "format only");
    baseline = runControlGlass(root, { baseRef: "HEAD~1", headRef: "HEAD", silent: true });
  }
  return baseline;
}

function review(change: Partial<Review>): Artifact {
  const report = eligible();
  return { ...report, phase3Orchestration: { ...report.phase3Orchestration, ...change } };
}

function withoutSnapshot(report: Artifact): Artifact {
  const { gitHead, sourceTreeHash, nodeVersion, toolVersion } = report.provenance;
  return { ...report, provenance: { gitHead, sourceTreeHash, nodeVersion, toolVersion } };
}

describe("Evidence routing consistency", () => {
  it("keeps a verified formatting-only range eligible", () => {
    const report = eligible();
    expect(report.overallPassed).toBe(true);
    expect(report.phase3Orchestration.routingDecision).toBe(auto);
    expect(parseEvidence(report)).toEqual(report);
  }, 20_000);

  it.each(["Tier 1", "Tier 2"] as const)("rejects automatic approval for %s", recommendedTier => {
    expect(() => parseEvidence(review({ recommendedTier }))).toThrow("INCONSISTENT_EVIDENCE");
  });

  it.each(["src/core/contracts.ts", "src/ui/view.d.ts", "src/ui/../core/value.ts", "src/ui/view.css", "backend/service.ts"])("rejects automatic approval for %s", changed => {
    expect(() => parseEvidence(review({ changedFiles: [file, changed] }))).toThrow("INCONSISTENT_EVIDENCE");
  });

  it("rejects automatic approval without changes", () => {
    expect(() => parseEvidence(review({ changedFiles: [] }))).toThrow("INCONSISTENT_EVIDENCE");
  });

  it("rejects a downgraded impacted feature", () => {
    const impactedFeatures = [{ id: "billing", name: "Billing", tier: "Tier 2", riskReason: "payments" }] as const;
    expect(() => parseEvidence(review({ impactedFeatures, recommendedTier: "Tier 1", routingDecision: owner }))).toThrow("INCONSISTENT_EVIDENCE");
  });

  it("rejects owner review for a critical change even with a matching tier label", () => {
    expect(() => parseEvidence(review({ changedFiles: ["src/harness/cli.ts"], recommendedTier: "Tier 1", routingDecision: owner }))).toThrow("INCONSISTENT_EVIDENCE");
  });

  it("rejects a manual review decision inconsistent with its tier", () => {
    expect(() => parseEvidence(review({ recommendedTier: "Tier 2", routingDecision: owner }))).toThrow("INCONSISTENT_EVIDENCE");
  });

  it("rejects a noncanonical approval message", () => {
    expect(() => parseEvidence(review({ routingDecision: "AUTO-MERGE ELIGIBLE" }))).toThrow("INCONSISTENT_EVIDENCE");
  });

  it("rejects automatic approval despite a failed gate and matching overall failure", () => {
    const report = eligible();
    const gates = { ...report.gates, tddContractLock: { passed: false, violations: ["changed"] } };
    expect(() => parseEvidence({ ...report, gates, overallPassed: false })).toThrow("INCONSISTENT_EVIDENCE");
  });

  it("rejects automatic approval for an unavailable diff", () => {
    const report = review({ status: "unavailable", errors: ["DIFF_BASE_UNAVAILABLE"] });
    expect(() => parseEvidence({ ...report, overallPassed: false })).toThrow("INCONSISTENT_EVIDENCE");
  });

  it("rejects automatic approval after a reported snapshot change", () => {
    expect(() => parseEvidence({ ...eligible(), overallPassed: false, errors: ["GIT_SNAPSHOT_CHANGED"] })).toThrow("INCONSISTENT_EVIDENCE");
  });

  it("never treats an explicit head as pending local work", () => {
    const provenance = { ...eligible().provenance, verifiedHead: null, snapshotVerified: false, workingTreeDirty: true };
    expect(() => parseEvidence({ ...eligible(), provenance })).toThrow("INCONSISTENT_EVIDENCE");
  });

  it("rejects a clean checkout claiming changed files without a comparison range", () => {
    const provenance = { ...eligible().provenance, requestedHead: null, baseCommit: null, mergeBase: null };
    expect(() => parseEvidence({ ...eligible(), provenance })).toThrow("INCONSISTENT_EVIDENCE");
  });

  it("retains legacy manual evidence without trusting legacy auto-approval", () => {
    const manual = withoutSnapshot(review({ recommendedTier: "Tier 2", routingDecision: expert }));
    expect(parseEvidence(manual)).toEqual(manual);
    expect(() => parseEvidence(withoutSnapshot(eligible()))).toThrow("INCONSISTENT_EVIDENCE");
  });

  it.each(["unstaged", "staged", "base only"])("keeps local formatting eligible for %s changes without certifying HEAD", mode => {
    const root = project({ [file]: original });
    write(root, file, formatted);
    if (mode === "staged") git(root, "add", "--", file);
    const report = runControlGlass(root, mode === "base only" ? { silent: true, baseRef: "HEAD" } : { silent: true });
    expect(report.overallPassed).toBe(true);
    expect(report.phase3Orchestration.recommendedTier).toBe("Tier 0");
    expect(report.phase3Orchestration.routingDecision).toBe(auto);
    expect(report.provenance).toMatchObject({
      gitHead: git(root, "rev-parse", "HEAD"), requestedHead: null, workingTreeDirty: true,
      verifiedHead: null, snapshotVerified: false
    });
    expect(readEvidenceRun(root, report.runId)).toEqual(report);
    expect(auditEvidenceHistory(root).passed).toBe(true);
  }, 20_000);

  it("does not grant local eligibility for staged logic hidden by formatting", () => {
    const root = project({ [file]: original });
    write(root, file, "export const value = 2;\n");
    git(root, "add", "--", file);
    write(root, file, formatted);
    const report = runControlGlass(root, { silent: true });
    expect(report.overallPassed).toBe(true);
    expect(report.phase3Orchestration).toMatchObject({ recommendedTier: "Tier 1", routingDecision: owner });
    expect(readEvidenceRun(root, report.runId)).toEqual(report);
  }, 20_000);

  it("rejects local auto-approval when a gate fails", () => {
    const root = project({ [file]: original, "control-glass.config.json": JSON.stringify({
      staticCheckCommands: ["node --version"], testCommands: ["node -e \"process.exit(1)\""]
    }) });
    write(root, file, formatted);
    const report = runControlGlass(root, { silent: true });
    expect(report.overallPassed).toBe(false);
    expect(report.phase3Orchestration.recommendedTier).toBe("Tier 0");
    expect(report.phase3Orchestration.routingDecision).not.toContain("AUTO-MERGE ELIGIBLE");
    expect(readEvidenceRun(root, report.runId)).toEqual(report);
    expect(() => parseEvidence({ ...report, phase3Orchestration: { ...report.phase3Orchestration, routingDecision: auto } })).toThrow("INCONSISTENT_EVIDENCE");
  }, 20_000);

  it("rejects invalid routing before writing the record, latest report or index", () => {
    const root = fixture();
    expect(() => persistEvidence(root, review({ recommendedTier: "Tier 2" }))).toThrow("INCONSISTENT_EVIDENCE");
    expect(fs.existsSync(path.join(root, ".control-glass"))).toBe(false);
  });

  it("rejects contradictory history across read, list, compare, audit and CLI", () => {
    const root = fixture();
    const report = review({ recommendedTier: "Tier 2" });
    write(root, ".control-glass/evidence/" + report.runId + ".json", JSON.stringify(report));
    expect(() => readEvidenceRun(root, report.runId)).toThrow("INCONSISTENT_EVIDENCE");
    expect(() => compareEvidenceRuns(root, report.runId, report.runId)).toThrow("INCONSISTENT_EVIDENCE");
    for (const result of [listEvidenceHistory(root), auditEvidenceHistory(root)]) {
      expect(result).toMatchObject({ passed: false, runs: [], issues: [{ code: "INVALID_EVIDENCE_RECORD" }] });
    }
    const result = cli(root, ["history", "audit", "--json"]);
    expect(result.status).toBe(1);
    expect(JSON.parse(result.stdout)).toMatchObject({ passed: false, runs: [] });
  }, 20_000);
});
