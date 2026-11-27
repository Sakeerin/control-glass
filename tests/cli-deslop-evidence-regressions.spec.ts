import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { spawnSync } from "node:child_process";
import { runInNewContext } from "node:vm";
import { describe, expect, it, vi } from "vitest";
import { previewDeslop, runDeslopEngine } from "../src/harness/deslop.js";
import { runControlGlass, type EmpiricalEvidenceArtifact } from "../src/harness/control-glass.js";
import { compareEvidenceRuns, listEvidenceHistory, persistEvidence, readEvidenceRun } from "../src/harness/evidence-history.js";
import { cli, project, runId, tree } from "./operational-fixtures.contract.js";
import { fixture, write } from "./review-fixtures.contract.js";

describe("CLI and Deslop regressions", () => {
  it("executes the CLI through a linked directory and propagates a command failure", () => {
    const root = fixture();
    const alias = path.join(root, "alias");
    fs.symlinkSync(path.resolve("src/harness"), alias, "junction");
    const loader = pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href;
    const result = spawnSync(process.execPath, ["--import", loader, path.join(alias, "cli.ts"), "history", "compare", "invalid", "invalid", "--json"], { cwd: root, encoding: "utf8" });
    expect(result.status).toBe(1);
    expect(JSON.parse(result.stdout)).toMatchObject({ error: { code: "CLI_ERROR" } });
  }, 20_000);

  it.each(["\u2028", "\u2029"])("keeps the return value when removing a comment containing %j", separator => {
    const original = "function read() { return /*a" + separator + "b*/ 3; } read();";
    const root = fixture({ "value.ts": original });
    expect(runInNewContext(original)).toBeUndefined();
    expect(previewDeslop(root).changes[0]?.patch).toContain(separator);
    expect(runDeslopEngine(root, true).cleanedCommentCount).toBe(1);
    expect(runInNewContext(fs.readFileSync(path.join(root, "value.ts"), "utf8"))).toBeUndefined();
  });

  it.each([
    ["/* typedef int counter; */", 'import "C"'],
    ["// #define CG_COUNTER 1\n// typedef int counter;", 'import (\n "C"\n)'],
    ["// typedef int counter;", 'import (\n// typedef int counter;\n"C"\n)']
  ])("preserves a cgo preamble while removing an unrelated comment", (preamble, declaration) => {
    const grouped = declaration.includes("// typedef");
    const original = "package sample\n" + (grouped ? "" : preamble + "\n") + declaration + "\nvar Value C.counter\n// ordinary explanation\n";
    const root = fixture({ "go.mod": "module example.invalid/cgoprobe\n\ngo 1.22\n", "sample.go": original });
    expect(previewDeslop(root)).toMatchObject({ passed: true, proposedCommentCount: 1 });
    expect(runDeslopEngine(root, true)).toMatchObject({ passed: true, cleanedCommentCount: 1 });
    const fixed = fs.readFileSync(path.join(root, "sample.go"), "utf8");
    expect(fixed).toContain("typedef int counter;");
    expect(fixed).not.toContain("ordinary explanation");
    const env = { ...process.env, GOTOOLCHAIN: "local", GOWORK: "off", GOPROXY: "off" };
    const enabled = spawnSync("go", ["env", "CGO_ENABLED"], { cwd: root, env, encoding: "utf8" });
    expect(enabled.status).toBe(0);
    if (enabled.stdout.trim() === "1") {
      const build = spawnSync("go", ["build", "."], { cwd: root, env, encoding: "utf8", timeout: 90_000 });
      expect(build.status, build.stderr).toBe(0);
    }
  }, 100_000);
});

let baseline: EmpiricalEvidenceArtifact | undefined;
function record(n: number): EmpiricalEvidenceArtifact {
  baseline ??= runControlGlass(project(), { silent: true });
  expect(baseline.overallPassed).toBe(true);
  return { ...baseline, runId: runId("12345678-1234-4234-8234-" + String(n).padStart(12, "0")), timestamp: new Date(Date.UTC(2026, 0, n)).toISOString() };
}
function saveRaw(root: string, artifact: EmpiricalEvidenceArtifact): void {
  write(root, ".control-glass/evidence/" + artifact.runId + ".json", JSON.stringify(artifact));
}

