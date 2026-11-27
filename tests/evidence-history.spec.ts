import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createRunId } from "../src/core/operations/contracts.js";
import { runControlGlass } from "../src/harness/control-glass.js";
import { fixture, write } from "./review-fixtures.contract.js";
import { commands, operations, project, cli, rpc, runId, tree, type RunArtifact } from "./operational-fixtures.contract.js";

const FIRST = runId("12345678-1234-4234-8234-123456789abc");
const SECOND = runId("22345678-1234-4234-8234-123456789abc");
afterEach(() => vi.unstubAllEnvs());

function seededHistory(): string {
  const root = project();
  const actual = runControlGlass(root, { silent: true });
  const directory = path.join(root, ".control-glass/evidence");
  fs.mkdirSync(directory, { recursive: true });
  for (const file of fs.readdirSync(directory)) if (file.endsWith(".json")) fs.unlinkSync(path.join(directory, file));
  for (const [id, timestamp, passed] of [[FIRST, "2026-01-01T00:00:00.000Z", true], [SECOND, "2026-01-02T00:00:00.000Z", false]] as const) {
    write(root, ".control-glass/evidence/" + id + ".json", JSON.stringify({ ...actual, schemaVersion: "1.0.0", runId: id, timestamp, overallPassed: passed, errors: passed ? [] : ["SOURCE_CHANGED_DURING_VERIFICATION"] }));
  }
  return root;
}

