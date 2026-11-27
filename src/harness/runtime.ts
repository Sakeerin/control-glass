import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { type Result, ok, err } from "../core/contracts.js";

export function isDirectExecution(moduleUrl: string): boolean {
  const entry = process.argv[1];
  if (!entry || !moduleUrl.startsWith("file:")) return false;
  try { return fs.realpathSync.native(entry) === fs.realpathSync.native(fileURLToPath(moduleUrl)); }
  catch { return false; }
}

export function readGit(rootDir: string, args: readonly string[]): Result<string, "GIT_UNAVAILABLE"> {
  try {
    return ok(execFileSync("git", [...args], { cwd: rootDir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 15_000, maxBuffer: 16 * 1024 * 1024 }));
  } catch {
    return err("GIT_UNAVAILABLE");
  }
}

export function readGitWorkingPaths(rootDir: string, withinDirectory = false): Result<readonly string[], "GIT_STATUS_UNAVAILABLE"> {
  const status = readGit(rootDir, ["--no-optional-locks", "status", "--porcelain=v1", "-z", "--untracked-files=all", ...(withinDirectory ? ["--", "."] : [])]);
  if (!status.ok) return err("GIT_STATUS_UNAVAILABLE");
  const records = status.value.split("\0");
  const files: string[] = [];
  for (let index = 0; index < records.length; index++) {
    const record = records[index];
    if (!record || record.length < 4) continue;
    files.push(record.slice(3));
    if (/^[RC]|^.[RC]/.test(record.slice(0, 2))) {
      const origin = records[++index];
      if (origin) files.push(origin);
    }
  }
  return ok(files);
}
