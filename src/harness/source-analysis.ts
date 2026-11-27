import type ts from "typescript";
import { createRequire } from "node:module";
import { parsePhpTokens, parsePythonSource } from "./native-source-parser.js";

const requireCompiler = createRequire(import.meta.url);

export function loadTypeScript(): typeof import("typescript") {
  const compiler: typeof import("typescript") = requireCompiler("typescript");
  return compiler;
}

export interface SourceRange {
  readonly start: number;
  readonly end: number;
  readonly replacement?: string;
}

export function typeScriptComments(sourceFile: ts.SourceFile): readonly SourceRange[] {
  const ts = loadTypeScript();
  const ranges = new Map<number, SourceRange>();
  function visit(node: ts.Node): void {
    const start = node.getStart(sourceFile, false);
    for (const range of [
      ...(ts.getLeadingCommentRanges(sourceFile.text, node.pos) ?? []),
      ...(ts.getTrailingCommentRanges(sourceFile.text, node.pos) ?? [])
    ]) {
      if (range.end <= start) ranges.set(range.pos, { start: range.pos, end: range.end });
    }
    for (const child of node.getChildren(sourceFile)) visit(child);
  }
  visit(sourceFile);
  return [...ranges.values()].sort((a, b) => a.start - b.start);
}

export function isolatedTypeScriptProgram(sourceFile: ts.SourceFile): ts.Program {
  const ts = loadTypeScript();
  const host: ts.CompilerHost = {
    getSourceFile: file => file === sourceFile.fileName ? sourceFile : undefined,
    getDefaultLibFileName: () => "",
    writeFile: () => undefined,
    getCurrentDirectory: () => "",
    getDirectories: () => [],
    fileExists: file => file === sourceFile.fileName,
    readFile: file => file === sourceFile.fileName ? sourceFile.text : undefined,
    getCanonicalFileName: file => file,
    useCaseSensitiveFileNames: () => true,
    getNewLine: () => "\n"
  };
  return ts.createProgram([sourceFile.fileName], { noLib: true, noResolve: true, noEmit: true, types: [] }, host);
}

export function typeScriptSyntaxErrors(sourceFile: ts.SourceFile): readonly ts.DiagnosticWithLocation[] {
  const ts = loadTypeScript();
  return isolatedTypeScriptProgram(sourceFile).getSyntacticDiagnostics(sourceFile).filter(item => item.category === ts.DiagnosticCategory.Error);
}

export function typeScriptCompilerDirectives(sourceFile: ts.SourceFile): ReadonlySet<number> {
  const ts = loadTypeScript();
  const directives = new Set<number>();
  for (const range of ts.getLeadingCommentRanges(sourceFile.text, 0) ?? []) {
    const comment = sourceFile.text.slice(range.pos, range.end);
    if (/^\/\/\/\s*<(?:reference|amd-dependency|amd-module)\s/i.test(comment) ||
        /^\/\/\/?\s*@ts-check(?:\s|$)/i.test(comment) ||
        (comment.startsWith("/*") && /@(?:jsx|jsxfrag|jsximportsource|jsxruntime)\s+\S/i.test(comment))) {
      directives.add(range.pos);
    }
  }
  return directives;
}

export function replaceSourceRanges(text: string, ranges: readonly SourceRange[], nonLineBreaks = /[^\r\n]/g): string {
  let result = "";
  let cursor = 0;
  for (const range of ranges) {
    if (range.start < cursor) continue;
    result += text.slice(cursor, range.start);
    const whitespace = text.slice(range.start, range.end).replace(nonLineBreaks, " ");
    result += range.replacement === undefined ? whitespace : range.replacement + whitespace.slice(range.replacement.length);
    cursor = range.end;
  }
  return result + text.slice(cursor);
}

