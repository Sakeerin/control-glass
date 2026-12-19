import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { initControlGlassProject, syncVendorConfigs } from "../src/index.js";
import { tree } from "./operational-fixtures.contract.js";
import { fixture } from "./review-fixtures.contract.js";

const logo = "assets/logo.svg";
const bundled = fs.readFileSync(logo);
const manifest = fs.readFileSync("plugin.json", "utf8");

afterEach(() => { vi.restoreAllMocks(); });

describe("Bundled plugin logo", () => {
  it("installs the exact asset referenced by the generated manifest", () => {
    const root = fixture();
    const result = initControlGlassProject(root);
    expect(JSON.parse(fs.readFileSync(path.join(root, "plugin.json"), "utf8"))).toMatchObject({ logo });
    expect(result.createdFiles).toContain(logo);
    expect(fs.readFileSync(path.join(root, logo))).toEqual(bundled);
  });

  it("repairs an older installation once without rewriting the manifest or lock", () => {
    const root = fixture({ "plugin.json": manifest });
    initControlGlassProject(root);
    if (fs.existsSync(path.join(root, logo))) fs.unlinkSync(path.join(root, logo));
    const before = tree(root);
    expect(initControlGlassProject(root).createdFiles).toContain(logo);
    expect(fs.readFileSync(path.join(root, logo))).toEqual(bundled);
    expect(tree(root)).toEqual({ ...before, [logo]: expect.any(String) });
    expect(initControlGlassProject(root).createdFiles).not.toContain(logo);
  });

  it("includes the asset when standalone vendor sync creates plugin.json", () => {
    const root = fixture();
    expect(syncVendorConfigs(root).generatedFiles).toContain(logo);
    expect(fs.readFileSync(path.join(root, logo))).toEqual(bundled);
  });

  it("preserves a local logo", () => {
    const root = fixture({ [logo]: "<svg>local</svg>" });
    expect(initControlGlassProject(root).createdFiles).not.toContain(logo);
    expect(fs.readFileSync(path.join(root, logo), "utf8")).toBe("<svg>local</svg>");
  });

  it.each(["../custom.svg", "assets/brand.svg"])("leaves custom plugin references untouched (%s)", reference => {
    const custom = JSON.stringify({ name: "control-glass", logo: reference });
    const root = fixture({ "plugin.json": custom });
    initControlGlassProject(root);
    expect(fs.readFileSync(path.join(root, "plugin.json"), "utf8")).toBe(custom);
    expect(fs.existsSync(path.join(root, "assets"))).toBe(false);
  });

  it("rejects linked asset directories before writing files", () => {
    const root = fixture();
    const outside = fixture();
    fs.symlinkSync(outside, path.join(root, "assets"), "junction");
    expect(() => initControlGlassProject(root)).toThrow(/assets/);
    expect(tree(root)).toEqual({ assets: "symlink" });
    expect(tree(outside)).toEqual({});
  });

  it("rolls back the generated manifest and vendor changes when the logo cannot be published", () => {
    const root = fixture({ "CLAUDE.md": "local" });
    const before = tree(root);
    const rename = fs.renameSync;
    vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
      if (String(to) === path.join(root, logo)) throw new Error("blocked logo");
      rename(from, to);
    });
    expect(() => initControlGlassProject(root)).toThrow(/blocked logo/);
    expect(tree(root)).toEqual(before);
    expect(fs.readdirSync(root)).toEqual(["CLAUDE.md"]);
  });
});
