import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { initControlGlassProject, syncVendorConfigs } from "../src/index.js";
import { writeTddLockManifest } from "../src/harness/tdd-guard.js";
import { cli, tree } from "./operational-fixtures.contract.js";
import { commit, fixture, git, repository, write } from "./review-fixtures.contract.js";

const start = "# control-glass:managed:start";
const end = "# control-glass:managed:end";
const lock = ".control-glass/tdd-lock.json";
const outputs = [
  ".control-glass/evidence-latest.json", ".control-glass/evidence/run.json",
  ".control-glass/evidence/history.idx", ".control-glass/dependency-graph.json",
  ".control-glass/bench-latest.json", ".control-glass/evidence-latest.json.123.id.tmp",
  ".control-glass/cache/results.bin", ".control-glass-sync-aa1234/1-mcp_config.json.original"
];

function ignoreText(root: string): string {
  return fs.readFileSync(path.join(root, ".gitignore"), "utf8");
}

function untracked(root: string): string[] {
  return git(root, "ls-files", "--others", "--exclude-standard", "-z").split("\0").filter(Boolean);
}

afterEach(() => { vi.restoreAllMocks(); });

describe("Consumer .gitignore during init", () => {
  it("keeps generated output out of Git while the lock and project files can be committed", () => {
    const root = repository();
    expect(initControlGlassProject(root).createdFiles).toContain(".gitignore");
    for (const file of outputs) write(root, file, "generated");
    const visible = [".gitignore", lock, "feature-map.json", "nested/.control-glass/evidence-latest.json", "src/cache/notes.txt", "evidence-latest.json"];
    for (const file of visible.slice(3)) write(root, file, "user data");
    commit(root, "initial project");
    const tracked = git(root, "ls-files", "-z").split("\0");
    expect(tracked).toEqual(expect.arrayContaining(visible));
    expect(tracked.filter(file => outputs.includes(file))).toEqual([]);
  }, 15_000);

  it("overrides broad legacy ignores for the lock without exposing private project artifacts", () => {
    const root = repository({ ".gitignore": ".control-glass/\n*.json\nprivate/\n" });
    initControlGlassProject(root);
    for (const file of [".control-glass/private.log", "private/notes.md", "local.json"]) write(root, file, "private");
    const files = untracked(root);
    expect(files).toContain(lock);
    expect(files).not.toContain(".control-glass/private.log");
    expect(files).not.toContain("private/notes.md");
    expect(files).not.toContain("local.json");
  });

  it("preserves the BOM, CRLF, trailing spaces and a final user rule without a newline", () => {
    const original = "\uFEFF# ข้อมูลส่วนตัว  \r\nlocal/\r\n!important.txt";
    const root = fixture({ ".gitignore": original });
    initControlGlassProject(root);
    const text = ignoreText(root);
    expect(text.startsWith(original + "\r\n")).toBe(true);
    expect(text).toContain(start + "\r\n");
    expect(text.replaceAll("\r\n", "")).not.toContain("\n");
    expect(text.split("\uFEFF")).toHaveLength(2);
  });

  it("refreshes one outdated block, keeping user rules on both sides and restoring Git precedence", () => {
    const root = repository({ ".gitignore": "logs/\n" + start + "\nobsolete/\n" + end + "\nnotes/\n.control-glass/\n" });
    initControlGlassProject(root);
    const text = ignoreText(root);
    expect(text).toContain("logs/\n");
    expect(text).toContain("notes/\n.control-glass/\n");
    expect(text).not.toContain("obsolete/");
    expect(text.split(start)).toHaveLength(2);
    expect(text.split(end)).toHaveLength(2);
    expect(untracked(root)).toContain(lock);
  });

  it("does not rewrite an up-to-date file or rebaseline an existing test lock", () => {
    const root = fixture({ ".gitignore": "local/\n", "tests/a.spec.ts": "export const expected = 1;" });
    initControlGlassProject(root);
    expect(ignoreText(root)).toContain(start);
    write(root, "tests/a.spec.ts", "export const expected = 2;");
    const before = tree(root);
    const rename = vi.spyOn(fs, "renameSync");
    const save = vi.spyOn(fs, "writeFileSync");
    expect(initControlGlassProject(root).createdFiles).not.toContain(".gitignore");
    expect(tree(root)).toEqual(before);
    expect(rename).not.toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();
  });

  it.each([start, end, end + "\n" + start, [start, end, start, end].join("\n")])("rejects ambiguous markers before writing anything (%s)", markers => {
    const root = fixture({ ".gitignore": markers, "AGENTS.md": "local" });
    const before = tree(root);
    expect(initControlGlassProject(root)).toEqual({ createdFiles: [], conflicts: [".gitignore"] });
    expect(tree(root)).toEqual(before);
  });

  it("leaves non-UTF-8 ignore rules untouched and aborts before vendor writes", () => {
    const root = fixture();
    fs.writeFileSync(path.join(root, ".gitignore"), Buffer.from([255, 254, 65, 0]));
    const before = tree(root);
    expect(() => initControlGlassProject(root)).toThrow(/\.gitignore/);
    expect(tree(root)).toEqual(before);
  });

  it("does not write through a linked .gitignore destination", () => {
    const root = fixture();
    const outside = fixture({ "keep.md": "local" });
    fs.symlinkSync(outside, path.join(root, ".gitignore"), "junction");
    const before = tree(root);
    expect(() => initControlGlassProject(root)).toThrow(/\.gitignore/);
    expect(tree(root)).toEqual(before);
    expect(fs.readdirSync(outside)).toEqual(["keep.md"]);
  });

  it("respects an explicitly frozen .gitignore", () => {
    const root = repository({ ".gitignore": "keep/\n", "control-glass.config.json": '{"testLockFiles":[".gitignore"]}' });
    writeTddLockManifest(root, { phase: "spec-freeze" });
    const before = tree(root);
    expect(initControlGlassProject(root)).toEqual({ createdFiles: [], conflicts: [".gitignore"] });
    expect(tree(root)).toEqual(before);
  });

  it("rolls back vendor files when publishing .gitignore fails", () => {
    const root = fixture({ ".gitignore": "local/\n", "CLAUDE.md": "custom" });
    const before = tree(root);
    const rename = fs.renameSync;
    vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
      if (String(to) === path.join(root, ".gitignore")) throw new Error("blocked ignore file");
      rename(from, to);
    });
    expect(() => initControlGlassProject(root)).toThrow(/blocked ignore file/);
    expect(tree(root)).toEqual(before);
    expect(fs.readdirSync(root).sort()).toEqual([".gitignore", "CLAUDE.md"]);
  });

  it("leaves Git policy alone during standalone sync and failed init", () => {
    const root = fixture({ ".gitignore": "custom/\n" });
    syncVendorConfigs(root);
    expect(ignoreText(root)).toBe("custom/\n");
    write(root, "skills/control-glass-mode/SKILL.md", "custom");
    expect(initControlGlassProject(root).conflicts).not.toHaveLength(0);
    expect(ignoreText(root)).toBe("custom/\n");
  });

  it("keeps already tracked reports in the index and new reports out through the CLI", () => {
    const root = repository({ [outputs[0]!]: "{}" });
    commit(root, "tracked report");
    const result = cli(root, ["init"]);
    expect(result.status).toBe(0);
    write(root, ".control-glass/evidence/new.json", "new");
    expect(git(root, "ls-files", "--cached")).toBe(outputs[0]);
    expect(untracked(root)).toContain(lock);
    expect(untracked(root)).not.toContain(".control-glass/evidence/new.json");
  }, 20_000);
});
