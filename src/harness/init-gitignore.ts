import { err, ok, type Result } from "../core/contracts.js";
import { protectedEditPaths } from "./tdd-guard.js";
import { readVendorFile, type VendorChange } from "./vendor-files.js";

const rules = [
  "# control-glass:managed:start",
  "!/.control-glass/",
  "/.control-glass/*",
  "!/.control-glass/tdd-lock.json",
  "/.control-glass-sync-*/",
  "# control-glass:managed:end"
];

function mergeIgnoreRules(original: string): string | null {
  const bom = original.startsWith("\uFEFF") ? "\uFEFF" : "";
  const body = original.slice(bom.length);
  const markers = [...body.matchAll(/^# control-glass:managed:(start|end)[ \t]*(?:\r?\n|$)/gm)];
  let userRules = body;
  if (markers.length > 0) {
    const [start, end] = markers;
    if (markers.length !== 2 || start?.[1] !== "start" || end?.[1] !== "end") return null;
    userRules = body.slice(0, start.index) + body.slice(end.index + end[0].length);
  }
  const newline = /\r?\n/.exec(userRules)?.[0] ?? /\r?\n/.exec(body)?.[0] ?? "\n";
  const separator = userRules.length > 0 && !userRules.endsWith("\n") ? newline : "";
  return bom + userRules + separator + rules.join(newline) + newline;
}

export function planGitignore(root: string): Result<VendorChange | undefined, ".gitignore"> {
  const file = readVendorFile(root, ".gitignore");
  const content = mergeIgnoreRules(file.original ?? "");
  if (content === file.original) return ok(undefined);
  if (content === null || protectedEditPaths(root, [file.destination]).has(file.destination)) return err(".gitignore");
  return ok({ ...file, content });
}
