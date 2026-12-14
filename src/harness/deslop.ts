import { isDirectExecution, readGit, readGitWorkingPaths } from "./runtime.js";
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { TextDecoder } from "node:util";
import { protectedEditPaths } from "./tdd-guard.js";
import { typeScriptComments, typeScriptCompilerDirectives, typeScriptSyntaxErrors, replaceSourceRanges } from "./source-analysis.js";
import { checkGoSyntax, parsePythonSource, parsePhpTokens } from "./native-source-parser.js";
import { REPORT_SCHEMA_VERSION } from "../core/operations/contracts.js";
import { createSecretRedactor, redactReportStrings } from "./secret-redaction.js";
import {
  collectPolyglotSourceFiles,
  detectLanguageFromFile,
  scanNonTsSlop,
  stripNonTsComments,
  type SupportedLanguage
} from "./polyglot-engine.js";

export interface SlopIssue {
  readonly file: string;
  readonly line: number;
  readonly kind:
    | "COMMENT_SLOP"
    | "EMPTY_CATCH_BLOCK"
    | "TRIVIAL_PASS_THROUGH_WRAPPER"
    | "DEBUG_LEFTOVER"
    | "SWALLOWED_ERROR_RESULT"
    | "INVALID_SOURCE";
  readonly description: string;
}

export interface DeslopReport {
  readonly passed: boolean;
  readonly scannedFiles: number;
  readonly cleanedCommentCount: number;
  readonly issues: readonly SlopIssue[];
}

function planCommentEdit(content: string, file: string, language: SupportedLanguage): { readonly cleanedText: string; readonly removedCount: number } {
  if (language === "typescript") {
    const scriptKind = file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
    const source = ts.createSourceFile(file, content, ts.ScriptTarget.Latest, true, scriptKind);
    if (typeScriptSyntaxErrors(source).length > 0) throw new Error("INVALID_SOURCE");
    const directives = typeScriptCompilerDirectives(source);
    const ranges = typeScriptComments(source).filter(range => !directives.has(range.start));
    if (ranges.length === 0) return { cleanedText: content, removedCount: 0 };
    const cleanedText = replaceSourceRanges(content, ranges, /[^\r\n\u2028\u2029]/g);
    const edited = ts.createSourceFile(file, cleanedText, ts.ScriptTarget.Latest, true, scriptKind);
    if (typeScriptSyntaxErrors(edited).length > 0) throw new Error("INVALID_SOURCE");
    return { cleanedText, removedCount: ranges.length };
  }
  if (language === "go") checkGoSyntax(content);
  const stripped = stripNonTsComments(content, language);
  if (language === "go" && stripped.removedCount > 0) checkGoSyntax(stripped.cleanedText);
  if (language === "python" && parsePythonSource(content).canonicalAst !== parsePythonSource(stripped.cleanedText).canonicalAst) throw new Error("AUTOFIX_CHANGED_EXECUTABLE_SYNTAX");
  if (language === "php") parsePhpTokens(stripped.cleanedText);
  return stripped;
}

export interface DeslopPreviewChange {
  readonly file: string;
  readonly patch: string;
  readonly applicable: boolean;
  readonly redacted: boolean;
}

export interface DeslopPreviewReport {
  readonly schemaVersion: typeof REPORT_SCHEMA_VERSION;
  readonly passed: boolean;
  readonly scannedFiles: number;
  readonly proposedCommentCount: number;
  readonly changes: readonly DeslopPreviewChange[];
  readonly issues: readonly (SlopIssue | { readonly file: string; readonly line: number; readonly kind: "PATCH_REDACTED"; readonly description: string })[];
}

function unifiedPatch(file: string, before: string, after: string): string {
  const oldLines = before.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  const newLines = after.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  let prefix = 0;
  while (prefix < oldLines.length && prefix < newLines.length && oldLines[prefix] === newLines[prefix]) prefix++;
  let suffix = 0;
  while (suffix < oldLines.length - prefix && suffix < newLines.length - prefix && oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]) suffix++;
  const start = Math.max(0, prefix - 3);
  const oldEnd = oldLines.length - Math.max(0, suffix - 3);
  const newEnd = newLines.length - Math.max(0, suffix - 3);
  const quote = (name: string): string => /[\s"\\\x00-\x1f\x7f-\uffff]/.test(name) ? JSON.stringify(name) : name;
  const line = (marker: string, value: string): string => marker + value + (value.endsWith("\n") ? "" : "\n\\ No newline at end of file\n");
  let patch = "--- " + quote("a/" + file) + "\n+++ " + quote("b/" + file) + "\n@@ -" + (oldEnd === start ? start : start + 1) + "," + (oldEnd - start) + " +" + (newEnd === start ? start : start + 1) + "," + (newEnd - start) + " @@\n";
  for (const value of oldLines.slice(start, prefix)) patch += line(" ", value);
  for (const value of oldLines.slice(prefix, oldLines.length - suffix)) patch += line("-", value);
  for (const value of newLines.slice(prefix, newLines.length - suffix)) patch += line("+", value);
  for (const value of oldLines.slice(oldLines.length - suffix, oldEnd)) patch += line(" ", value);
  return patch;
}