describe("Versioned verification evidence and history", () => {
  it("validates and normalizes branded UUID run IDs", () => {
    expect(createRunId(String(FIRST).toUpperCase())).toEqual({ ok: true, value: FIRST });
    for (const value of ["", "../outside", "not-a-uuid", " " + FIRST, "12345678-1234-7234-8234-123456789abc"]) expect(createRunId(value)).toEqual({ ok: false, error: "INVALID_RUN_ID" });
  });

  it("gives passed and failed runs separate IDs and retains matching redacted artifacts", () => {
    const root = project();
    const first = runControlGlass(root, { silent: true }) as RunArtifact;
    const second = runControlGlass(root, { silent: true, baseRef: "missing-base" }) as RunArtifact;
    expect(first).toMatchObject({ schemaVersion: "1.0.0", overallPassed: true });
    expect(second).toMatchObject({ schemaVersion: "1.0.0", overallPassed: false });
    expect(createRunId(first.runId).ok).toBe(true);
    expect(first.runId).not.toBe(second.runId);
    expect(first.provenance.sourceTreeHash).toBe(second.provenance.sourceTreeHash);
    for (const artifact of [first, second]) expect(JSON.parse(fs.readFileSync(path.join(root, ".control-glass/evidence", artifact.runId + ".json"), "utf8"))).toEqual(artifact);
    expect(JSON.parse(fs.readFileSync(path.join(root, ".control-glass/evidence-latest.json"), "utf8"))).toEqual(second);
  }, 20_000);

  it("lists newest runs with a validated limit and reads individual complete reports", () => {
    const root = seededHistory();
    const before = tree(root);
    const history = operations.listEvidenceHistory(root, { limit: 1 });
    expect(history).toMatchObject({ schemaVersion: "1.0.0", passed: true, issues: [] });
    expect(history.runs.map(item => item.runId)).toEqual([SECOND]);
    expect(operations.readEvidenceRun(root, SECOND)).toMatchObject({ schemaVersion: "1.0.0", runId: SECOND, overallPassed: false, gates: expect.any(Object) });
    for (const limit of [0, -1, 1.5, 101]) expect(() => operations.listEvidenceHistory(root, { limit })).toThrow();
    expect(tree(root)).toEqual(before);
  }, 20_000);

  it("handles a pre-upgrade workspace without inventing or changing old evidence", () => {
    const root = fixture({ ".control-glass/evidence-latest.json": '{"overallPassed":true}' });
    const before = tree(root);
    expect(operations.listEvidenceHistory(root)).toMatchObject({ passed: true, runs: [], issues: [] });
    expect(tree(root)).toEqual(before);
  });

  it("reports corrupt history rather than silently presenting a complete list", () => {
    const root = seededHistory();
    write(root, ".control-glass/evidence/" + FIRST + ".json", "{");
    const report = operations.listEvidenceHistory(root);
    expect(report.passed).toBe(false);
    expect(report.runs.map(item => item.runId)).toEqual([SECOND]);
    expect(report.issues).toEqual(expect.arrayContaining([expect.objectContaining({ code: "INVALID_EVIDENCE_RECORD" })]));
  }, 20_000);

  it("rejects mismatched record IDs, unsupported schemas, and missing records", () => {
    const root = seededHistory();
    const file = path.join(root, ".control-glass/evidence", FIRST + ".json");
    const original = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
    fs.writeFileSync(file, JSON.stringify({ ...original, runId: SECOND }));
    expect(() => operations.readEvidenceRun(root, FIRST)).toThrow();
    fs.writeFileSync(file, JSON.stringify({ ...original, schemaVersion: "99.0.0" }));
    expect(() => operations.readEvidenceRun(root, FIRST)).toThrow();
    fs.unlinkSync(file);
    expect(() => operations.readEvidenceRun(root, FIRST)).toThrow();
  }, 20_000);

  it("refuses symlinked history directories without reading external records", () => {
    const root = fixture();
    const external = fixture({ [FIRST + ".json"]: '{"private":"external-sentinel"}' });
    fs.mkdirSync(path.join(root, ".control-glass"));
    fs.symlinkSync(external, path.join(root, ".control-glass/evidence"), "junction");
    expect(() => operations.listEvidenceHistory(root)).toThrow(/UNSAFE_EVIDENCE_PATH/);
    expect(() => operations.readEvidenceRun(root, FIRST)).toThrow(/UNSAFE_EVIDENCE_PATH/);
  });

  it("preserves run IDs and provenance when an environment credential is short", () => {
    const root = project();
    vi.stubEnv("CONTROL_GLASS_PASSWORD", "a");
    const report = runControlGlass(root, { silent: true }) as RunArtifact;
    expect(createRunId(report.runId).ok).toBe(true);
    expect(report.provenance.sourceTreeHash).toMatch(/^[a-f0-9]{64}$/);
    expect(report.provenance.gitHead).toMatch(/^[a-f0-9]{40}$/);
    expect(report.schemaVersion).toBe("1.0.0");
  }, 20_000);

  it("keeps runtime secrets out of history files and history readers", () => {
    const token = "github_pat_" + "R".repeat(82);
    vi.stubEnv("CG_OUTPUT_VALUE", token);
    const root = project({ "tools/emit.cjs": "process.stdout.write(process.env.CG_OUTPUT_VALUE);\n", "control-glass.config.json": JSON.stringify({ ...commands, testCommands: ["node tools/emit.cjs"] }) });
    const report = runControlGlass(root, { silent: true }) as RunArtifact;
    expect(report.overallPassed).toBe(true);
    expect(fs.readFileSync(path.join(root, ".control-glass/evidence", report.runId + ".json"), "utf8")).not.toContain(token);
    expect(JSON.stringify(operations.readEvidenceRun(root, report.runId))).not.toContain(token);
  }, 20_000);

  it.each([false, true])("prints one JSON document for verify success/failure: %s", failed => {
    const root = project(failed ? { "control-glass.config.json": JSON.stringify({ ...commands, testCommands: ['node -e "process.exit(7)"'] }) } : {});
    const result = cli(root, ["verify", "--json"]);
    expect(result.status).toBe(failed ? 1 : 0);
    expect(result.stderr).toBe("");
    const report = JSON.parse(result.stdout) as RunArtifact;
    expect(report).toMatchObject({ schemaVersion: "1.0.0", overallPassed: !failed });
    expect(createRunId(report.runId).ok).toBe(true);
    expect(JSON.parse(fs.readFileSync(path.join(root, ".control-glass/evidence-latest.json"), "utf8"))).toEqual(report);
  }, 20_000);

  it.each([["--base"], ["--json"], ["--unsupported"]])("returns structured JSON errors for invalid verify flags %s", (...flags) => {
    const result = cli(project(), ["verify", "--json", ...flags]);
    expect(result.status).toBe(1);
    expect(result.stderr).toBe("");
    expect(JSON.parse(result.stdout)).toMatchObject({ schemaVersion: "1.0.0", overallPassed: false, error: { code: expect.any(String) } });
  }, 20_000);

  it("lists and retrieves evidence through CLI and MCP without changing history", () => {
    const root = seededHistory();
    const before = tree(root);
    const list = cli(root, ["history", "--json", "--limit", "1"]);
    expect(list.status).toBe(0);
    expect(JSON.parse(list.stdout)).toMatchObject({ runs: [{ runId: SECOND }] });
    const selected = cli(root, ["history", "--run", FIRST, "--json"]);
    expect(selected.status).toBe(0);
    expect(JSON.parse(selected.stdout)).toMatchObject({ runId: FIRST, overallPassed: true });
    const failedRun = cli(root, ["history", "--run", SECOND, "--json"]);
    expect(failedRun.status).toBe(0);
    expect(JSON.parse(failedRun.stdout)).toMatchObject({ runId: SECOND, overallPassed: false });
    const rpcList = rpc(root, "control_glass_evidence_history", { limit: 1 });
    expect(rpcList.isError).toBe(false);
    expect(rpcList.payload).toMatchObject({ runs: [{ runId: SECOND }] });
    expect(rpc(root, "control_glass_evidence_history", { runId: FIRST }).payload).toMatchObject({ runId: FIRST });
    expect(rpc(root, "control_glass_evidence_history", { runId: SECOND }).isError).toBe(false);
    expect(tree(root)).toEqual(before);
  }, 20_000);

  it("rejects traversal and invalid history limits through CLI and MCP", () => {
    const root = project();
    const before = tree(root);
    for (const args of [["history", "--run", "../outside", "--json"], ["history", "--limit", "0", "--json"]]) expect(cli(root, args).status).toBe(1);
    expect(rpc(root, "control_glass_evidence_history", { runId: "../outside" }).response?.error?.code).toBe(-32602);
    expect(rpc(root, "control_glass_evidence_history", { limit: 0 }).response?.error?.code).toBe(-32602);
    expect(tree(root)).toEqual(before);
  }, 20_000);
});
