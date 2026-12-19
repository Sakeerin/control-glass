import fs from "node:fs";
import path from "node:path";
import { decodeUtf8Source } from "./text-decoder.js";

export interface VendorFile {
  readonly relative: string;
  readonly destination: string;
  readonly original: string | undefined;
  readonly mode: number | undefined;
}

export interface VendorChange extends VendorFile {
  readonly content: string;
}

function ensureDirectory(directory: string, created?: string[]): void {
  const entry = fs.lstatSync(directory, { throwIfNoEntry: false });
  if (entry) {
    if (!entry.isDirectory()) throw new Error("UNSAFE_VENDOR_DIRECTORY: " + directory);
  } else if (created) {
    fs.mkdirSync(directory);
    created.push(directory);
  }
}

export function readVendorFile(root: string, relative: string, created?: string[]): VendorFile {
  const destination = path.join(root, relative);
  let directory = root;
  for (const part of path.normalize(relative).split(path.sep).slice(0, -1)) {
    directory = path.join(directory, part);
    ensureDirectory(directory, created);
  }
  const entry = fs.lstatSync(destination, { throwIfNoEntry: false });
  if (!entry) return { relative, destination, original: undefined, mode: undefined };
  if (!entry.isFile()) throw new Error("UNSAFE_VENDOR_FILE: " + relative);
  const original = decodeUtf8Source(fs.readFileSync(destination));
  if (original === null) throw new Error("INVALID_VENDOR_ENCODING: " + relative);
  return { relative, destination, original, mode: entry.mode & 0o777 };
}

interface StagedFile extends VendorChange {
  readonly staged: string;
  readonly backup: string;
}

function stageFile(file: string, text: string, mode: number | undefined): void {
  fs.writeFileSync(file, text, { flag: "wx", mode: mode ?? 0o666 });
  if (mode !== undefined && process.platform !== "win32") fs.chmodSync(file, mode);
}

function restoreFiles(root: string, published: StagedFile[], created: string[]): string[] {
  const failed: string[] = [];
  for (const file of published.reverse()) {
    try {
      const current = readVendorFile(root, file.relative);
      if (current.original !== file.content) throw new Error("VENDOR_FILE_CHANGED");
      if (file.original === undefined) fs.unlinkSync(file.destination);
      else fs.renameSync(file.backup, file.destination);
    } catch { failed.push(file.relative); }
  }
  for (const directory of created.reverse()) {
    try { fs.rmdirSync(directory); }
    catch { failed.push(path.relative(root, directory)); }
  }
  return failed;
}

function publishBatch(root: string, workspace: string, changes: readonly VendorChange[]): void {
  const files = changes.map((file, index) => ({
    ...file,
    staged: path.join(workspace, index + ".new"),
    backup: path.join(workspace, index + "-" + path.basename(file.destination) + ".original")
  }));
  const published: StagedFile[] = [];
  const created: string[] = [];
  const recoveryFiles = new Set<string>();
  try {
    for (const file of files) {
      stageFile(file.staged, file.content, file.mode);
      if (file.original !== undefined) stageFile(file.backup, file.original, file.mode);
    }
    for (const file of files) {
      const current = readVendorFile(root, file.relative, created);
      if (current.original !== file.original || current.mode !== file.mode) throw new Error("VENDOR_FILE_CHANGED: " + file.relative);
      fs.renameSync(file.staged, file.destination);
      published.push(file);
    }
  } catch (error) {
    const failed = restoreFiles(root, published, created);
    if (failed.length > 0) {
      for (const file of published) {
        if (file.original !== undefined && failed.includes(file.relative)) recoveryFiles.add(file.backup);
      }
      const recovery = recoveryFiles.size > 0 ? ". Recovery files: " + [...recoveryFiles].join(", ") : "";
      throw new Error("VENDOR_SYNC_ROLLBACK_FAILED: " + failed.join(", ") + recovery, { cause: error });
    }
    throw error;
  } finally {
    for (const file of files) {
      if (fs.existsSync(file.staged)) fs.unlinkSync(file.staged);
      if (!recoveryFiles.has(file.backup) && fs.existsSync(file.backup)) fs.unlinkSync(file.backup);
    }
    if (recoveryFiles.size === 0) fs.rmdirSync(workspace);
  }
}

export function publishVendorFiles(root: string, changes: readonly VendorChange[]): void {
  if (changes.length === 0) return;
  for (const file of changes) {
    if (file.original !== undefined) fs.accessSync(file.destination, fs.constants.W_OK);
  }
  const missing: string[] = [];
  for (let directory = root; !fs.existsSync(directory); directory = path.dirname(directory)) {
    if (path.dirname(directory) === directory) throw new Error("VENDOR_ROOT_UNAVAILABLE: " + root);
    missing.push(directory);
  }
  const created: string[] = [];
  try {
    for (const directory of missing.reverse()) ensureDirectory(directory, created);
    publishBatch(root, fs.mkdtempSync(path.join(root, ".control-glass-sync-")), changes);
  } catch (error) {
    for (const directory of created.reverse()) {
      try { fs.rmdirSync(directory); } catch { break; }
    }
    throw error;
  }
}
