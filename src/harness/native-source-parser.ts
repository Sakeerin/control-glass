import { spawnSync } from "node:child_process";
import { z } from "zod";

const ImportSchema = z.array(z.object({ specifier: z.string(), line: z.number() }));
const TokenSchema = z.array(z.object({ kind: z.string(), text: z.string() }));
const RangeSchema = z.object({ start: z.number().int().nonnegative(), end: z.number().int().nonnegative(), replacement: z.string().optional() });
const PythonSchema = z.object({ imports: ImportSchema, comments: z.array(RangeSchema), strings: z.array(RangeSchema), canonicalAst: z.string() });
export type NativeImport = z.infer<typeof ImportSchema>[number];
export interface PhpToken { readonly kind: string; readonly text: string; readonly start: number; readonly end: number; }
const parsedResults = new Map<string, string>();

function parseNative(executable: string, args: readonly string[], source: string): string {
  const cacheKey = executable + "\0" + args.join("\0") + "\0" + (process.env["PATH"] ?? "") + "\0" + source;
  const cached = parsedResults.get(cacheKey);
  if (cached !== undefined) return cached;
  const options = { input: source, encoding: "utf8" as const, timeout: 10_000, maxBuffer: 16 * 1024 * 1024, windowsHide: true };
  let result = spawnSync(executable, [...args], options);
  if (executable === "php" && result.status === 42) result = spawnSync(executable, ["-n", "-d", "extension=tokenizer", ...args.slice(1)], options);
  if (result.error || result.status !== 0) throw new Error("NATIVE_SOURCE_PARSER_FAILED: " + executable);
  if (source.length <= 200_000) {
    if (parsedResults.size >= 32) parsedResults.clear();
    parsedResults.set(cacheKey, result.stdout);
  }
  return result.stdout;
}

export function goSyntaxDiagnostic(source: string): { readonly line: number; readonly message: string } | null {
  const result = spawnSync("gofmt", ["-e"], { input: source, encoding: "utf8", timeout: 10_000, maxBuffer: 16 * 1024 * 1024, windowsHide: true });
  if (result.error || result.status === null) {
    return { line: 1, message: "Could not run gofmt. Check that Go is installed and gofmt is on PATH." };
  }
  if (result.status !== 0) {
    const line = Number(/^<standard input>:(\d+):/m.exec(result.stderr)?.[1]);
    return { line: Number.isSafeInteger(line) && line > 0 ? line : 1, message: "Invalid Go syntax. Run gofmt on this file for details." };
  }
  if (!/^(?:\s|\/\/[^\n]*\n|\/\*(?:[^*]|\*(?!\/))*\*\/)*package\s/u.test(result.stdout)) {
    return { line: 1, message: "Go source files require a package clause." };
  }
  return null;
}

export function checkGoSyntax(source: string): void {
  const diagnostic = goSyntaxDiagnostic(source);
  if (diagnostic) throw new Error(diagnostic.message);
}

export function parsePythonSource(source: string): z.infer<typeof PythonSchema> {
  const script = `import ast,io,json,re,sys,token,tokenize
source=sys.stdin.buffer.read().decode("utf-8")
tree=ast.parse(source)
lines=re.findall(r"[^\\r\\n]*(?:\\r\\n|\\r|\\n|$)",source)
offsets=[]
cursor=0
for line in lines:
 offsets.append(cursor)
 cursor+=len(line.encode("utf-16-le"))//2
def position(line,column,byte_offset=False):
 text=lines[line-1] if line<=len(lines) else ""
 prefix=text.encode("utf-8")[:column].decode("utf-8") if byte_offset else text[:column]
 return (offsets[line-1] if line<=len(offsets) else cursor)+len(prefix.encode("utf-16-le"))//2
def span(start,end):
 return {"start":position(*start),"end":position(*end)}
def docstring(node):
 body=getattr(node,"body",[])
 return body[0] if body and isinstance(body[0],ast.Expr) and isinstance(body[0].value,ast.Constant) and isinstance(body[0].value.value,str) else None
imports=[]
comments=[]
strings=[]
for node in ast.walk(tree):
 if isinstance(node,ast.Import):
  imports.extend({"specifier":item.name,"line":node.lineno} for item in node.names)
 elif isinstance(node,ast.ImportFrom):
  imports.append({"specifier":"."*node.level+(node.module or ""),"line":node.lineno})
 if isinstance(node,(ast.Module,ast.ClassDef,ast.FunctionDef,ast.AsyncFunctionDef)):
  doc=docstring(node)
  if doc is not None:
   item={"start":position(doc.lineno,doc.col_offset,True),"end":position(doc.end_lineno,doc.end_col_offset,True)}
   if not isinstance(node,ast.Module): item["replacement"]="pass"
   comments.append(item)
fstrings=[]
for item in tokenize.generate_tokens(io.StringIO(source,newline=None).readline):
 kind=token.tok_name.get(item.type,"")
 if item.type==tokenize.COMMENT:
  directive=(item.start==(1,0) and item.string.startswith("#!")) or (item.start[0]<=2 and re.search(r"coding[:=]\\s*[-\\w.]+",item.string))
  if not directive: comments.append(span(item.start,item.end))
 elif item.type==tokenize.STRING: strings.append(span(item.start,item.end))
 elif kind=="FSTRING_START": fstrings.append(item.start)
 elif kind=="FSTRING_END" and fstrings: strings.append(span(fstrings.pop(),item.end))
class WithoutTrivia(ast.NodeTransformer):
 def visit_scope(self,node):
  if docstring(node) is not None: node.body=node.body[1:]
  return self.generic_visit(node)
 visit_Module=visit_scope
 visit_ClassDef=visit_scope
 visit_FunctionDef=visit_scope
 visit_AsyncFunctionDef=visit_scope
 def visit_Pass(self,node):
  return None
canonical=ast.dump(WithoutTrivia().visit(tree),include_attributes=False)
print(json.dumps({"imports":imports,"comments":sorted(comments,key=lambda item:item["start"]),"strings":strings,"canonicalAst":canonical}))`;
  return PythonSchema.parse(JSON.parse(parseNative("python", ["-I", "-S", "-c", script], source)));
}

export function parsePythonImports(source: string): NativeImport[] {
  return parsePythonSource(source).imports;
}

export function parsePhpTokens(source: string): PhpToken[] {
  const prefix = /<\?(?:php\b|=)/i.test(source) ? "" : "<?php\n";
  const script = 'if(!function_exists("token_get_all")){exit(42);}$source=stream_get_contents(STDIN);$result=[];foreach(token_get_all($source,TOKEN_PARSE) as $token){$result[]=["kind"=>is_array($token)?token_name($token[0]):$token,"text"=>is_array($token)?$token[1]:$token];}echo json_encode($result,JSON_THROW_ON_ERROR);';
  const tokens = TokenSchema.parse(JSON.parse(parseNative("php", ["-n", "-r", script], prefix + source)));
  let cursor = -prefix.length;
  const result: PhpToken[] = [];
  for (const token of tokens) {
    const start = cursor;
    cursor += token.text.length;
    if (cursor > 0) result.push({ ...token, start: Math.max(start, 0), end: cursor });
  }
  return result;
}
