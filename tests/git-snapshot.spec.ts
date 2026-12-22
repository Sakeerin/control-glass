import fs from "node:fs";
import { describe, expect, it } from "vitest";
import { analyzeDiffAndTier, readEvidenceRun, runControlGlass } from "../src/index.js";
import { cli, commands, project } from "./operational-fixtures.contract.js";
import { commit, git, write } from "./review-fixtures.contract.js";

const file = "src/ui/view.ts";
const original = "export const value = 1;\n";
const format = "export const value=1;\n";
const logic = "export const value = 2;\n";
const eligible = "AUTO-MERGE ELIGIBLE";

function range() {
  const root = project({ [file]: original });
  const baseRef = git(root, "rev-parse", "HEAD");
  write(root, file, format);
  commit(root, "format UI");
  return { root, baseRef, headRef: git(root, "rev-parse", "HEAD") };
}

describe("Git snapshot verification", () => {
  it.each([original, format])("reviews staged logic hidden by working copy %s", working => {
    const root = project({ [file]: original });
    write(root, file, logic);
    git(root, "add", file);
    write(root, file, working);
    const report = analyzeDiffAndTier(root, undefined, { gatesPassed: true });
    expect(report.recommendedTier).toBe("Tier 1");
    expect(report.routingDecision).not.toContain(eligible);
    expect(git(root, "show", ":" + file)).toBe(logic.trim());
  }, 15_000);

  it("blocks staged mode changes", () => {
    const root = project({ [file]: original });
    git(root, "update-index", "--chmod=+x", file);
    expect(analyzeDiffAndTier(root, undefined, { gatesPassed: true }).recommendedTier).toBe("Tier 1");
  }, 15_000);

  it("retains eligibility for staged formatting alone", () => {
    const root = project({ [file]: original });
    write(root, file, format);
    git(root, "add", file);
    expect(analyzeDiffAndTier(root, undefined, { gatesPassed: true }).routingDecision).toContain(eligible);
  }, 15_000);

  it("reviews staged logic in a range even if worktree restores requested content", () => {
    const { root, baseRef, headRef } = range();
    write(root, file, logic);
    git(root, "add", file);
    write(root, file, format);
    expect(analyzeDiffAndTier(root, undefined, { baseRef, headRef, gatesPassed: true }).recommendedTier).toBe("Tier 1");
  }, 15_000);

  it("keeps historical diff advisory and blocks execution on a different checkout", () => {
    const { root, baseRef, headRef } = range();
    write(root, "src/core/added.ts", logic);
    commit(root, "later implementation");
    const current = git(root, "rev-parse", "HEAD");
    const diff = analyzeDiffAndTier(root, undefined, { baseRef, headRef, gatesPassed: true });
    expect(diff).toMatchObject({ status: "known", changedFiles: [file] });
    expect(diff.routingDecision).not.toContain(eligible);
    const report = runControlGlass(root, { baseRef, headRef, silent: true });
    expect(report.overallPassed).toBe(false);
    expect(report.errors).toContain("HEAD_MISMATCH");
    expect(report.gates.typecheck.commands).toEqual([]);
    expect(report.gates.unitAndContractTests.commands).toEqual([]);
    expect(report.provenance).toMatchObject({ gitHead: current, requestedHead: headRef, verifiedHead: null, snapshotVerified: false });
    expect(readEvidenceRun(root, report.runId)).toEqual(report);
  }, 20_000);

  it.each(["staged", "unstaged", "untracked"])("refuses an explicit head with %s changes", kind => {
    const { root, baseRef } = range();
    write(root, kind === "untracked" ? "extra.txt" : file, logic);
    if (kind === "staged") git(root, "add", file);
    const report = runControlGlass(root, { baseRef, headRef: "HEAD", silent: true });
    expect(report.errors).toContain("DIRTY_TARGET_SNAPSHOT");
    expect(report.overallPassed).toBe(false);
    expect(report.provenance).toMatchObject({ workingTreeDirty: true, snapshotVerified: false });
    expect(report.phase3Orchestration.routingDecision).not.toContain(eligible);
  }, 20_000);

  it("records resolved commits for a clean verification and preserves them in history", () => {
    const { root, baseRef, headRef } = range();
    const report = runControlGlass(root, { baseRef: "HEAD~1", headRef: "HEAD", silent: true });
    expect(report.overallPassed).toBe(true);
    expect(report.phase3Orchestration.routingDecision).toContain(eligible);
    expect(report.provenance).toMatchObject({ baseCommit: baseRef, mergeBase: baseRef, requestedHead: headRef, verifiedHead: headRef, workingTreeDirty: false, snapshotVerified: true });
    expect(readEvidenceRun(root, report.runId)).toEqual(report);
  }, 20_000);

  it("detects index changes during verification even when source bytes stay unchanged", () => {
    const root = project({ [file]: original, "control-glass.config.json": JSON.stringify({ ...commands, testCommands: ["git add " + file] }) });
    write(root, file, format);
    const report = runControlGlass(root, { silent: true });
    expect(report.errors).toContain("GIT_SNAPSHOT_CHANGED");
    expect(report.overallPassed).toBe(false);
    expect(report.phase3Orchestration.routingDecision).not.toContain(eligible);
  }, 20_000);

  it("enforces CI head identity through JSON CLI and targets the checked-out SHA", () => {
    const { root, baseRef } = range();
    const result = cli(root, ["verify", "--json"], { CI: "true", CONTROL_GLASS_BASE_REF: baseRef, CONTROL_GLASS_HEAD_REF: baseRef });
    expect(result.status).toBe(1);
    expect(JSON.parse(result.stdout).errors).toContain("HEAD_MISMATCH");
    const workflow = fs.readFileSync(".github/workflows/control-glass.yml", "utf8");
    expect(workflow).toMatch(/CONTROL_GLASS_HEAD_REF: \$\{\{ github\.sha \}\}/);
  }, 25_000);
});
