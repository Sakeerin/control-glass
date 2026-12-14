import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { previewDeslop, runDeslopEngine } from "../src/harness/deslop.js";
import { verifyTddLock, writeTddLockManifest } from "../src/harness/tdd-guard.js";
import { commit, fixture, repository, write } from "./review-fixtures.contract.js";

describe("Deslop source encoding", () => {
  const latin = Buffer.from("# coding: latin-1\nvalue = 'caf\xe9' # note\n", "latin1");
  it.each([
    ["latin.py", latin],
    ["declared.py", Buffer.from("#!/usr/bin/python\r\n# coding=cp1252\r\nvalue = 'text' # note\r\n")],
    ["bad.ts", Buffer.concat([Buffer.from("export const a = '"), Buffer.from([255]), Buffer.from("'; // note\n")])],
    ["wide.ts", Buffer.from("\ufeffexport const value = 1; // note\n", "utf16le")]
  ] as const)("refuses unsafe edits to %s before emitting a patch or writing bytes", (name, bytes) => {
    const root = fixture();
    const destination = path.join(root, name);
    fs.writeFileSync(destination, bytes);
    const issue = expect.objectContaining({ file: name, description: expect.stringMatching(/encod|UTF-8/i) });
    expect(previewDeslop(root)).toMatchObject({ passed: false, changes: [], issues: [issue] });
    expect(runDeslopEngine(root, true)).toMatchObject({ passed: false, cleanedCommentCount: 0, issues: [issue] });
    expect(fs.readFileSync(destination)).toEqual(bytes);
  });

  it.each(["", "\ufeff"])("preserves UTF-8 Python source bytes and runtime value with prefix %j", prefix => {
    const source = prefix + "# coding: utf-8\r\nprint('café'.encode().hex())  # note";
    const root = repository({ "value.py": source });
    const file = path.join(root, "value.py");
    const expected = Buffer.from(source.replace("# note", "      "));
    const execute = () => execFileSync("python", ["-I", "-B", file], { encoding: "utf8" }).trim();
    expect(execute()).toBe("636166c3a9");
    const preview = previewDeslop(root);
    expect(preview).toMatchObject({ passed: true, changes: [{ applicable: true }] });
    expect(fs.readFileSync(file)).toEqual(Buffer.from(source));
    execFileSync("git", ["-c", "core.autocrlf=false", "apply", "-"], { cwd: root, input: preview.changes[0]!.patch });
    expect(fs.readFileSync(file)).toEqual(expected);
    fs.writeFileSync(file, source);
    expect(runDeslopEngine(root, true)).toMatchObject({ passed: true, cleanedCommentCount: 1 });
    expect(fs.readFileSync(file)).toEqual(expected);
    expect(execute()).toBe("636166c3a9");
  });

  it("accepts ordinary strings on line one which resemble encoding declarations", () => {
    const root = fixture({ "value.py": "text = 'coding: latin-1' # note\n" });
    expect(previewDeslop(root)).toMatchObject({ passed: true, proposedCommentCount: 1 });
  });
});

describe("Deslop edit boundaries", () => {
  const source = "export const value = 1; // note\n";
  const protectedFiles = ["tests/helpers.ts", "nested/__fixtures__/data.ts", "src/core/contracts.ts", "support/pinned.ts"];

  it("previews and fixes only editable source and keeps the frozen lock valid", () => {
    const root = repository(Object.fromEntries([...protectedFiles, "src/free.ts"].map(file => [file, source])));
    write(root, "control-glass.config.json", JSON.stringify({ testLockFiles: ["support/pinned.ts"] }));
    writeTddLockManifest(root, { phase: "spec-freeze" });
    commit(root, "baseline");
    expect(verifyTddLock(root).passed).toBe(true);
    expect(previewDeslop(root).changes.map(change => change.file)).toEqual(["src/free.ts"]);
    expect(runDeslopEngine(root, true)).toMatchObject({ passed: true, cleanedCommentCount: 1 });
    for (const file of protectedFiles) expect(fs.readFileSync(path.join(root, file), "utf8")).toBe(source);
    expect(verifyTddLock(root)).toEqual({ passed: true, violations: [] });
  });

  it("keeps filenames already frozen even if subsequently removed from config", () => {
    const root = repository({ "src/pinned.ts": source, "control-glass.config.json": '{"testLockFiles":["src/pinned.ts"]}' });
    writeTddLockManifest(root, { phase: "spec-freeze" });
    write(root, "control-glass.config.json", "{}");
    expect(previewDeslop(root).changes).toEqual([]);
    expect(runDeslopEngine(root, true).cleanedCommentCount).toBe(0);
  });

  it("uses the repository lock for subdirectory fixes and changed-only previews", () => {
    const root = repository({ "src/pinned.ts": source, "src/free.ts": source, "control-glass.config.json": '{"testLockFiles":["src/pinned.ts"]}' });
    writeTddLockManifest(root, { phase: "spec-freeze" });
    commit(root, "baseline");
    for (const name of ["pinned", "free"]) write(root, "src/" + name + ".ts", source + "\n");
    const src = path.join(root, "src");
    expect(previewDeslop(src, { changedOnly: true }).changes.map(item => item.file)).toEqual(["free.ts"]);
    expect(runDeslopEngine(src, true).cleanedCommentCount).toBe(1);
    expect(fs.readFileSync(path.join(src, "pinned.ts"), "utf8")).toBe(source + "\n");
  });

  it("honors conventional fixture directories before the first freeze", () => {
    const root = fixture({ "fixtures/seed.ts": source, "fixture-tools/seed.ts": source });
    expect(previewDeslop(root).changes.map(item => item.file)).toEqual(["fixture-tools/seed.ts"]);
  });

  it("continues to report scan findings in protected source without editing it", () => {
    const root = fixture({ "src/core/contracts.ts": "debugger; // note\n" });
    expect(runDeslopEngine(root).issues).toContainEqual(expect.objectContaining({ kind: "DEBUG_LEFTOVER" }));
    expect(previewDeslop(root).changes).toEqual([]);
    expect(runDeslopEngine(root, true).cleanedCommentCount).toBe(0);
  });
});
