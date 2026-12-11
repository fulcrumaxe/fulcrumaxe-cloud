import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

export const PACKAGE_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

/** Every file under `dir`, recursively. */
export function filesUnder(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name);
    return statSync(full).isDirectory() ? filesUnder(full) : [full];
  });
}

/** Every `.ts` file under `src/`: [path relative to the package, text]. */
export function srcFiles(): Array<[string, string]> {
  return filesUnder(path.join(PACKAGE_DIR, "src"))
    .filter((file) => file.endsWith(".ts"))
    .sort()
    .map((file): [string, string] => [path.relative(PACKAGE_DIR, file), readFileSync(file, "utf8")]);
}

const unwrap = (node: ts.Expression): ts.Expression => (ts.isParenthesizedExpression(node) || ts.isNonNullExpression(node) ? unwrap(node.expression) : node);
const isLiteralText = (node: ts.Node | undefined, text: string): boolean => !!node && (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) && node.text === text;
const isPlainLiteral = (node: ts.Node | undefined): boolean => !!node && (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node));
/** Main's original specifier pattern (`IMPORT_SPECIFIER` on main), unchanged. It runs over the whole text with comments blanked, so code loaded from inside a string (`eval("require('x')")`, `node -e`, a template with substitutions) is seen exactly as on main. */
const MAIN_SPECIFIER = /(?:\bfrom\s+|\bimport\s*\(\s*|\brequire\s*\(\s*|^\s*import\s+)["'`]([^"'`]+)["'`]/gm;
/** Properties of the `require` function that read state and load nothing. */
const REQUIRE_INERT_PROPS = new Set(["main", "resolve", "cache", "extensions"]);

/**
 * `text` with every comment replaced by spaces (newlines kept, so offsets and line numbers hold). Comments are found from the syntax tree
 * (the trivia before every token), not by pattern, so a `//` or `/*` inside a string, a template or a regex literal is never blanked.
 */
export function blankComments(text: string): string {
  const sf = ts.createSourceFile("scan.ts", text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const ranges = new Map<number, number>();
  const note = (list: ts.CommentRange[] | undefined): void => {
    for (const r of list ?? []) ranges.set(r.pos, r.end);
  };
  const walk = (node: ts.Node): void => {
    // A JSDoc node lives inside a comment: reading comment ranges from inside one would treat a `//` in its text as a line comment running past the closing star-slash.
    // The JSDoc comment itself is already found as leading trivia of the token after it.
    if (node.kind >= ts.SyntaxKind.FirstJSDocNode && node.kind <= ts.SyntaxKind.LastJSDocNode) return;
    note(ts.getLeadingCommentRanges(text, node.getFullStart()));
    note(ts.getTrailingCommentRanges(text, node.getFullStart()));
    for (const child of node.getChildren(sf)) walk(child);
  };
  walk(sf);
  // TypeScript offsets are UTF-16 code units, so slice the string (never spread it into code points: an astral character before a comment would shift every later offset).
  let out = "";
  let at = 0;
  for (const [pos, end] of [...ranges].sort((x, y) => x[0] - y[0])) {
    if (pos < at) continue;
    out += text.slice(at, pos) + text.slice(pos, end).replace(/[^\r\n]/g, " ");
    at = end;
  }
  return out + text.slice(at);
}

/**
 * The module specifier of every static import, `export ... from`, `import x = require()`, type-only import, `import("x")` type,
 * dynamic `import()` and `require()` with a plain string literal, and `X.require("m")` (`module.require`, `require.main?.require`,
 * any property or element access named require) with a plain string literal, read from the syntax tree; UNION main's original
 * pattern run over the whole text with only the comments blanked. So everything main found is found here (`eval("require('x')")`,
 * `new Function`, `new Worker(.., {eval:true})`, `node -e` payloads, a specifier spanning a template substitution) except words inside comments
 * (a JSDoc saying: from `start`), which is the point. Each specifier is listed once, in order of first appearance.
 */
export function importSpecifiers(text: string): string[] {
  const found: string[] = [];
  const callsRequire = (callee: ts.Expression): boolean => {
    const c = unwrap(callee);
    if (ts.isIdentifier(c)) return c.text === "require";
    if (ts.isPropertyAccessExpression(c)) return c.name.text === "require";
    return ts.isElementAccessExpression(c) && isLiteralText(c.argumentExpression, "require");
  };
  const literal = (node: ts.Node | undefined): void => {
    if (node && (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node))) found.push(node.text);
  };
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) literal(node.moduleSpecifier);
    else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) literal(node.moduleReference.expression);
    else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) literal(node.argument.literal);
    else if (ts.isCallExpression(node) && node.arguments.length > 0 && (node.expression.kind === ts.SyntaxKind.ImportKeyword || callsRequire(node.expression))) literal(node.arguments[0]);
    ts.forEachChild(node, visit);
  };
  visit(ts.createSourceFile("scan.ts", text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS));
  for (const m of blankComments(text).matchAll(MAIN_SPECIFIER)) found.push(m[1]!);
  return [...new Set(found)];
}

