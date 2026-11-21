import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { listEvidenceHistory, previewDeslop, readEvidenceRun, runControlGlass, runDeslopEngine, runDoctor, runDuneLinter } from "../src/index.js";
import { commands, project } from "./operational-fixtures.contract.js";
import { fixture } from "./review-fixtures.contract.js";

describe("Verification and autofix regression fixes", () => {
  it("preserves active TypeScript reference directives while removing ordinary comments", () => {
    const directive = '/// <reference path="./ambient.ts" />';
    const root = fixture({
      "ambient.ts": "declare const reviewValue: number;\n",
      "main.ts": directive + "\nexport const value: number = reviewValue; // explanation\n"
    });
    const file = path.join(root, "main.ts");
    const preview = previewDeslop(root);
    expect(preview).toMatchObject({ passed: true, proposedCommentCount: 1 });
    expect(preview.changes[0]?.patch).toContain(" " + directive);
    expect(runDeslopEngine(root, true)).toMatchObject({ passed: true, cleanedCommentCount: 1 });
    expect(fs.readFileSync(file, "utf8")).toContain(directive);
    expect(runDuneLinter(root).passed).toBe(true);
    const program = ts.createProgram([file], { noEmit: true, noLib: true, types: [] });
    expect(program.getSemanticDiagnostics(program.getSourceFile(file))).toEqual([]);
  });

  it("keeps a JSX compiler pragma when cleaning a TSX file", () => {
    const pragma = "/** @jsxRuntime classic */";
    const source = pragma + "\nexport const widget = <div />; // explanation\n";
    const root = fixture({ "widget.tsx": source });
    const preview = previewDeslop(root);
    expect(preview).toMatchObject({ passed: true, proposedCommentCount: 1 });
    expect(runDeslopEngine(root, true).passed).toBe(true);
    const fixed = fs.readFileSync(path.join(root, "widget.tsx"), "utf8");
    const emit = (text: string): string => ts.transpileModule(text, { fileName: "widget.tsx", compilerOptions: { jsx: ts.JsxEmit.ReactJSX, removeComments: true } }).outputText;
    expect(fixed).toContain(pragma);
    expect(emit(fixed)).toEqual(emit(source));
  });

  it("checks a valid declaration file and previews its ordinary comment without emitting it", () => {
    const root = fixture({ "api.d.ts": "export declare const api: number; // explanation\n" });
    expect(runDuneLinter(root).violations).toEqual([expect.objectContaining({ ruleId: "DUNE_NO_COMMENTS" })]);
    expect(previewDeslop(root)).toMatchObject({ passed: true, proposedCommentCount: 1 });
    expect(runDeslopEngine(root, true)).toMatchObject({ passed: true, cleanedCommentCount: 1 });
    expect(runDuneLinter(root).passed).toBe(true);
  });

  it("reports malformed declaration syntax and leaves the file untouched", () => {
    const source = "export declare const api: ; // explanation\n";
    const root = fixture({ "api.d.ts": source });
    expect(runDuneLinter(root).violations).toContainEqual(expect.objectContaining({ ruleId: "DUNE_INVALID_SYNTAX" }));
    expect(previewDeslop(root)).toMatchObject({ passed: false, changes: [] });
    expect(runDeslopEngine(root, true).passed).toBe(false);
    expect(fs.readFileSync(path.join(root, "api.d.ts"), "utf8")).toBe(source);
  });

  it("rejects malformed Go source before proposing or writing a patch", () => {
    const source = "package sample\n// explanation\nfunc sample( {\n";
    const root = fixture({ "value.go": source });
    const expectedIssue = expect.objectContaining({ kind: "INVALID_SOURCE", file: "value.go" });
    expect(previewDeslop(root)).toMatchObject({ passed: false, changes: [], issues: [expectedIssue] });
    expect(runDeslopEngine(root, true)).toMatchObject({ passed: false, cleanedCommentCount: 0, issues: [expectedIssue] });
    expect(fs.readFileSync(path.join(root, "value.go"), "utf8")).toBe(source);
  });

  it.each(["{", '{"extends":"./missing.json"}'])("fails preflight when Dune cannot load tsconfig %s", config => {
    const root = project({ "tsconfig.json": config, "src/example.ts": "export const value = 1;\n" });
    const report = runDoctor(root);
    expect(report.ready).toBe(false);
    expect(report.checks).toContainEqual(expect.objectContaining({ id: "configuration:typescript", status: "failed", remediation: expect.stringContaining("tsconfig.json") }));
    expect(runDuneLinter(root).violations[0]?.ruleId).toBe("DUNE_INVALID_CONFIGURATION");
  }, 20_000);

  it.each([0, 7])("retains readable evidence for a command with 6 MiB of logs and exit code %s", exitCode => {
    const root = project({
      "emit.cjs": 'process.stdout.write("start-of-log\\n" + "ก".repeat(2 * 1024 * 1024) + "\\nend-of-log", () => { process.exitCode = ' + exitCode + "; });\n",
      "control-glass.config.json": JSON.stringify({ ...commands, testCommands: ["node emit.cjs"] })
    });
    const report = runControlGlass(root, { silent: true });
    expect(report.overallPassed).toBe(exitCode === 0);
    expect(listEvidenceHistory(root)).toMatchObject({ passed: true, runs: [expect.objectContaining({ runId: report.runId })] });
    const saved = readEvidenceRun(root, report.runId);
    expect(saved).toEqual(report);
    expect(saved.gates.unitAndContractTests.commands[0]).toMatchObject({ exitCode, outputTruncated: true });
    const stdout = saved.gates.unitAndContractTests.commands[0]?.stdout ?? "";
    expect(stdout).toContain("start-of-log");
    expect(stdout).toContain("end-of-log");
    expect(stdout).not.toContain("\uFFFD");
  }, 25_000);
});