export interface DeslopPreviewOptions { readonly changedOnly?: boolean; }

function changedPreviewFiles(rootDir: string): readonly string[] {
  const status = readGitWorkingPaths(rootDir, true);
  if (!status.ok) throw new Error(status.error);
  if (status.value.length === 0) return [];
  const prefix = readGit(rootDir, ["rev-parse", "--show-prefix"]);
  if (!prefix.ok) throw new Error("GIT_STATUS_UNAVAILABLE");
  const directory = prefix.value.replace(/\r?\n$/, "");
  const changed = new Set(status.value);
  return collectPolyglotSourceFiles(rootDir).filter(file => changed.has(directory + path.relative(rootDir, file).split(path.sep).join("/")));
}

export function previewDeslop(rootDir: string = process.cwd(), options: DeslopPreviewOptions = {}): DeslopPreviewReport {
  const files = options.changedOnly ? changedPreviewFiles(rootDir) : collectPolyglotSourceFiles(rootDir);
  const { report, changes, proposedCommentCount } = processDeslopFiles(rootDir, files, "preview");
  const issues: DeslopPreviewReport["issues"][number][] = [...report.issues];
  for (const change of changes) {
    if (change.redacted) issues.push({ file: change.file, line: 1, kind: "PATCH_REDACTED", description: "The displayed patch contains redactions and cannot be applied." });
  }
  return redactReportStrings({ schemaVersion: REPORT_SCHEMA_VERSION, passed: issues.length === 0, scannedFiles: files.length, proposedCommentCount, changes, issues });
}

function isTrivialPassThroughFunction(node: ts.FunctionDeclaration): boolean {
  if (!node.body || node.body.statements.length !== 1 || node.parameters.length === 0) {
    return false;
  }
  const stmt = node.body.statements[0];
  if (!stmt || !ts.isReturnStatement(stmt) || !stmt.expression) {
    return false;
  }
  if (!ts.isCallExpression(stmt.expression)) {
    return false;
  }
  const callExpr = stmt.expression;
  if (callExpr.arguments.length !== node.parameters.length) {
    return false;
  }
  return node.parameters.every((param, idx) => {
    const arg = callExpr.arguments[idx];
    return (
      ts.isIdentifier(param.name) &&
      arg !== undefined &&
      ts.isIdentifier(arg) &&
      param.name.text === arg.text
    );
  });
}

function scanDeslopSource(content: string, relPath: string, lang: SupportedLanguage, issues: SlopIssue[]): void {
  if (lang === "typescript") {
    const isHarness = relPath.startsWith("src/harness/");
    const scriptKind = relPath.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
    const sf = ts.createSourceFile(
      relPath,
      content,
      ts.ScriptTarget.Latest,
      true,
      scriptKind
    );

    const visit = (node: ts.Node): void => {
      if (ts.isCatchClause(node) && node.block.statements.length === 0 && !isHarness) {
        const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
        issues.push({
          file: relPath,
          line,
          kind: "EMPTY_CATCH_BLOCK",
          description:
            "Swallowing exceptions via an empty catch block is AI slop. Return an explicit err(...) Result."
        });
      }

      if (ts.isDebuggerStatement(node)) {
        const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
        issues.push({
          file: relPath,
          line,
          kind: "DEBUG_LEFTOVER",
          description: "Leftover debugger statement detected."
        });
      }

      if (ts.isFunctionDeclaration(node) && isTrivialPassThroughFunction(node)) {
        const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
        const fnName = node.name?.text ?? "anonymous";
        issues.push({
          file: relPath,
          line,
          kind: "TRIVIAL_PASS_THROUGH_WRAPPER",
          description: `Function '${fnName}' is a redundant 1-to-1 pass-through wrapper. Call the underlying function directly.`
        });
      }

      ts.forEachChild(node, visit);
    };

    visit(sf);
  } else {
    issues.push(...scanNonTsSlop(content, relPath, lang).map(({ file, line, kind, description }) => ({ file, line, kind, description })));
  }
}

