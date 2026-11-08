import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import * as publicApi from "../src/index.js";
import { type RunId, createRunId } from "../src/core/operations/contracts.js";
import type { EmpiricalEvidenceArtifact } from "../src/harness/control-glass.js";
import { handleMcpRequest } from "../src/harness/mcp-server.js";
import { writeTddLockManifest } from "../src/harness/tdd-guard.js";
import { commit, repository } from "./review-fixtures.contract.js";

export interface DoctorCheck { readonly id: string; readonly status: "passed" | "missing" | "failed" | "warning"; readonly remediation?: string; }
export interface DoctorReport { readonly schemaVersion: string; readonly ready: boolean; readonly checks: readonly DoctorCheck[]; }
export interface PreviewChange { readonly file: string; readonly patch: string; readonly applicable: boolean; readonly redacted: boolean; }
export interface PreviewReport { readonly schemaVersion: string; readonly passed: boolean; readonly proposedCommentCount: number; readonly changes: readonly PreviewChange[]; readonly issues: readonly { readonly kind: string }[]; }
export type RunArtifact = EmpiricalEvidenceArtifact & { readonly schemaVersion: string; readonly runId: RunId };
export interface HistoryReport { readonly schemaVersion: string; readonly passed: boolean; readonly runs: readonly { readonly runId: RunId; readonly timestamp: string; readonly overallPassed: boolean }[]; readonly issues: readonly { readonly code: string }[]; }
interface OperationalApi {
  runDoctor(root: string): DoctorReport;
  previewDeslop(root: string): PreviewReport;
  listEvidenceHistory(root: string, options?: { readonly limit?: number }): HistoryReport;
  readEvidenceRun(root: string, runId: RunId): RunArtifact;
}
export const operations = publicApi as typeof publicApi & OperationalApi;
export const commands = { staticCheckCommands: ["node --version"], testCommands: ["node --version"] };
const loader = pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href;
const entry = path.resolve("src/harness/cli.ts");

export function project(entries: Readonly<Record<string, string>> = {}): string {
  const root = repository({ ".gitignore": ".control-glass/*\n!.control-glass/tdd-lock.json\n", "control-glass.config.json": JSON.stringify(commands), ...entries });
  writeTddLockManifest(root, { phase: "spec-freeze" });
  commit(root, "approved baseline");
  return root;
}

export function cli(root: string, args: readonly string[], overrides: NodeJS.ProcessEnv = {}) {
  const env: NodeJS.ProcessEnv = { ...process.env, CI: "false" };
  for (const key of ["CONTROL_GLASS_BASE_REF", "CONTROL_GLASS_HEAD_REF", "CONTROL_GLASS_LOCK_BASE_REF", "CONTROL_GLASS_APPROVED_LOCK_SHA256"]) delete env[key];
  return spawnSync(process.execPath, ["--import", loader, entry, ...args], { cwd: root, env: { ...env, ...overrides }, encoding: "utf8", timeout: 25_000 });
}

export function tree(root: string): Readonly<Record<string, string>> {
  const entries: Record<string, string> = {};
  function visit(directory: string): void {
    for (const item of fs.readdirSync(directory, { withFileTypes: true })) {
      const full = path.join(directory, item.name);
      const relative = path.relative(root, full).split(path.sep).join("/");
      if (item.isSymbolicLink()) entries[relative] = "symlink";
      else if (item.isDirectory()) visit(full);
      else if (item.isFile()) entries[relative] = crypto.createHash("sha256").update(fs.readFileSync(full)).digest("hex");
    }
  }
  visit(root);
  return entries;
}

export function rpc(root: string, name: string, args: Record<string, unknown> = {}) {
  const response = handleMcpRequest({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }, root);
  const result = response?.result as { content?: readonly { text: string }[]; isError?: boolean } | undefined;
  const payload: unknown = result?.content?.[0] ? JSON.parse(result.content[0].text) : null;
  return { response, payload, isError: result?.isError };
}

export function runId(raw: string): RunId {
  const parsed = createRunId(raw);
  if (!parsed.ok) throw new Error("INVALID_FIXTURE_RUN_ID");
  return parsed.value;
}
