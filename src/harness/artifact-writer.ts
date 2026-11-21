import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";

export function writeJsonArtifact(destination: string, value: unknown, options: { readonly exclusive?: boolean; readonly maxBytes?: number } = {}): void {
  const content = JSON.stringify(value, null, 2) + "\n";
  if (options.maxBytes !== undefined && Buffer.byteLength(content, "utf8") > options.maxBytes) throw new Error("ARTIFACT_SIZE_LIMIT_EXCEEDED");
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  const temporary = destination + "." + process.pid + "." + randomUUID() + ".tmp";
  try {
    fs.writeFileSync(temporary, content, { encoding: "utf8", flag: "wx" });
    if (options.exclusive) fs.linkSync(temporary, destination);
    else fs.renameSync(temporary, destination);
  } finally {
    if (fs.existsSync(temporary)) fs.unlinkSync(temporary);
  }
}