describe("Historical evidence consistency", () => {
  it.each(["failed gate", "command status", "command exit", "record errors", "unavailable diff", "findings", "false summary"])("rejects inconsistent evidence with %s", fault => {
    const root = fixture();
    const artifact = record(1);
    const gate = artifact.gates.typecheck;
    const command = gate.commands[0]!;
    const broken: EmpiricalEvidenceArtifact = fault === "record errors" ? { ...artifact, errors: ["SOURCE_CHANGED_DURING_VERIFICATION"] }
      : fault === "unavailable diff" ? { ...artifact, phase3Orchestration: { ...artifact.phase3Orchestration, status: "unavailable" } }
      : fault === "false summary" ? { ...artifact, overallPassed: false }
      : fault === "findings" ? { ...artifact, gates: { ...artifact.gates, tddContractLock: { passed: true, violations: ["locked file modified"] } } }
      : { ...artifact, gates: { ...artifact.gates, typecheck: fault === "failed gate" ? { ...gate, passed: false, status: "failed" }
        : fault === "command status" ? { ...gate, status: "skipped" } : { ...gate, commands: [{ ...command, exitCode: 1 }] } } };
    saveRaw(root, broken);
    expect(() => readEvidenceRun(root, artifact.runId)).toThrow();
    expect(listEvidenceHistory(root)).toMatchObject({ passed: false, runs: [] });
  });

  it("reports an unknown source comparison for one or two unavailable digests", () => {
    const root = fixture();
    const good = record(1);
    const missing = { ...record(2), overallPassed: false, errors: ["Source provenance: unavailable"], provenance: { ...good.provenance, sourceTreeHash: "unavailable" } };
    saveRaw(root, good);
    saveRaw(root, missing);
    for (const [a, b] of [[good, missing], [missing, good], [missing, missing]] as const) {
      expect(compareEvidenceRuns(root, a.runId, b.runId).sourceChanged).toBeNull();
    }
    const human = cli(root, ["history", "compare", good.runId, missing.runId]);
    expect(human.status).toBe(0);
    expect(human.stdout).toMatch(/source digest changed: unknown/i);
  }, 20_000);

  it("reads a bounded number of full records when listing newly indexed runs", () => {
    const root = fixture();
    const runs = [record(1), record(2), record(3), record(4)];
    for (const artifact of runs) persistEvidence(root, artifact);
    const before = tree(root);
    const open = vi.spyOn(fs, "openSync");
    try {
      expect(listEvidenceHistory(root, { limit: 1 }).runs.map(entry => entry.runId)).toEqual([runs[3]!.runId]);
      const evidenceDir = path.join(root, ".control-glass", "evidence");
      const opened = open.mock.calls.filter(([file]) => typeof file === "string" && path.dirname(file) === evidenceDir && file.endsWith(".json"));
      expect(opened.length).toBeLessThanOrEqual(1);
    } finally { open.mockRestore(); }
    expect(tree(root)).toEqual(before);
  });

  it("audits all records including corrupted records outside the newest page", () => {
    const root = fixture();
    const oldest = record(1);
    for (const artifact of [oldest, record(2)]) persistEvidence(root, artifact);
    const audit = () => cli(root, ["history", "audit", "--json"]);
    const clean = audit();
    expect(clean.status).toBe(0);
    expect(JSON.parse(clean.stdout)).toMatchObject({ passed: true, issues: [] });
    write(root, ".control-glass/evidence/" + oldest.runId + ".json", "{");
    const corrupt = audit();
    expect(corrupt.status).toBe(1);
    expect(JSON.parse(corrupt.stdout)).toMatchObject({ passed: false, issues: [{ code: "INVALID_EVIDENCE_RECORD", file: oldest.runId + ".json" }] });
  }, 20_000);
});
