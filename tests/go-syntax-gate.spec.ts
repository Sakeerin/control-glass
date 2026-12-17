import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { lintNonTsSourceText, readEvidenceRun, runDuneLinter } from "../src/index.js";
import { cli, project, tree, type RunArtifact } from "./operational-fixtures.contract.js";
import { fixture } from "./review-fixtures.contract.js";

const file = "src/native/metrics.go";
const broken = "package metrics\n\nfunc Broken( {\n";
const syntax = { file, ruleId: "DUNE_INVALID_SYNTAX" };

afterEach(() => vi.unstubAllEnvs());

describe("Go syntax in Dune verification", () => {
  it("reports the first malformed line without losing policy findings", () => {
    const results = lintNonTsSourceText(broken + "//nolint\n", file, "go");
    expect(results).toContainEqual(expect.objectContaining({ ...syntax, language: "go", line: 3 }));
    expect(results).toContainEqual(expect.objectContaining({ ruleId: "DUNE_NO_LINTER_SUPPRESSION" }));
  });

  it("rejects declaration fragments that gofmt accepts on stdin", () => {
    const root = fixture({ [file]: "func Value() int { return 42 }\n" });
    expect(runDuneLinter(root)).toMatchObject({ passed: false, violations: [{ ...syntax, message: expect.stringMatching(/package/i) }] });
  });

  it("rejects invalid UTF-8 even inside a string literal", () => {
    const root = fixture({ [file]: "" });
    fs.writeFileSync(path.join(root, file), Buffer.concat([Buffer.from('package metrics\nconst Text = "'), Buffer.from([255]), Buffer.from('"\n')]));
    expect(runDuneLinter(root)).toMatchObject({ passed: false, violations: [syntax] });
  });

  it("fails closed with an actionable error when gofmt is unavailable", () => {
    const root = fixture({ [file]: "package metrics\n" });
    vi.stubEnv("PATH", path.join(root, "no-executables"));
    expect(runDuneLinter(root)).toMatchObject({ passed: false, violations: [{ ...syntax, message: expect.stringMatching(/gofmt.*PATH/i) }] });
  });

  it("accepts unformatted UTF-8 with a BOM and build constraints without rewriting the project", () => {
    const root = fixture({ [file]: '\uFEFF//go:build linux\r\n\r\npackage metrics\r\nconst Text="ภาษาไทย"\r\n' });
    const before = tree(root);
    expect(runDuneLinter(root)).toEqual({ passed: true, checkedFiles: 1, violations: [] });
    expect(tree(root)).toEqual(before);
  });

  it("keeps Go tests, dependencies and build output outside the Dune source scan", () => {
    const root = fixture({ "main.ts": "export const value = 1;\n", "metrics_test.go": broken, "vendor/lib.go": broken, "dist/output.go": broken });
    vi.stubEnv("PATH", path.join(root, "no-executables"));
    expect(runDuneLinter(root)).toEqual({ passed: true, checkedFiles: 1, violations: [] });
  });

  it("continues scanning after a syntax failure without echoing parser input", () => {
    const root = fixture({ "a.go": "package a\nprivateSourceMarker\n", [file]: broken });
    const report = runDuneLinter(root);
    expect(report.violations).toMatchObject([{ ...syntax, file: "a.go", line: 2 }, { ...syntax, line: 3 }]);
    expect(JSON.stringify(report)).not.toContain("privateSourceMarker");
  });

  it("fails verify and saves the same evidence with Node-only commands and no go.mod", () => {
    const root = project({ "package.json": "{}", [file]: broken });
    const result = cli(root, ["verify", "--json"]);
    expect(result.status).toBe(1);
    const report = JSON.parse(result.stdout) as RunArtifact;
    expect(report).toMatchObject({
      overallPassed: false, errors: [], detectedLanguages: expect.arrayContaining(["typescript", "go"]),
      gates: {
        typecheck: { passed: true }, unitAndContractTests: { passed: true },
        duneAstLinter: { passed: false, violationCount: 1, violations: [{ ...syntax, line: 3 }] }
      }
    });
    expect(readEvidenceRun(root, report.runId)).toEqual(report);
  }, 20_000);
});
