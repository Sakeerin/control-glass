import fs from "node:fs";
import path from "node:path";
import { fork, spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { runControlGlass } from "../src/harness/control-glass.js";
import { runDeslopEngine } from "../src/harness/deslop.js";
import { runDuneLinter } from "../src/harness/dune-linter.js";
import { buildDependencyGraph } from "../src/harness/auto-mapper.js";
import { analyzeDiffAndTier } from "../src/harness/diff-reviewer.js";
import { runSafetyGate } from "../src/harness/safety-gate.js";
import { createSecretRedactor } from "../src/harness/secret-redaction.js";
import { handleMcpRequest } from "../src/harness/mcp-server.js";
import { writeTddLockManifest } from "../src/harness/tdd-guard.js";
import * as runtime from "../src/harness/runtime.js";
import { commit, fixture, git, repository, write } from "./review-fixtures.contract.js";

const loader = pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href;
const commands = { staticCheckCommands: ["node --version"], testCommands: ["node --version"] };

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

function project(entries: Readonly<Record<string, string>> = {}): string {
  const root = repository({ ".gitignore": ".control-glass/*\n!.control-glass/tdd-lock.json\n", "control-glass.config.json": JSON.stringify(commands), ...entries });
  writeTddLockManifest(root, { phase: "spec-freeze" });
  commit(root, "approved baseline");
  return root;
}

function outputProject(source: string): string {
  return project({ "tools/emit.cjs": source, "control-glass.config.json": JSON.stringify({ ...commands, testCommands: ["node tools/emit.cjs"] }) });
}

function pythonParses(source: string): boolean {
  return spawnSync("python", ["-I", "-S", "-c", 'import ast,sys; ast.parse(sys.stdin.buffer.read().decode("utf-8"))'], { input: source, encoding: "utf8" }).status === 0;
}

describe("Runtime verification hardening", () => {
  it.each([
    'def value():\n    """hello""".upper()\n',
    'def value():\n    """hello""" + "world"\n',
    'def value():\n    """hello"""[0]\n',
    '"""hello""".upper()\n'
  ])("preserves executable string expressions during Python autofix: %s", source => {
    const root = fixture({ "src/value.py": source });
    expect(pythonParses(source)).toBe(true);
    const report = runDeslopEngine(root, true);
    const cleaned = fs.readFileSync(path.join(root, "src/value.py"), "utf8");
    expect(report.passed).toBe(true);
    expect(cleaned).toBe(source);
    expect(pythonParses(cleaned)).toBe(true);
  });

  it("removes actual docstrings after multiline signatures while retaining executable statements", () => {
    const root = fixture({ "src/value.py": 'def value(\n    number: int,\n) -> int:\n    """explanation"""\n    return number + 1\n' });
    expect(runDeslopEngine(root, true).passed).toBe(true);
    const cleaned = fs.readFileSync(path.join(root, "src/value.py"), "utf8");
    expect(cleaned).not.toContain("explanation");
    expect(cleaned).toContain("return number + 1");
    expect(pythonParses(cleaned)).toBe(true);
  });

  it("retains Unicode data and CRLF positions while removing Python trivia", () => {
    const source = 'text = "😀ไทย"\r\n# remove this\r\ndef value():\r\n    """explanation"""\r\n    return text\r\n';
    const root = fixture({ "src/value.py": source });
    expect(runDeslopEngine(root, true).passed).toBe(true);
    const cleaned = fs.readFileSync(path.join(root, "src/value.py"), "utf8");
    expect(cleaned).toContain('text = "😀ไทย"\r\n');
    expect(cleaned).toContain("return text\r\n");
    expect(cleaned).not.toContain("explanation");
    expect(cleaned).not.toContain("remove this");
    expect(pythonParses(cleaned)).toBe(true);
  });

  it("refuses to overwrite syntactically invalid Python during autofix", () => {
    const source = 'def broken(:\n    """explanation"""\n';
    const root = fixture({ "src/value.py": source });
    expect(runDeslopEngine(root, true).passed).toBe(false);
    expect(fs.readFileSync(path.join(root, "src/value.py"), "utf8")).toBe(source);
  });

  it("refuses Python autofix when its required native parser is unavailable", () => {
    const source = 'def value():\n    """unavailable parser case"""\n';
    const root = fixture({ "src/value.py": source });
    vi.stubEnv("PATH", path.join(root, "no-executables"));
    expect(runDeslopEngine(root, true).passed).toBe(false);
    expect(fs.readFileSync(path.join(root, "src/value.py"), "utf8")).toBe(source);
  });

  it.each([
    ["fine-grained", "github_pat_" + "X".repeat(82)],
    ["installation", "ghs_" + "X".repeat(36)],
    ["OAuth", "gho_" + "X".repeat(36)],
    ["user", "ghu_" + "X".repeat(36)],
    ["refresh", "ghr_" + "X".repeat(36)],
    ["JWT installation", "ghs_1234_" + "X".repeat(32) + "." + "Y".repeat(32) + "." + "Z".repeat(32)],
    ["Anthropic", "sk-ant-api03-" + "X".repeat(80)]
  ])("detects and fully redacts %s token shapes using the same policy", (_name, token) => {
    const root = fixture({ ".env": "VALUE=" + token + "\n" });
    expect(runSafetyGate(root).findings).toEqual([expect.objectContaining({ category: "SECRET_LEAK", line: 1 })]);
    expect(createSecretRedactor({})("before " + token + " after")).toBe("before [REDACTED] after");
  });

  it("detects encrypted private keys and redacts their complete bodies", () => {
    const key = "-----BEGIN " + "ENCRYPTED PRIVATE KEY-----\nSYNTHETIC_BODY\n-----END " + "ENCRYPTED PRIVATE KEY-----";
    expect(runSafetyGate(fixture({ "private.pem": key })).passed).toBe(false);
    expect(createSecretRedactor({})(key)).toBe("[REDACTED]");
  });

  it("preserves ordinary text and short token examples", () => {
    const text = "github_pat_example ghs_example ordinary status passed";
    expect(runSafetyGate(fixture({ "example.txt": text })).passed).toBe(true);
    expect(createSecretRedactor({})(text)).toBe(text);
  });

  it.each([
    'export const value = module["require"]("node:fs");\n',
    'const load = require.bind(null); export const value = load("node:fs");\n',
    'const load = require.bind(null, "node:fs"); export const value = load();\n',
    'import { createRequire as make } from "node:module"; const load = make(import.meta.url); export const value = load("node:fs");\n',
    'import * as native from "node:module"; const load = native.createRequire(import.meta.url); export const value = load("node:fs");\n',
    'const native = module; export const value = native["require"]("node:fs");\n',
    'import * as native from "node:module"; const make = native["createRequire"]; const load = make(import.meta.url); export const value = load("node:fs");\n'
  ])("tracks native loader provenance consistently: %s", source => {
    const root = fixture({ "src/ui/view.ts": source });
    expect(runDuneLinter(root).violations.some(item => item.ruleId === "DUNE_BOUNDARY_VIOLATION")).toBe(true);
    expect(buildDependencyGraph(root).nodes["src/ui/view.ts"]?.imports).toContain("node:fs");
  });

  it.each([
    'export function load(require: (name: string) => object) { return require.bind(null)("node:fs"); }\n',
    'export function load(module: { require: (name: string) => object }) { return module["require"]("node:fs"); }\n',
    'export function createRequire(name: string) { return (target: string) => name + target; } export const value = createRequire("safe")("node:fs");\n'
  ])("does not confuse shadowed application bindings with native loaders: %s", source => {
    const root = fixture({ "src/ui/view.ts": source });
    expect(runDuneLinter(root).passed).toBe(true);
    expect(buildDependencyGraph(root).nodes["src/ui/view.ts"]?.imports).not.toContain("node:fs");
  });

  it("fails closed on unresolved targets loaded through native factories", () => {
    const root = fixture({ "src/ui/view.ts": 'import { createRequire } from "node:module"; const load = createRequire(import.meta.url); export function value(target: string) { return load(target); }\n' });
    expect(runDuneLinter(root).passed).toBe(false);
    expect(buildDependencyGraph(root).unresolvedImports).toEqual([expect.objectContaining({ file: "src/ui/view.ts" })]);
  });

  it.each([0, 7])("records both output streams and the exact exit status %s", exitCode => {
    const root = outputProject('process.stdout.write("ORDINARY_OUTPUT"); process.stderr.write("DIAGNOSTIC_WARNING"); process.exitCode = ' + exitCode + ";\n");
    const report = runControlGlass(root, { silent: true });
    expect(report.overallPassed).toBe(exitCode === 0);
    expect(report.gates.unitAndContractTests.commands[0]).toMatchObject({ stdout: "ORDINARY_OUTPUT", stderr: "DIAGNOSTIC_WARNING", exitCode, status: exitCode === 0 ? "passed" : "failed" });
    expect(report.gates.unitAndContractTests.output).toContain("DIAGNOSTIC_WARNING");
  });

  it("redacts both successful streams in returned, persisted, and MCP evidence", () => {
    const token = "github_pat_" + "R".repeat(82);
    vi.stubEnv("CG_OUTPUT_VALUE", token);
    const root = outputProject('process.stdout.write(process.env.CG_OUTPUT_VALUE); process.stderr.write(process.env.CG_OUTPUT_VALUE);\n');
    const report = runControlGlass(root, { silent: true });
    expect(report.overallPassed).toBe(true);
    expect(report.gates.unitAndContractTests.commands[0]).toMatchObject({ stdout: "[REDACTED]", stderr: "[REDACTED]", exitCode: 0 });
    expect(JSON.stringify(report)).not.toContain(token);
    expect(fs.readFileSync(path.join(root, ".control-glass/evidence-latest.json"), "utf8")).not.toContain(token);
    const response = handleMcpRequest({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "control_glass_verify_gates", arguments: {} } }, root);
    expect(JSON.stringify(response)).not.toContain(token);
    expect(response?.result).toMatchObject({ isError: false });
  }, 20_000);

  it("publishes concurrent evidence with independent temporary files and complete JSON", async () => {
    const root = project();
    const moduleUrl = pathToFileURL(path.resolve("src/harness/control-glass.ts")).href;
    const worker = path.join(root, ".control-glass/worker.mjs");
    write(root, ".control-glass/worker.mjs", `import fs from "node:fs"; import path from "node:path"; import { syncBuiltinESMExports } from "node:module"; import { runControlGlass } from ${JSON.stringify(moduleUrl)};
const root=process.argv[2],id=process.argv[3],destination=path.join(root,".control-glass/evidence-latest.json"),rename=fs.renameSync;
fs.renameSync=(from,to)=>{if(String(to)===destination){process.send({id,ready:true,temporaryPath:String(from)});while(!fs.existsSync(path.join(root,".control-glass/release-"+id))){Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,10);}}return rename(from,to);}; syncBuiltinESMExports();
try {const report=runControlGlass(root,{silent:true});process.send({id,passed:report.overallPassed});}catch(error){process.send({id,error:error.code??error.message});process.exitCode=2;}`);
    const schema = z.object({ id: z.string(), ready: z.boolean().optional(), temporaryPath: z.string().optional(), passed: z.boolean().optional(), error: z.string().optional() });
    const messages: z.infer<typeof schema>[] = [];
    const children: ReturnType<typeof fork>[] = [];
    let readyCount = 0;
    try {
      const statuses = await Promise.all([1, 2].map(id => new Promise<number | null>((resolve, reject) => {
        const child = fork(worker, [root, String(id)], { execArgv: ["--import", loader], stdio: ["ignore", "ignore", "pipe", "ipc"] });
        children.push(child);
        const timer = setTimeout(() => { child.kill(); reject(new Error("EVIDENCE_WORKER_TIMEOUT")); }, 20_000);
        child.on("error", error => { clearTimeout(timer); reject(error); });
        child.on("message", raw => {
          const message = schema.parse(raw);
          messages.push(message);
          if (message.ready) { if (++readyCount === 2) write(root, ".control-glass/release-1", ""); }
          else if (message.id === "1") write(root, ".control-glass/release-2", "");
        });
        child.on("exit", code => { clearTimeout(timer); resolve(code); });
      })));
      expect(readyCount).toBe(2);
      expect(new Set(messages.filter(item => item.ready).map(item => item.temporaryPath)).size).toBe(2);
      expect(statuses).toEqual([0, 0]);
      expect(messages.filter(item => !item.ready)).toEqual(expect.arrayContaining([{ id: "1", passed: true }, { id: "2", passed: true }]));
      expect(JSON.parse(fs.readFileSync(path.join(root, ".control-glass/evidence-latest.json"), "utf8"))).toMatchObject({ overallPassed: true });
      expect(fs.readdirSync(path.join(root, ".control-glass")).filter(file => file.endsWith(".tmp"))).toEqual([]);
    } finally {
      await Promise.all(children.filter(child => child.exitCode === null && child.signalCode === null).map(child => new Promise<void>(resolve => { child.once("exit", () => resolve()); child.kill(); })));
    }
  }, 30_000);

  it("classifies critical ranges with at most two Git subprocesses per call", () => {
    const root = repository({ "src/core/value.ts": "export const value = 1;\n" });
    commit(root, "baseline");
    const baseRef = git(root, "rev-parse", "HEAD");
    write(root, "src/core/value.ts", "export const value = 2;\n");
    commit(root, "critical change");
    const read = vi.spyOn(runtime, "readGit");
    const report = analyzeDiffAndTier(root, undefined, { baseRef, headRef: "HEAD" });
    expect(report).toMatchObject({ status: "known", recommendedTier: "Tier 2", changedFiles: ["src/core/value.ts"] });
    expect(read.mock.calls.length).toBeLessThanOrEqual(2);
  });

  it("retains merge-base semantics when comparing formatting on diverged branches", () => {
    const root = repository({ "src/ui/Card.tsx": "export const value = 1;\n" });
    commit(root, "common ancestor");
    const ancestor = git(root, "rev-parse", "HEAD");
    write(root, "src/ui/Card.tsx", "export const value = 2;\n");
    commit(root, "base branch logic");
    const baseRef = git(root, "rev-parse", "HEAD");
    git(root, "checkout", "--quiet", "-b", "review-head", ancestor);
    write(root, "src/ui/Card.tsx", "export const value=1;\n");
    commit(root, "head branch formatting");
    const report = analyzeDiffAndTier(root, undefined, { baseRef, headRef: "HEAD", gatesPassed: true });
    expect(report).toMatchObject({ status: "known", recommendedTier: "Tier 0" });
    expect(report.routingDecision).toContain("AUTO-MERGE ELIGIBLE");
  });
});