const strictUtf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function editableUtf8(bytes: Buffer, language: SupportedLanguage): string | null {
  if (bytes.includes(0)) return null;
  let text: string;
  try { text = strictUtf8.decode(bytes); }
  catch { return null; }
  if (language === "python") {
    const [first = "", second = ""] = text.replace(/^\uFEFF/, "").split(/\r\n|[\r\n]/, 2);
    const cookie = /^[ \t\f]*#[^\r\n]*?coding[:=][ \t]*([-\w.]+)/;
    const declared = cookie.exec(first) ?? (/^[ \t\f]*(?:#|$)/.test(first) ? cookie.exec(second) : null);
    if (declared) {
      const encoding = declared[1]?.toLowerCase().replace(/_/g, "-") ?? "";
      const canonical = encoding === "utf-8" || encoding.startsWith("utf-8-");
      if (!canonical && (text.startsWith("\uFEFF") || !["utf8", "utf", "u8", "cp65001"].includes(encoding))) return null;
    }
  }
  return text;
}

function processDeslopFiles(rootDir: string, files: readonly string[], mode: "scan" | "preview" | "fix") {
  const protectedFiles = mode === "scan" ? new Set<string>() : protectedEditPaths(rootDir, files);
  const issues: SlopIssue[] = [];
  const changes: DeslopPreviewChange[] = [];
  const redact = createSecretRedactor();
  let cleanedCommentCount = 0;
  let proposedCommentCount = 0;
  for (const absolute of files) {
    const file = path.relative(rootDir, absolute).split(path.sep).join("/");
    const language = detectLanguageFromFile(absolute);
    if (!language) continue;
    const editable = mode !== "scan" && !protectedFiles.has(absolute);
    const bytes = fs.readFileSync(absolute);
    const original = editable ? editableUtf8(bytes, language) : bytes.toString("utf8");
    if (original === null) {
      issues.push({ file, line: 1, kind: "INVALID_SOURCE", description: "Unsupported or invalid source encoding. Deslop edits UTF-8 source only." });
      continue;
    }
    const prefix = language === "python" && original.startsWith("\uFEFF") ? "\uFEFF" : "";
    let content = original.slice(prefix.length);
    try {
      if (mode !== "fix") scanDeslopSource(content, file, language, issues);
      if (editable) {
        const plan = planCommentEdit(content, file, language);
        if (plan.removedCount > 0) {
          const edited = prefix + plan.cleanedText;
          if (mode === "fix") {
            fs.writeFileSync(absolute, edited, "utf8");
            cleanedCommentCount += plan.removedCount;
            content = plan.cleanedText;
          } else {
            const rawPatch = unifiedPatch(file, original, edited);
            const patch = redact(rawPatch);
            changes.push({ file: redact(file), patch, applicable: patch === rawPatch, redacted: patch !== rawPatch });
            proposedCommentCount += plan.removedCount;
          }
        }
      }
      if (mode === "fix") scanDeslopSource(content, file, language, issues);
    } catch {
      issues.push({ file, line: 1, kind: "INVALID_SOURCE", description: "Source processing failed during parsing, edit validation or file access." });
    }
  }
  const report: DeslopReport = { passed: issues.length === 0, scannedFiles: files.length, cleanedCommentCount, issues };
  return { report, changes, proposedCommentCount };
}

export function runDeslopEngine(rootDir: string = process.cwd(), autoFixComments = false): DeslopReport {
  return processDeslopFiles(rootDir, collectPolyglotSourceFiles(rootDir), autoFixComments ? "fix" : "scan").report;
}

export function parseDeslopMode(args: readonly string[]): { readonly mode: "scan" | "fix" | "preview"; readonly changedOnly: boolean } {
  if (args.some(flag => !["--fix", "--preview", "--changed"].includes(flag)) || new Set(args).size !== args.length) throw new Error("INVALID_DESLOP_ARGUMENTS");
  const preview = args.includes("--preview");
  const fix = args.includes("--fix");
  const changedOnly = args.includes("--changed");
  if ((preview && fix) || (changedOnly && !preview)) throw new Error("INVALID_DESLOP_ARGUMENTS");
  return { mode: preview ? "preview" : fix ? "fix" : "scan", changedOnly };
}

function runDeslopCli(): void {
  const { mode, changedOnly } = parseDeslopMode(process.argv.slice(2));
  if (mode === "preview") {
    const preview = previewDeslop(process.cwd(), { changedOnly });
    process.stdout.write(preview.changes.map(change => change.patch).join(""));
    for (const issue of preview.issues) console.error(createSecretRedactor()("[" + issue.kind + "] " + issue.file + ": " + issue.description));
    if (!preview.passed) process.exitCode = 1;
    return;
  }
  const report = runDeslopEngine(process.cwd(), mode === "fix");
  if (report.cleanedCommentCount > 0) {
    console.log(`🧹 Auto-cleaned ${report.cleanedCommentCount} comment block(s).`);
  }
  if (!report.passed) {
    console.error(`❌ Deslop Engine found ${report.issues.length} slop pattern(s):`);
    for (const issue of report.issues) {
      console.error(createSecretRedactor()(`  [${issue.kind}] ${issue.file}:${issue.line} — ${issue.description}`));
    }
    process.exit(1);
  }
  console.log(`✅ Deslop Engine passed (${report.scannedFiles} files verified clean of slop).`);
}

if (isDirectExecution(import.meta.url)) {
  try { runDeslopCli(); }
  catch (error: unknown) {
    console.error(createSecretRedactor()(error instanceof Error ? error.message : "Deslop failed."));
    process.exitCode = 1;
  }
}
