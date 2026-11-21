import type ts from "typescript";
import { isolatedTypeScriptProgram, loadTypeScript, typeScriptCompilerDirectives } from "./source-analysis.js";

export interface ModuleReference { readonly specifier: string | null; readonly position: number; }
type NativeBinding = { readonly kind: "commonjs-module" | "node-module" | "factory" } | { readonly kind: "loader"; readonly boundArguments: readonly ts.Expression[] };

export function collectModuleReferences(sourceFile: ts.SourceFile): ModuleReference[] {
  const ts = loadTypeScript();
  const references: ModuleReference[] = sourceFile.referencedFiles.map(reference => ({
    specifier: /^(?:\.|[\\/]|[A-Za-z]:)/.test(reference.fileName) ? reference.fileName.replaceAll("\\", "/") : "./" + reference.fileName.replaceAll("\\", "/"),
    position: reference.pos
  }));
  for (const reference of sourceFile.typeReferenceDirectives) references.push({ specifier: reference.fileName, position: reference.pos });
  for (const dependency of sourceFile.amdDependencies) references.push({ specifier: dependency.path, position: 0 });
  const directivePositions = typeScriptCompilerDirectives(sourceFile);
  for (const range of ts.getLeadingCommentRanges(sourceFile.text, 0) ?? []) {
    if (!directivePositions.has(range.pos) || range.kind !== ts.SyntaxKind.MultiLineCommentTrivia) continue;
    for (const match of sourceFile.text.slice(range.pos, range.end).matchAll(/@jsximportsource\s+([^\s*]+)/gi)) {
      if (match[1]) references.push({ specifier: match[1], position: range.pos + match.index });
    }
  }
  let checker: ts.TypeChecker | undefined;
  function symbolAt(node: ts.Identifier): ts.Symbol | undefined {
    checker ??= isolatedTypeScriptProgram(sourceFile).getTypeChecker();
    return checker.getSymbolAtLocation(node);
  }
  function unwrap(node: ts.Expression): ts.Expression {
    while (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isTypeAssertionExpression(node) || ts.isNonNullExpression(node) || ts.isSatisfiesExpression(node)) node = node.expression;
    return node;
  }
  function constant(node: ts.Identifier): ts.Expression | undefined {
    const declaration = symbolAt(node)?.valueDeclaration;
    return declaration && ts.isVariableDeclaration(declaration) && ts.isVariableDeclarationList(declaration.parent) && (declaration.parent.flags & ts.NodeFlags.Const) !== 0 ? declaration.initializer : undefined;
  }
  function stringValue(expression: ts.Expression, seen = new Set<ts.Node>()): string | null {
    const node = unwrap(expression);
    if (seen.has(node) || seen.size >= 32) return null;
    const visited = new Set(seen).add(node);
    if (ts.isStringLiteralLike(node)) return node.text;
    if (ts.isIdentifier(node)) {
      const value = constant(node);
      return value ? stringValue(value, visited) : null;
    }
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
      const left = stringValue(node.left, visited);
      const right = stringValue(node.right, visited);
      return left === null || right === null ? null : left + right;
    }
    if (ts.isTemplateExpression(node)) {
      let result = node.head.text;
      for (const span of node.templateSpans) {
        const value = stringValue(span.expression, visited);
        if (value === null) return null;
        result += value + span.literal.text;
      }
      return result;
    }
    return null;
  }
  function member(node: ts.Expression): { readonly target: ts.Expression; readonly name: string | null } | null {
    if (ts.isPropertyAccessExpression(node)) return { target: node.expression, name: node.name.text };
    if (ts.isElementAccessExpression(node)) return { target: node.expression, name: node.argumentExpression ? stringValue(node.argumentExpression) : null };
    return null;
  }
  function importedBinding(node: ts.Identifier): NativeBinding | null {
    const declaration = symbolAt(node)?.declarations?.[0];
    if (!declaration) return null;
    let owner: ts.Node = declaration;
    while (!ts.isImportDeclaration(owner) && owner.parent) owner = owner.parent;
    if (!ts.isImportDeclaration(owner) || !ts.isStringLiteral(owner.moduleSpecifier) || !["module", "node:module"].includes(owner.moduleSpecifier.text)) return null;
    if (ts.isImportSpecifier(declaration)) return (declaration.propertyName ?? declaration.name).text === "createRequire" ? { kind: "factory" } : null;
    return ts.isNamespaceImport(declaration) || ts.isImportClause(declaration) ? { kind: "node-module" } : null;
  }
  function nativeBinding(expression: ts.Expression, seen = new Set<ts.Node>()): NativeBinding | null {
    const node = unwrap(expression);
    if (seen.has(node) || seen.size >= 32) return null;
    const visited = new Set(seen).add(node);
    if (ts.isIdentifier(node)) {
      if (symbolAt(node) === undefined) {
        if (node.text === "require") return { kind: "loader", boundArguments: [] };
        if (node.text === "module") return { kind: "commonjs-module" };
      }
      const value = constant(node);
      return value === undefined ? importedBinding(node) : nativeBinding(value, visited);
    }
    if (ts.isAwaitExpression(node)) return nativeBinding(node.expression, visited);
    const access = member(node);
    if (access !== null) {
      const target = nativeBinding(access.target, visited);
      if (access.name === "require" && target?.kind === "commonjs-module") return { kind: "loader", boundArguments: [] };
      if (access.name === "createRequire" && target?.kind === "node-module") return { kind: "factory" };
    }
    if (ts.isCallExpression(node)) {
      const access = member(unwrap(node.expression));
      if (access?.name === "bind") {
        const target = nativeBinding(access.target, visited);
        if (target?.kind === "loader") return { kind: "loader", boundArguments: [...target.boundArguments, ...node.arguments.slice(1)] };
        if (target?.kind === "factory") return target;
      }
      const callable = nativeBinding(node.expression, visited);
      if (callable?.kind === "factory") return { kind: "loader", boundArguments: [] };
      const specifier = callable?.kind === "loader" ? [...callable.boundArguments, ...node.arguments][0] : node.expression.kind === ts.SyntaxKind.ImportKeyword ? node.arguments[0] : undefined;
      if (specifier && ["node:module", "module"].includes(stringValue(specifier) ?? "")) return { kind: "node-module" };
    }
    return null;
  }
  function loaderArguments(node: ts.CallExpression): readonly ts.Expression[] | null | undefined {
    if (node.expression.kind === ts.SyntaxKind.ImportKeyword) return node.arguments;
    const callable = nativeBinding(node.expression);
    if (callable?.kind === "loader") return [...callable.boundArguments, ...node.arguments];
    const access = member(unwrap(node.expression));
    if (access?.name === "call" || access?.name === "apply") {
      const target = nativeBinding(access.target);
      if (target?.kind !== "loader") return undefined;
      if (access.name === "call") return [...target.boundArguments, ...node.arguments.slice(1)];
      const args = node.arguments[1];
      return args && ts.isArrayLiteralExpression(args) ? [...target.boundArguments, ...args.elements] : null;
    }
    return undefined;
  }
  function visit(node: ts.Node): void {
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier && ts.isStringLiteralLike(node.moduleSpecifier)) references.push({ specifier: node.moduleSpecifier.text, position: node.getStart(sourceFile) });
    if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference) && node.moduleReference.expression) references.push({ specifier: stringValue(node.moduleReference.expression), position: node.getStart(sourceFile) });
    if (ts.isCallExpression(node)) {
      const args = loaderArguments(node);
      if (args !== undefined) references.push({ specifier: args?.[0] ? stringValue(args[0]) : null, position: node.getStart(sourceFile) });
    }
    ts.forEachChild(node, visit);
  }
  visit(sourceFile);
  return references;
}

export function containsUncheckedType(type: ts.TypeNode): boolean {
  const ts = loadTypeScript();
  function visit(node: ts.Node): boolean {
    return node.kind === ts.SyntaxKind.UnknownKeyword || node.kind === ts.SyntaxKind.AnyKeyword || ts.forEachChild(node, child => visit(child) ? true : undefined) === true;
  }
  return visit(type);
}