/**
 * Ways to load code that the specifier scan cannot see, so the guards fail closed on them. There is no allow-list: no file in the tree needs one.
 * Flagged: `createRequire`; an `import()` or `require()` whose argument is not a plain string literal (a template with a substitution, a variable,
 * a concatenation), including `X.require(...)` and `require?.(...)`; `process.getBuiltinModule` in any form; and `require` (or `X.require`,
 * `module["require"]`) used as a value rather than called with a literal: `const r = require`, `require.call(...)`, `require.apply(...)`,
 * `{ require: r } = module`. `require.main`, `.resolve`, `.cache` and `.extensions` load nothing and pass.
 */
export function opaqueLoads(text: string): string[] {
  const found: string[] = [];
  if (/\bcreateRequire\b/.test(text)) found.push("createRequire");
  for (const match of text.matchAll(/\b(import|require)\s*\(\s*([^)]*)\)/g)) {
    if (!/^(["'])[^"'`$]*\1\s*$/.test(match[2]!.trim()) && !/^`[^`$]*`\s*$/.test(match[2]!.trim())) found.push(`${match[1]}(${match[2]!.trim().slice(0, 30)})`);
  }
  const add = (label: string): void => {
    if (!found.includes(label)) found.push(label);
  };
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && node.arguments.length > 0 && !isPlainLiteral(node.arguments[0])) {
      const callee = unwrap(node.expression);
      if (callee.kind !== ts.SyntaxKind.ImportKeyword && !(ts.isIdentifier(callee) && callee.text === "require" && !node.questionDotToken)) {
        const named = ts.isIdentifier(callee) ? callee.text : ts.isPropertyAccessExpression(callee) ? callee.name.text : ts.isElementAccessExpression(callee) && isLiteralText(callee.argumentExpression, "require") ? "require" : "";
        if (named === "require") add(`require(${node.arguments[0]!.getText().slice(0, 30)})`);
      }
    }
    if (ts.isIdentifier(node) && node.text === "getBuiltinModule") add("getBuiltinModule");
    if ((ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) && node.text === "getBuiltinModule") add("getBuiltinModule");
    const isRequireName = (ts.isIdentifier(node) && node.text === "require") || (isLiteralText(node, "require") && ts.isElementAccessExpression(node.parent) && node.parent.argumentExpression === node);
    if (isRequireName && !isDeclaredName(node) && !isCalledOrInert(node)) add("require used as a value");
    ts.forEachChild(node, visit);
  };
  visit(ts.createSourceFile("scan.ts", text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS));
  return found;
}

/** `require` as an object key, a parameter name or a method/property signature name: it names something and refers to no function value. */
function isDeclaredName(name: ts.Node): boolean {
  const p = name.parent;
  return (ts.isPropertyAssignment(p) || ts.isParameter(p) || ts.isMethodSignature(p) || ts.isMethodDeclaration(p) || ts.isPropertySignature(p)) && p.name === name;
}

/** `require` or `X.require` as the callee of a call (the call itself is judged by the argument), or `require.main` and the other inert members, or an import-equals reference. */
function isCalledOrInert(name: ts.Node): boolean {
  let node: ts.Node = name;
  const p = node.parent;
  if (ts.isPropertyAccessExpression(p) && p.name === node) node = p;
  else if (ts.isElementAccessExpression(p) && p.argumentExpression === node) node = p;
  else if (ts.isPropertyAccessExpression(p) && p.expression === node && REQUIRE_INERT_PROPS.has(p.name.text)) return true;
  else if (ts.isElementAccessExpression(p) && p.expression === node && ts.isStringLiteral(p.argumentExpression) && REQUIRE_INERT_PROPS.has(p.argumentExpression.text)) return true;
  while (ts.isParenthesizedExpression(node.parent) || ts.isNonNullExpression(node.parent)) node = node.parent;
  const parent = node.parent;
  return ts.isCallExpression(parent) && parent.expression === node;
}
