import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { initControlGlassProject, syncVendorConfigs } from "../src/index.js";
import { cli, tree } from "./operational-fixtures.contract.js";
import { fixture, write } from "./review-fixtures.contract.js";

const start = "<!-- control-glass:managed:start -->";
const end = "<!-- control-glass:managed:end -->";
const existing = { "CLAUDE.md": "\uFEFFlocal rules\r\n", "AGENTS.md": "local agents\n", ".github/keep": "keep" };
const skill = "skills/control-glass-mode/SKILL.md";

function snapshot(root: string) {
  return { files: tree(root), paths: fs.readdirSync(root, { recursive: true, encoding: "utf8" }).sort() };
}

afterEach(() => { vi.restoreAllMocks(); });

describe("Transactional vendor sync", () => {
  it.each(["{privateConfigValue", '{"mcpServers":[]}'])("rejects invalid MCP input before changing files (%s)", json => {
    const root = fixture({ ...existing, "mcp_config.json": json });
    const before = snapshot(root);
    expect(() => syncVendorConfigs(root)).toThrow(/mcp_config\.json/);
    expect(snapshot(root)).toEqual(before);
  });

  it.each([start, end, end + start, start + end + start + end])("aborts the whole plan on ambiguous markers (%s)", markers => {
    const root = fixture({ ...existing, ".windsurfrules": markers });
    const before = snapshot(root);
    expect(syncVendorConfigs(root)).toEqual({ syncedTargets: [], generatedFiles: [], conflicts: [".windsurfrules"] });
    expect(snapshot(root)).toEqual(before);
  });

  it("collects late copy conflicts together with earlier managed conflicts", () => {
    const root = fixture({ ...existing, ".windsurfrules": start, [skill]: "custom skill" });
    const before = snapshot(root);
    const report = syncVendorConfigs(root);
    expect(report.conflicts.map(file => file.split(path.sep).join("/"))).toEqual([".windsurfrules", skill]);
    expect(report.generatedFiles).toEqual([]);
    expect(report.syncedTargets).toEqual([]);
    expect(snapshot(root)).toEqual(before);
  });

  it("preflights directories blocked by existing regular files", () => {
    const root = fixture({ ...existing, ".agent": "local settings" });
    const before = snapshot(root);
    expect(() => syncVendorConfigs(root)).toThrow();
    expect(snapshot(root)).toEqual(before);
  });

  it("does not follow linked parent directories into another project", () => {
    const root = fixture(existing);
    const outside = fixture({ "commands/deslop.md": "external" });
    fs.symlinkSync(outside, path.join(root, ".claude"), "junction");
    const before = tree(root);
    const external = snapshot(outside);
    expect(() => syncVendorConfigs(root)).toThrow();
    expect(tree(root)).toEqual(before);
    expect(snapshot(outside)).toEqual(external);
  });

  it("cleans up a failed staging write without changing existing targets", () => {
    const root = fixture(existing);
    const before = snapshot(root);
    const writeFile = fs.writeFileSync;
    let calls = 0;
    vi.spyOn(fs, "writeFileSync").mockImplementation((file, data, options) => {
      writeFile(file, data, options);
      if (++calls === 4) throw new Error("simulated storage failure");
    });
    expect(() => syncVendorConfigs(root)).toThrow();
    expect(calls).toBeGreaterThanOrEqual(4);
    expect(snapshot(root)).toEqual(before);
  });

  it("rolls back both replacements and new files after a late publication failure", () => {
    const root = fixture(existing);
    const before = snapshot(root);
    const rename = fs.renameSync;
    let published = false;
    vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
      if (String(to) === path.join(root, "mcp_config.json")) {
        published = fs.existsSync(path.join(root, ".windsurfrules")) && fs.readFileSync(path.join(root, "CLAUDE.md"), "utf8").includes(start);
        throw new Error("simulated publication failure");
      }
      rename(from, to);
    });
    expect(() => syncVendorConfigs(root)).toThrow();
    expect(published).toBe(true);
    expect(snapshot(root)).toEqual(before);
  });

  it("keeps a concurrent edit and rolls back earlier files when a pending target changes", () => {
    const root = fixture(existing);
    const rename = fs.renameSync;
    vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
      rename(from, to);
      if (String(to) === path.join(root, "CLAUDE.md")) write(root, "AGENTS.md", "concurrent edit");
    });
    expect(() => syncVendorConfigs(root)).toThrow();
    expect(snapshot(root)).toEqual(snapshot(fixture({ ...existing, "AGENTS.md": "concurrent edit" })));
  });

  it("reports failed recovery, keeps the original bytes and continues rolling back other targets", () => {
    const root = fixture(existing);
    const rename = fs.renameSync;
    let failed = false;
    vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
      if (String(to) === path.join(root, "mcp_config.json")) failed = true;
      if (failed && ["mcp_config.json", "AGENTS.md"].includes(path.basename(String(to)))) throw new Error("storage unavailable");
      rename(from, to);
    });
    expect(() => syncVendorConfigs(root)).toThrow(/ROLLBACK.*AGENTS\.md/);
    expect(fs.readFileSync(path.join(root, "CLAUDE.md"), "utf8")).toBe(existing["CLAUDE.md"]);
    expect(fs.existsSync(path.join(root, ".windsurfrules"))).toBe(false);
    expect(Object.keys(tree(root)).some(file => fs.readFileSync(path.join(root, file), "utf8") === existing["AGENTS.md"])).toBe(true);
  });

  it.each(["cli", "npm"])("returns failure without a success banner for conflicts through %s", entry => {
    const root = fixture({ ...existing, ".windsurfrules": start });
    const before = snapshot(root);
    const loader = pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href;
    const result = entry === "cli" ? cli(root, ["sync-vendors"]) : spawnSync(process.execPath,
      ["--import", loader, path.resolve("src/harness/vendor-sync.ts")], { cwd: root, encoding: "utf8", timeout: 20_000 });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(".windsurfrules");
    expect(result.stdout).not.toMatch(/synced/i);
    expect(snapshot(root)).toEqual(before);
  }, 25_000);

  it("does not initialize files or freeze a lock after a vendor conflict", () => {
    const root = fixture({ [skill]: "custom skill" });
    const before = snapshot(root);
    expect(initControlGlassProject(root, "go")).toMatchObject({ createdFiles: [], conflicts: [expect.stringContaining("SKILL.md")] });
    expect(snapshot(root)).toEqual(before);
  });

  it("preserves custom MCP settings and file permissions, with no writes on a second run", () => {
    const server = { command: "custom", args: ["serve"] };
    const root = fixture({ ...existing, "mcp_config.json": JSON.stringify({ enabled: false, mcpServers: { "control-glass": server } }) });
    const config = path.join(root, "mcp_config.json");
    fs.chmodSync(config, 0o600);
    const mode = fs.statSync(config).mode;
    const report = syncVendorConfigs(root);
    expect(report.syncedTargets).toHaveLength(6);
    expect(report.generatedFiles).toContain("mcp_config.json");
    expect(JSON.parse(fs.readFileSync(config, "utf8"))).toEqual({ enabled: false, mcpServers: { "control-glass": server } });
    expect(fs.statSync(config).mode).toBe(mode);
    const before = snapshot(root);
    const writes = vi.spyOn(fs, "writeFileSync");
    const renames = vi.spyOn(fs, "renameSync");
    expect(syncVendorConfigs(root).conflicts).toEqual([]);
    expect(writes).not.toHaveBeenCalled();
    expect(renames).not.toHaveBeenCalled();
    expect(snapshot(root)).toEqual(before);
  });
});
