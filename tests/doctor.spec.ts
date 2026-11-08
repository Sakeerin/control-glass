import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { commands, operations, project, cli, rpc, tree } from "./operational-fixtures.contract.js";
import { fixture, repository, write } from "./review-fixtures.contract.js";

afterEach(() => vi.unstubAllEnvs());

describe("Read-only doctor preflight", () => {
  it("reports a ready configured Node project without modifying workspace files", () => {
    const root = project();
    const before = tree(root);
    const report = operations.runDoctor(root);
    expect(report).toMatchObject({ schemaVersion: "1.0.0", ready: true });
    expect(report.checks).toEqual(expect.arrayContaining([expect.objectContaining({ id: "runtime:node", status: "passed" }), expect.objectContaining({ id: "tool:git", status: "passed" })]));
    expect(tree(root)).toEqual(before);
  });

  it("identifies missing Git with an actionable remediation", () => {
    const root = project();
    vi.stubEnv("PATH", path.join(root, "no-executables"));
    const report = operations.runDoctor(root);
    expect(report.ready).toBe(false);
    expect(report.checks).toEqual(expect.arrayContaining([expect.objectContaining({ id: "tool:git", status: "missing", remediation: expect.stringMatching(/git|PATH/i) })]));
  });

  it("probes the Python parser without executing project source or requiring overridden tools", () => {
    const root = project();
    const sentinel = path.join(root, "must-not-exist");
    write(root, "src/value.py", 'from pathlib import Path\nPath(' + JSON.stringify(sentinel) + ').write_text("unexpected")\n');
    const report = operations.runDoctor(root);
    expect(report.ready).toBe(true);
    expect(report.checks).toEqual(expect.arrayContaining([expect.objectContaining({ id: "parser:python", status: "passed" })]));
    expect(report.checks.some(item => item.id === "tool:mypy" || item.id === "tool:pytest")).toBe(false);
    expect(fs.existsSync(sentinel)).toBe(false);
  });

  it("probes PHP tokenization without executing PHP project source", () => {
    const root = project();
    const sentinel = path.join(root, "must-not-exist");
    write(root, "src/value.php", '<?php\ndeclare(strict_types=1);\nfile_put_contents(' + JSON.stringify(sentinel) + ', "unexpected");\n');
    const report = operations.runDoctor(root);
    expect(report.ready).toBe(true);
    expect(report.checks).toEqual(expect.arrayContaining([expect.objectContaining({ id: "parser:php", status: "passed" })]));
    expect(fs.existsSync(sentinel)).toBe(false);
  });

  it("reports a missing consumer TypeScript installation without downloading dependencies", () => {
    const root = project({ "control-glass.config.json": "{}", "tsconfig.json": "{}", "package.json": '{"scripts":{"test":"node --version"}}' });
    const before = tree(root);
    const report = operations.runDoctor(root);
    expect(report.ready).toBe(false);
    expect(report.checks).toEqual(expect.arrayContaining([expect.objectContaining({ id: "tool:typescript", status: "missing" })]));
    expect(tree(root)).toEqual(before);
    expect(fs.existsSync(path.join(root, "node_modules"))).toBe(false);
  });

  it("reports missing declared PHP verification tools", () => {
    const root = project({ "control-glass.config.json": "{}", "composer.json": "{}" });
    const report = operations.runDoctor(root);
    expect(report.ready).toBe(false);
    for (const id of ["tool:phpstan", "tool:phpunit"]) expect(report.checks).toEqual(expect.arrayContaining([expect.objectContaining({ id, status: "missing" })]));
  });

  it("reports an unavailable Go runtime", () => {
    const root = project({ "go.mod": "module example.invalid/project\n\ngo 1.22\n" });
    vi.stubEnv("PATH", path.join(root, "no-executables"));
    expect(operations.runDoctor(root).checks).toEqual(expect.arrayContaining([expect.objectContaining({ id: "runtime:go", status: "missing" })]));
  });

  it("checks custom command availability without executing configured scripts", () => {
    const root = project({ "control-glass.config.json": JSON.stringify({ ...commands, testCommands: ["node tools/must-not-run.cjs"] }), "tools/must-not-run.cjs": 'require("node:fs").writeFileSync("must-not-exist", "unexpected");\n' });
    const before = tree(root);
    expect(operations.runDoctor(root).ready).toBe(true);
    expect(fs.existsSync(path.join(root, "must-not-exist"))).toBe(false);
    expect(tree(root)).toEqual(before);
  });

  it("reports missing custom executables and malformed configuration", () => {
    const root = project({ "control-glass.config.json": JSON.stringify({ ...commands, staticCheckCommands: ["control-glass-missing-tool --check"] }) });
    const missing = operations.runDoctor(root);
    expect(missing.ready).toBe(false);
    expect(missing.checks).toEqual(expect.arrayContaining([expect.objectContaining({ id: "tool:control-glass-missing-tool", status: "missing" })]));
    write(root, "control-glass.config.json", "{");
    expect(operations.runDoctor(root)).toMatchObject({ ready: false, checks: expect.arrayContaining([expect.objectContaining({ id: "configuration", status: "failed" })]) });
  });

  it("diagnoses a missing repository and test freeze without creating them", () => {
    const root = fixture({ "control-glass.config.json": JSON.stringify(commands) });
    const before = tree(root);
    const report = operations.runDoctor(root);
    expect(report.ready).toBe(false);
    expect(report.checks).toEqual(expect.arrayContaining([expect.objectContaining({ id: "repository:git", status: "failed" }), expect.objectContaining({ id: "tdd-lock", status: "missing" })]));
    expect(tree(root)).toEqual(before);
  });

  it("offers human and JSON CLI output with matching readiness", () => {
    const root = project();
    const json = cli(root, ["doctor", "--json"]);
    expect(json.status).toBe(0);
    expect(json.stderr).toBe("");
    expect(JSON.parse(json.stdout)).toMatchObject({ schemaVersion: "1.0.0", ready: true });
    const human = cli(root, ["doctor"]);
    expect(human.status).toBe(0);
    expect(human.stdout).toMatch(/doctor/i);
    expect(human.stdout).toContain("READY");
  }, 20_000);

  it("exposes read-only diagnosis through MCP", () => {
    const root = project();
    const before = tree(root);
    const result = rpc(root, "control_glass_doctor");
    expect(result.payload).toMatchObject({ schemaVersion: "1.0.0", ready: true });
    expect(result.isError).toBe(false);
    expect(tree(root)).toEqual(before);
  });

  it("rejects unsupported doctor flags without installing or creating files", () => {
    const root = repository();
    const before = tree(root);
    expect(cli(root, ["doctor", "--install", "--json"]).status).toBe(1);
    expect(tree(root)).toEqual(before);
  }, 20_000);
});
