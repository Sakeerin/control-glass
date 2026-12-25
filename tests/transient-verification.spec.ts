import { describe, expect, it } from "vitest";
import { readEvidenceRun, runControlGlass } from "../src/index.js";
import { commands, project } from "./operational-fixtures.contract.js";
import { git } from "./review-fixtures.contract.js";

function fixture(script: string, gate = "testCommands") {
  return project({
    "src/ui/view.ts": "export const value = 1;\n",
    "config/deep/data.bin": "original",
    "control-glass.config.json": JSON.stringify({ ...commands, [gate]: ["node change.cjs"] }),
    "change.cjs": [
      "const fs = require('node:fs');",
      "const git = (...args) => require('node:child_process').execFileSync('git', args, { encoding: 'utf8' }).trim();",
      "function restore(file) { const old = fs.readFileSync(file); fs.writeFileSync(file, 'temporary'); fs.writeFileSync(file, old); }",
      script
    ].join("\n")
  });
}

function checkRejected(root: string, error: string) {
  const report = runControlGlass(root, { baseRef: "HEAD", headRef: "HEAD", silent: true });
  expect(report.gates.typecheck.passed).toBe(true);
  expect(report.gates.unitAndContractTests.passed).toBe(true);
  expect(git(root, "status", "--porcelain")).toBe("");
  expect(report.errors).toContain(error);
  expect(report.overallPassed).toBe(false);
  expect(report.provenance).toMatchObject({ snapshotVerified: false, verifiedHead: null });
  expect(report.phase3Orchestration.routingDecision).not.toContain("AUTO-MERGE ELIGIBLE");
  expect(readEvidenceRun(root, report.runId)).toEqual(report);
}

describe("Transient verification changes", () => {
  it.each([
    ["source during typecheck", "restore('src/ui/view.ts');", "staticCheckCommands"],
    ["nested binary", "restore('config/deep/data.bin');", "testCommands"],
    ["test lock", "restore('.control-glass/tdd-lock.json');", "testCommands"],
    ["temporary input", "fs.writeFileSync('config/deep/temp.yaml', 'x'); fs.unlinkSync('config/deep/temp.yaml');", "testCommands"],
    ["rename and restore", "fs.renameSync('src/ui/view.ts', 'saved'); fs.renameSync('saved', 'src/ui/view.ts');", "testCommands"]
  ])("rejects %s even when final bytes match", (_name, script, gate) => {
    checkRejected(fixture(script, gate), "SOURCE_CHANGED_DURING_VERIFICATION");
  }, 20_000);

  it("rejects a staged mode change restored without touching the working file", () => {
    checkRejected(fixture("for (const mode of ['+x', '-x']) git('update-index', '--chmod=' + mode, 'src/ui/view.ts');"), "GIT_SNAPSHOT_CHANGED");
  }, 20_000);

  it("rejects a temporary HEAD switch to another branch at the same commit", () => {
    const root = fixture("const ref = git('symbolic-ref', 'HEAD'); git('symbolic-ref', 'HEAD', 'refs/heads/transient-check'); git('symbolic-ref', 'HEAD', ref);");
    git(root, "branch", "transient-check");
    checkRejected(root, "GIT_SNAPSHOT_CHANGED");
  }, 20_000);

  it("allows read-only checks and generated output outside provenance", () => {
    const root = fixture("fs.readFileSync('src/ui/view.ts'); for (const dir of ['dist', '.cache', 'node_modules', '.control-glass/evidence']) { fs.mkdirSync(dir, {recursive:true}); fs.writeFileSync(dir + '/temp', 'x'); fs.unlinkSync(dir + '/temp'); }");
    const report = runControlGlass(root, { baseRef: "HEAD", headRef: "HEAD", silent: true });
    expect(report.errors).toEqual([]);
    expect(report.overallPassed).toBe(true);
    expect(report.provenance.snapshotVerified).toBe(true);
  }, 20_000);
});
