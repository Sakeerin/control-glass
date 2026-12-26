import path from "node:path";
import type { DiffOptions } from "./diff-reviewer.js";
import { readGit } from "./runtime.js";

const commitId = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;

export function effectiveRefs(rootDir: string, options: DiffOptions) {
  const local = path.resolve(rootDir) === process.cwd();
  return {
    baseRef: options.baseRef ?? (local ? process.env["CONTROL_GLASS_BASE_REF"] : undefined),
    headRef: options.headRef ?? (local ? process.env["CONTROL_GLASS_HEAD_REF"] : undefined)
  };
}

function resolveCommit(rootDir: string, ref: string): string | null {
  if (!ref || ref.startsWith("-")) return null;
  const result = readGit(rootDir, ["rev-parse", "--verify", "--end-of-options", ref + "^{commit}"]);
  return result.ok && commitId.test(result.value.trim()) ? result.value.trim() : null;
}

export function matchesCheckout(rootDir: string, ref: string): boolean {
  const head = resolveCommit(rootDir, "HEAD");
  return head !== null && head === resolveCommit(rootDir, ref);
}

export function indexFlagError(rootDir: string): "GIT_INDEX_FLAGS_UNSAFE" | "GIT_INDEX_FLAGS_UNAVAILABLE" | null {
  const list = readGit(rootDir, ["--no-optional-locks", "ls-files", "-v", "-z", "--full-name", "--", ":/"]);
  if (!list.ok) return "GIT_INDEX_FLAGS_UNAVAILABLE";
  return /(?:^|\0)[a-zS] /.test(list.value) ? "GIT_INDEX_FLAGS_UNSAFE" : null;
}

function readSnapshot(rootDir: string) {
  const status = readGit(rootDir, ["--no-optional-locks", "status", "--porcelain=v2", "--branch", "--no-renames", "--ignore-submodules=none", "--untracked-files=all", "-z"]);
  if (!status.ok) return null;
  const records = status.value.split("\0");
  const head = records[0]?.match(/^# branch\.oid (.+)$/)?.[1];
  if (!head || !commitId.test(head)) return null;
  const changes = records.filter(record => record && !record.startsWith("# "));
  return { head, dirty: changes.length > 0, state: changes.join("\0") };
}

export function beginVerification(rootDir: string, options: DiffOptions) {
  const { baseRef, headRef } = effectiveRefs(rootDir, options);
  const flagError = indexFlagError(rootDir);
  const initial = readSnapshot(rootDir);
  const gitHead = initial?.head ?? null;
  const baseCommit = baseRef === undefined ? null : resolveCommit(rootDir, baseRef);
  const requestedHead = headRef === undefined ? null : resolveCommit(rootDir, headRef);
  const target = headRef === undefined ? gitHead : requestedHead;
  const ancestor = baseCommit && target ? readGit(rootDir, ["merge-base", baseCommit, target]) : null;
  const mergeBase = ancestor?.ok ? ancestor.value.trim() : null;
  const errors: string[] = [];
  if (flagError) errors.push(flagError);
  if (!initial) errors.push("GIT_SNAPSHOT_UNAVAILABLE");
  if (headRef !== undefined) {
    if (baseRef === undefined) errors.push("HEAD_REQUIRES_BASE_REF");
    if (!requestedHead || requestedHead !== gitHead) errors.push("HEAD_MISMATCH");
    if (initial?.dirty) errors.push("DIRTY_TARGET_SNAPSHOT");
  }
  if (baseRef !== undefined && !mergeBase) errors.push("DIFF_BASE_UNAVAILABLE");
  const pinned: DiffOptions = {
    ...options,
    ...(baseCommit ? { baseRef: baseCommit } : {}),
    ...(baseCommit && target ? { headRef: target } : {})
  };
  function finish(sourceStable: boolean) {
    const final = readSnapshot(rootDir);
    const finalFlagError = indexFlagError(rootDir);
    const changed = flagError !== finalFlagError || initial?.head !== final?.head || initial?.state !== final?.state ||
      (headRef !== undefined && requestedHead !== resolveCommit(rootDir, headRef));
    const snapshotVerified = !!initial && !initial.dirty && !changed && sourceStable && errors.length === 0;
    return {
      changed,
      finalFlagError,
      provenance: { gitHead, baseCommit, mergeBase, requestedHead, verifiedHead: snapshotVerified ? gitHead : null,
        workingTreeDirty: flagError ? null : initial?.dirty ?? null, snapshotVerified }
    };
  }
  return { errors, pinned, finish };
}
