import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import ts from "typescript";
import { z } from "zod";
import { REPORT_SCHEMA_VERSION } from "../core/operations/contracts.js";
import { resolvePolyglotGateCommands } from "./control-glass.js";
import { loadCommandConfig, loadFeatureMap } from "./project-config.js";
import { detectProjectLanguages } from "./polyglot-engine.js";
import { checkGoSyntax, parsePythonSource, parsePhpTokens } from "./native-source-parser.js";
import { loadCompilerOptions } from "./module-resolver.js";
import { readGit } from "./runtime.js";
import { redactReportStrings } from "./secret-redaction.js";

export interface DoctorCheck {
  readonly id: string;
  readonly status: "passed" | "missing" | "failed" | "warning";
  readonly detail: string;
  readonly remediation?: string;
}

export interface DoctorReport {
  readonly schemaVersion: typeof REPORT_SCHEMA_VERSION;
  readonly ready: boolean;
  readonly checks: readonly DoctorCheck[];
}

function executableExists(root: string, executable: string): boolean {
  const extensions = process.platform === "win32" ? ["", ...(process.env["PATHEXT"] ?? ".COM;.EXE;.BAT;.CMD").split(";")] : [""];
  const directories = /[\\/]/.test(executable) ? [root] : (process.env["PATH"] ?? "").split(path.delimiter).filter(Boolean).map(item => item.replace(/^"|"$/g, ""));
  return directories.some(directory => extensions.some(extension => {
    try {
      const candidate = path.resolve(directory, executable + extension);
      if (!fs.statSync(candidate).isFile()) return false;
      fs.accessSync(candidate, process.platform === "win32" ? fs.constants.F_OK : fs.constants.X_OK);
      return true;
    } catch { return false; }
  }));
}

export function runDoctor(rootDir: string = process.cwd()): DoctorReport {
  const checks: DoctorCheck[] = [];
  const add = (id: string, status: DoctorCheck["status"], detail: string, remediation?: string): void => {
    const index = checks.findIndex(check => check.id === id);
    const check = { id, status, detail, ...(remediation === undefined ? {} : { remediation }) };
    if (index === -1) checks.push(check);
    else if (status !== "passed") checks[index] = check;
  };
  const probe = (id: string, operation: () => void, remediation: string): void => {
    try { operation(); add(id, "passed", "Capability available."); }
    catch { add(id, "failed", "Capability probe failed.", remediation); }
  };
  const tool = (executable: string, id = "tool:" + executable): void => {
    const available = executableExists(rootDir, executable);
    add(id, available ? "passed" : "missing", available ? "Executable available." : "Executable not found.", available ? undefined : "Install " + executable + " for this project and check PATH.");
  };
  add("runtime:node", Number(process.versions.node.split(".")[0]) >= 18 ? "passed" : "failed", process.version, "Use a maintained Node.js runtime; CI tests Node.js 22.");
  tool("git");
  const repository = readGit(rootDir, ["rev-parse", "--verify", "HEAD"]);
  add("repository:git", repository.ok ? "passed" : "failed", repository.ok ? "Git baseline available." : "No readable Git HEAD.", "Initialize Git and commit a baseline before verification.");
  const lock = path.join(rootDir, ".control-glass/tdd-lock.json");
  if (!fs.existsSync(lock)) add("tdd-lock", "missing", "No test lock found.", "Freeze the approved tests with control-glass lock --phase=spec-freeze.");
  else probe("tdd-lock", () => {
    z.object({ updatedAt: z.string(), files: z.record(z.string().regex(/^[a-f0-9]{64}$/)) }).parse(JSON.parse(fs.readFileSync(lock, "utf8")));
  }, "Review the test lock and repeat the approved specification freeze.");
  try {
    loadCommandConfig(rootDir);
    loadFeatureMap(rootDir);
    const commands = resolvePolyglotGateCommands(rootDir);
    const languages = detectProjectLanguages(rootDir);
    add("configuration", "passed", "Project configuration parsed.");
    if (fs.existsSync(path.join(rootDir, "tsconfig.json"))) probe("configuration:typescript", () => {
      loadCompilerOptions(rootDir);
    }, "Fix tsconfig.json and make sure any extended configurations resolve.");
    if (languages.includes("typescript")) probe("parser:typescript", () => {
      ts.createSourceFile("doctor.ts", "export const value = 1;", ts.ScriptTarget.Latest, true);
    }, "Reinstall the Control Glass TypeScript dependency.");
    if (languages.includes("python")) {
      tool("python", "runtime:python");
      probe("parser:python", () => { parsePythonSource("match 1:\n    case 1:\n        value = 1\n"); }, "Install Python 3.10+ with ast and tokenize available on PATH.");
    }
    if (languages.includes("php")) {
      tool("php", "runtime:php");
      probe("parser:php", () => { parsePhpTokens("<?php readonly class DoctorProbe {}\n"); }, "Install PHP 8.2+ with the tokenizer extension on PATH.");
    }
    if (languages.includes("go")) {
      tool("go", "runtime:go");
      if (executableExists(rootDir, "go")) probe("runtime:go", () => {
        const result = spawnSync("go", ["version"], { cwd: rootDir, env: { ...process.env, GOTOOLCHAIN: "local", GOPROXY: "off" }, encoding: "utf8", timeout: 10_000, maxBuffer: 65_536, windowsHide: true });
        const version = /go(\d+)\.(\d+)/.exec(result.stdout ?? "");
        if (result.error || result.status !== 0 || !version || Number(version[1]) < 1 || (Number(version[1]) === 1 && Number(version[2]) < 22)) throw new Error("GO_UNAVAILABLE");
      }, "Install Go 1.22+ and check that the Go executable is on PATH.");
      tool("gofmt");
      if (executableExists(rootDir, "gofmt")) probe("parser:go", () => {
        checkGoSyntax("package doctor\n");
      }, "Install the gofmt tool that ships with Go and make sure it is on PATH.");
    }
    for (const [name, group] of Object.entries(commands)) {
      if (group.length === 0) add("commands:" + name, "missing", "No verification command configured.", "Configure " + name + " in control-glass.config.json.");
      for (const command of group) {
        const match = /^(?:"([^"]+)"|'([^']+)'|([^\s]+))/.exec(command);
        const executable = match?.[1] ?? match?.[2] ?? match?.[3];
        if (!executable || /[;&|<>`$]/.test(command)) {
          add("command:" + command, "failed", "Cannot safely determine shell command requirements.", "Use a direct executable command so doctor can inspect its availability.");
          continue;
        }
        if (/^npx\s+--no-install\s+tsc(?:\s|$)/.test(command)) {
          const available = fs.existsSync(path.join(rootDir, "node_modules/typescript/bin/tsc"));
          add("tool:typescript", available ? "passed" : "missing", available ? "Consumer TypeScript installed." : "Consumer TypeScript missing.", "Install the project's declared TypeScript dependency; doctor does not download packages.");
        }
        tool(executable, "tool:" + path.basename(executable).replace(/\.(?:cmd|exe|bat)$/i, ""));
      }
    }
  } catch {
    add("configuration", "failed", "Project configuration or source inventory is invalid.", "Correct control-glass.config.json, feature-map.json and language manifests.");
  }
  return redactReportStrings({ schemaVersion: REPORT_SCHEMA_VERSION, ready: checks.every(check => check.status === "passed" || check.status === "warning"), checks });
}
