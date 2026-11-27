import { isDirectExecution, readGit, readGitWorkingPaths } from "./runtime.js";
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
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
  const changes: DeslopPreviewChange[] = [];
  const issues: DeslopPreviewReport["issues"][number][] = [...scanDeslopFiles(rootDir, files, false).issues];
  const redact = createSecretRedactor();
  let proposedCommentCount = 0;
  for (const absolute of files) {
    const file = path.relative(rootDir, absolute).split(path.sep).join("/");
    const language = detectLanguageFromFile(absolute);
    if (language === null) continue;
    try {
      const content = fs.readFileSync(absolute, "utf8");
      const plan = planCommentEdit(content, file, language);
      if (plan.cleanedText === content) continue;
      const rawPatch = unifiedPatch(file, content, plan.cleanedText);
      const patch = redact(rawPatch);
      const redacted = patch !== rawPatch;
      changes.push({ file: redact(file), patch, applicable: !redacted, redacted });
      proposedCommentCount += plan.removedCount;
      if (redacted) issues.push({ file, line: 1, kind: "PATCH_REDACTED", description: "The displayed patch contains redactions and cannot be applied." });
    } catch {
      if (!issues.some(issue => issue.file === file && issue.kind === "INVALID_SOURCE")) issues.push({ file, line: 1, kind: "INVALID_SOURCE", description: "Source parsing or autofix validation failed; no patch was generated." });
    }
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

function scanDeslopFiles(rootDir: string, allFiles: readonly string[], autoFixComments: boolean): DeslopReport {
  const issues: SlopIssue[] = [];
  let cleanedCommentCount = 0;

  for (const absPath of allFiles) {
    const relPath = path.relative(rootDir, absPath).split(path.sep).join("/");
    const isHarness = relPath.startsWith("src/harness/");
    const lang = detectLanguageFromFile(absPath);
    let content = fs.readFileSync(absPath, "utf8");

    if (lang === "typescript") {
      if (autoFixComments) {
        let stripped: ReturnType<typeof planCommentEdit>;
        try { stripped = planCommentEdit(content, relPath, lang); }
        catch {
          issues.push({ file: relPath, line: 1, kind: "INVALID_SOURCE", description: "Autofix refused because the resulting source has syntax errors." });
          continue;
        }
        if (stripped.removedCount > 0) {
          fs.writeFileSync(absPath, stripped.cleanedText, "utf8");
          content = stripped.cleanedText;
          cleanedCommentCount += stripped.removedCount;
        }
      }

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
    } else if (lang === "python" || lang === "go" || lang === "php") {
      try {
        if (autoFixComments) {
          const stripped = planCommentEdit(content, relPath, lang);
          if (stripped.removedCount > 0) {
            fs.writeFileSync(absPath, stripped.cleanedText, "utf8");
            content = stripped.cleanedText;
            cleanedCommentCount += stripped.removedCount;
          }
        }
        const nonTsFindings = scanNonTsSlop(content, relPath, lang);
        for (const f of nonTsFindings) {
          issues.push({
            file: f.file,
            line: f.line,
            kind: f.kind,
            description: f.description
          });
        }
      } catch {
        issues.push({ file: relPath, line: 1, kind: "INVALID_SOURCE", description: "Native source parsing or autofix validation failed; no unvalidated edit was written." });
      }
    }
  }

  return {
    passed: issues.length === 0,
    scannedFiles: allFiles.length,
    cleanedCommentCount,
    issues
  };
}

export function runDeslopEngine(rootDir: string = process.cwd(), autoFixComments = false): DeslopReport {
  return scanDeslopFiles(rootDir, collectPolyglotSourceFiles(rootDir), autoFixComments);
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
