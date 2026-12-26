import { describe, expect, it } from "vitest";
import { analyzeDiffAndTier, readEvidenceRun, runControlGlass } from "../src/index.js";
import { commands, project } from "./operational-fixtures.contract.js";
import { git, write } from "./review-fixtures.contract.js";

const input = "config/deep/input file.txt";
const ui = "src/ui/view.ts";
const target = { baseRef: "HEAD", headRef: "HEAD", silent: true };
const flagsError = "GIT_INDEX_FLAGS_UNSAFE";

describe("Git index flags and verification inputs", () => {
  for (const flag of ["assume-unchanged", "skip-worktree"]) {
    it.each(["local", "explicit"])("blocks " + flag + " before %s commands and preserves user flags", mode => {
      const root = project({ [input]: "one" });
      git(root, "update-index", "--" + flag, "--", input);
      write(root, input, "two");
      const before = git(root, "ls-files", "-v", "--", input);
      expect(git(root, "status", "--porcelain")).toBe("");
      const report = runControlGlass(root, mode === "explicit" ? target : { silent: true });
      expect(report.errors).toContain(flagsError);
      expect(report.overallPassed).toBe(false);
      expect(report.gates.typecheck.commands).toEqual([]);
      expect(report.gates.unitAndContractTests.commands).toEqual([]);
      expect(report.provenance).toMatchObject({ verifiedHead: null, snapshotVerified: false });
      expect(readEvidenceRun(root, report.runId)).toEqual(report);
      expect(git(root, "ls-files", "-v", "--", input)).toBe(before);
    }, 20_000);
  }

  it("withholds auto-merge when an unrelated flagged input is hidden", () => {
    const root = project({ [input]: "one", [ui]: "export const value = 1;\n" });
    git(root, "update-index", "--assume-unchanged", "--", input);
    write(root, input, "two");
    write(root, ui, "export const value=1;\n");
    const diff = analyzeDiffAndTier(root, undefined, { gatesPassed: true });
    expect(diff.routingDecision).not.toContain("AUTO-MERGE ELIGIBLE");
    expect(diff.errors).toContain(flagsError);
  }, 15_000);

  it("requires flags to be cleared even on unchanged files and recovers afterwards", () => {
    const root = project({ [input]: "one" });
    git(root, "update-index", "--skip-worktree", "--", input);
    expect(runControlGlass(root, target).errors).toContain(flagsError);
    git(root, "update-index", "--no-skip-worktree", "--", input);
    expect(runControlGlass(root, target).overallPassed).toBe(true);
  }, 25_000);
});

function watched(script: string, entries: Record<string, string>) {
  const root = project({
    ...entries,
    "control-glass.config.json": JSON.stringify({ ...commands, testCommands: ["node change.cjs"] }),
    "change.cjs": "const fs = require('node:fs');\n" + script
  });
  const report = runControlGlass(root, target);
  expect(report.gates.unitAndContractTests.passed).toBe(true);
  expect(git(root, "status", "--porcelain")).toBe("");
  return report;
}

describe("Watcher distinguishes directory exclusions from ordinary files", () => {
  it.each(["coverage", "nested/dist", "nested/.cache", "nested/node_modules"])("detects restored file %s", file => {
    const name = JSON.stringify(file);
    const report = watched("fs.writeFileSync(" + name + ", 'changed'); fs.writeFileSync(" + name + ", 'original');", { [file]: "original" });
    expect(report.errors).toContain("SOURCE_CHANGED_DURING_VERIFICATION");
    expect(report.overallPassed).toBe(false);
    expect(report.provenance).toMatchObject({ verifiedHead: null, snapshotVerified: false });
  }, 20_000);

  it("detects a short-lived ordinary file with an excluded directory name", () => {
    const report = watched("fs.writeFileSync('coverage', 'temp'); fs.unlinkSync('coverage');", {});
    expect(report.errors).toContain("SOURCE_CHANGED_DURING_VERIFICATION");
    expect(report.overallPassed).toBe(false);
  }, 20_000);

  it("allows existing and newly created output directories", () => {
    const report = watched("fs.mkdirSync('coverage'); for(const dir of ['coverage','nested/dist']) { fs.writeFileSync(dir+'/out','x'); fs.unlinkSync(dir+'/out'); }", { "nested/dist/keep": "original" });
    expect(report.errors).toEqual([]);
    expect(report.overallPassed).toBe(true);
    expect(report.provenance.snapshotVerified).toBe(true);
  }, 20_000);
});