function cgoPreambleStarts(text: string, maskedImports: string, comments: readonly SourceRange[]): Set<number> {
  const anchors = new Set<number>();
  for (const match of maskedImports.matchAll(/\bimport\s*(?:@|\(([^)]*)\))/g)) {
    const group = match[1];
    if (group === undefined || /^\s*@\s*;?\s*$/.test(group)) anchors.add(match.index);
    for (const token of match[0].matchAll(/@/g)) anchors.add(match.index + token.index);
  }
  const protectedStarts = new Set<number>();
  const gap = /^[ \t\r]*(?:\n[ \t\r]*)?/;
  for (let i = comments.length - 1; i >= 0; i--) {
    const comment = comments[i];
    if (!comment) continue;
    const next = comment.end + (gap.exec(text.slice(comment.end))?.[0].length ?? 0);
    if (anchors.has(next) || protectedStarts.has(next)) protectedStarts.add(comment.start);
  }
  return protectedStarts;
}

export function tokenizeNonTypeScript(text: string, language: "python" | "go" | "php"): {
  readonly comments: readonly SourceRange[];
  readonly code: string;
} {
  if (language === "python") {
    const parsed = parsePythonSource(text);
    const comments: SourceRange[] = parsed.comments.map(range => ({ start: range.start, end: range.end, ...(range.replacement === undefined ? {} : { replacement: range.replacement }) }));
    const hidden = [...parsed.strings.map(range => ({ start: range.start, end: range.end })), ...comments].sort((left, right) => left.start - right.start);
    return { comments, code: replaceSourceRanges(text, hidden) };
  }
  if (language === "php") {
    const comments: SourceRange[] = [];
    const hidden: SourceRange[] = [];
    let stringStart: number | null = null;
    for (const token of parsePhpTokens(text)) {
      if (token.kind === "T_COMMENT" || token.kind === "T_DOC_COMMENT") comments.push(token);
      if (token.kind === "T_START_HEREDOC" || ((token.kind === '"' || token.kind === "`") && stringStart === null)) stringStart = token.start;
      else if (token.kind === "T_END_HEREDOC" || ((token.kind === '"' || token.kind === "`") && stringStart !== null)) {
        if (stringStart !== null) hidden.push({ start: stringStart, end: token.end });
        stringStart = null;
      }
      if (token.kind === "T_CONSTANT_ENCAPSED_STRING" || token.kind === "T_INLINE_HTML") hidden.push(token);
    }
    return { comments, code: replaceSourceRanges(text, [...hidden, ...comments].sort((left, right) => left.start - right.start)) };
  }
  const comments: SourceRange[] = [];
  const strings: SourceRange[] = [];
  const directives = new Set<number>();
  let index = 0;
  while (index < text.length) {
    const current = text[index];
    if (current === '"' || current === "'" || current === "`") {
      const start = index;
      const quote = current;
      index += quote.length;
      while (index < text.length) {
        if (text[index] === "\\" && current !== "`") { index += 2; continue; }
        if (text.startsWith(quote, index)) { index += quote.length; break; }
        index++;
      }
      const range = { start, end: index };
      strings.push(range);
      continue;
    }
    const lineComment = text.startsWith("//", index);
    if (lineComment) {
      let end = text.indexOf("\n", index);
      if (end === -1) end = text.length;
      const comment = text.slice(index, end).trim();
      if (/^\/\/(?:go:[a-z][a-z0-9]*(?:\s|$)|line\s|export\s| \+build\b)/.test(comment)) directives.add(index);
      comments.push({ start: index, end });
      index = end;
      continue;
    }
    if (text.startsWith("/*", index)) {
      const close = text.indexOf("*/", index + 2);
      const end = close === -1 ? text.length : close + 2;
      comments.push({ start: index, end });
      index = end;
      continue;
    }
    index++;
  }
  const hidden = [...strings, ...comments].sort((a, b) => a.start - b.start);
  const code = replaceSourceRanges(text, hidden);
  if (text.includes('"C"') && comments.length > 0) {
    const imports = strings.map(range => ({ ...range, replacement: text.slice(range.start, range.end) === '"C"' ? "@" : "?" }));
    const maskedImports = replaceSourceRanges(text, [...imports, ...comments].sort((a, b) => a.start - b.start));
    for (const start of cgoPreambleStarts(text, maskedImports, comments)) directives.add(start);
  }
  return { comments: comments.filter(range => !directives.has(range.start)), code };
}
