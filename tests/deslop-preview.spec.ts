import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { runDeslopEngine } from "../src/harness/deslop.js";
import { fixture, repository } from "./review-fixtures.contract.js";
import { operations, cli, rpc, tree } from "./operational-fixtures.contract.js";

function apply(root: string, patch: string, check = false): void {
  execFileSync("git", ["-c", "core.autocrlf=false", "apply", ...(check ? ["--check"] : []), "-"], { cwd: root, input: patch, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] });
}

describe("Validated deslop preview", () => {
  it("produces an applicable TypeScript patch without editing any workspace files", () => {
    const source = "export const value = 1; // explanation\n";
    const root = repository({ "src/value.ts": source });
    const before = tree(root);
    const preview = operations.previewDeslop(root);
    expect(preview).toMatchObject({ schemaVersion: "1.0.0", passed: true, proposedCommentCount: 1 });
    expect(preview.changes).toHaveLength(1);
    expect(preview.changes[0]).toMatchObject({ file: "src/value.ts", applicable: true, redacted: false });
    const patch = preview.changes[0]?.patch ?? "";
    expect(patch).toContain("--- a/src/value.ts");
    expect(patch).toContain("+++ b/src/value.ts");
    expect(patch).toContain("@@");
    expect(tree(root)).toEqual(before);
    expect(() => apply(root, patch, true)).not.toThrow();
    apply(root, patch);
    const comparison = fixture({ "src/value.ts": source });
    expect(runDeslopEngine(comparison, true).passed).toBe(true);
    expect(fs.readFileSync(path.join(root, "src/value.ts"), "utf8")).toBe(fs.readFileSync(path.join(comparison, "src/value.ts"), "utf8"));
  });

  it.each([
    ["src/value.py", 'def value():\n    """explanation"""\n    return 42\n'],
    ["src/value.go", "package main\n// explanation\nvar value = 42\n"],
    ["src/value.php", "<?php\ndeclare(strict_types=1);\n// explanation\n$value = 42;\n"]
  ])("shares validated autofix planning for %s", (file, source) => {
    const root = repository({ [file]: source });
    const before = tree(root);
    const preview = operations.previewDeslop(root);
    expect(preview.passed).toBe(true);
    expect(preview.changes).toHaveLength(1);
    expect(tree(root)).toEqual(before);
    apply(root, preview.changes[0]?.patch ?? "");
    const comparison = fixture({ [file]: source });
    expect(runDeslopEngine(comparison, true).passed).toBe(true);
    expect(fs.readFileSync(path.join(root, file))).toEqual(fs.readFileSync(path.join(comparison, file)));
  });

  it("preserves CRLF, Unicode, quoted paths, and a missing final newline in patches", () => {
    const file = "src/card ไทย.tsx";
    const source = 'export const text = "😀ไทย";\r\nexport const value = 1; // explanation';
    const root = repository({ [file]: source });
    const preview = operations.previewDeslop(root);
    expect(preview.passed).toBe(true);
    apply(root, preview.changes[0]?.patch ?? "");
    const comparison = fixture({ [file]: source });
    expect(runDeslopEngine(comparison, true).passed).toBe(true);
    expect(fs.readFileSync(path.join(root, file))).toEqual(fs.readFileSync(path.join(comparison, file)));
  });

  it("returns an empty change list for clean source", () => {
    const root = fixture({ "src/value.ts": "export const value = 1;\n" });
    const before = tree(root);
    expect(operations.previewDeslop(root)).toMatchObject({ passed: true, changes: [], proposedCommentCount: 0 });
    expect(tree(root)).toEqual(before);
  });

  it("refuses invalid Python and keeps every source file unchanged", () => {
    const root = fixture({ "src/broken.py": 'def broken(:\n    """explanation"""\n', "src/value.ts": "export const value = 1; // explanation\n" });
    const before = tree(root);
    const preview = operations.previewDeslop(root);
    expect(preview.passed).toBe(false);
    expect(preview.issues).toEqual(expect.arrayContaining([expect.objectContaining({ kind: "INVALID_SOURCE" })]));
    expect(preview.changes.some(item => item.file === "src/broken.py")).toBe(false);
    expect(tree(root)).toEqual(before);
  });

  it("redacts secrets and marks the displayed patch as non-applicable", () => {
    const token = "github_pat_" + "R".repeat(82);
    const root = fixture({ "src/value.ts": 'export const value = "' + token + '"; // explanation\n' });
    const before = tree(root);
    const preview = operations.previewDeslop(root);
    expect(preview.passed).toBe(false);
    expect(preview.changes[0]).toMatchObject({ applicable: false, redacted: true });
    expect(preview.changes[0]?.patch).toContain("[REDACTED]");
    expect(JSON.stringify(preview)).not.toContain(token);
    expect(tree(root)).toEqual(before);
  });

  it("prints only a unified patch on CLI stdout without applying it", () => {
    const root = repository({ "src/value.ts": "export const value = 1; // explanation\n" });
    const before = tree(root);
    const result = cli(root, ["deslop", "--preview"]);
    expect(result.status).toBe(0);
    expect(result.stdout).toMatch(/^--- /);
    expect(() => apply(root, result.stdout, true)).not.toThrow();
    expect(tree(root)).toEqual(before);
  }, 20_000);

  it.each([["--fix", "--preview"], ["--preview", "--unsupported"]])("rejects invalid preview flags %s before any edit", (...flags) => {
    const root = fixture({ "src/value.ts": "export const value = 1; // explanation\n" });
    const before = tree(root);
    expect(cli(root, ["deslop", ...flags]).status).toBe(1);
    expect(tree(root)).toEqual(before);
  }, 20_000);

  it("exposes preview through MCP and rejects preview plus fix", () => {
    const root = fixture({ "src/value.ts": "export const value = 1; // explanation\n" });
    const before = tree(root);
    const result = rpc(root, "control_glass_deslop", { preview: true });
    expect(result.isError).toBe(false);
    expect(result.payload).toMatchObject({ passed: true, changes: [expect.objectContaining({ file: "src/value.ts" })] });
    expect(rpc(root, "control_glass_deslop", { preview: true, fix: true }).response?.error?.code).toBe(-32602);
    expect(tree(root)).toEqual(before);
  });
});
