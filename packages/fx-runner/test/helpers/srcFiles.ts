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
const REQUIRE_INERT_PROPS = new Set(["main", "resolve", "extensions"]);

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
 * `{ require: r } = module`. `require.main`, `.resolve` and `.extensions` load nothing and pass; `require.cache` does not (its entries hand back loaded modules).
 * The loader internals are flagged by `loaderEscapes`, below.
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
  const sf = ts.createSourceFile("scan.ts", text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  visit(sf);
  for (const label of loaderEscapes(sf)) add(label);
  return found;
}

/** Names that only the module loader's internals, `process` or `node:module` carry, and that load code: flagged when read as a member, a destructured key, an import or export name or a key that folds to one (see `loaderEscapes` for what is exempt). */
const LOADER_NAMES = new Set(["_load", "_cache", "getBuiltinModule", "mainModule", "createRequire"]);
/** Members of `process` that load native code or internal bindings. Flagged when read off the process object or imported from `node:process`. */
const PROCESS_LOADER_MEMBERS = new Set(["dlopen", "binding", "_linkedBinding"]);
/** The only `import.meta` members src may read. Everything else (`resolve`, a computed key, `import.meta` passed as a value) is flagged. */
const IMPORT_META_OK = new Set(["url", "dirname", "filename"]);
/** The only first-hop members of `module`, `Module`, a `node:module` import or `require` that load nothing. Deeper hops allow only `require` (`require.main.require("lit")`) and `paths`. */
const LOADER_FIRST_HOP_OK = new Set(["require", "builtinModules", "isBuiltin", "main", "resolve", "extensions"]);
const LOADER_DEEPER_HOP_OK = new Set(["require", "paths"]);
const peel = (node: ts.Expression): ts.Expression => (ts.isParenthesizedExpression(node) || ts.isNonNullExpression(node) || ts.isAsExpression(node) || ts.isTypeAssertionExpression(node) || ts.isSatisfiesExpression(node) ? peel(node.expression) : node);

/** The string a key expression always evaluates to (literals, templates and `+` of those, through parentheses and casts), or undefined when it cannot be known from the text. */
function foldString(node: ts.Expression): string | undefined {
  const n = peel(node);
  if (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) return n.text;
  if (ts.isTemplateExpression(n)) {
    let out = n.head.text;
    for (const span of n.templateSpans) {
      const part = foldString(span.expression);
      if (part === undefined) return undefined;
      out += part + span.literal.text;
    }
    return out;
  }
  if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    const a = foldString(n.left);
    const b = a === undefined ? undefined : foldString(n.right);
    return a === undefined || b === undefined ? undefined : a + b;
  }
  return undefined;
}

/** Appended to every label for a name the guard takes for a loader internal, so a person who hit it on their own binding knows what to do. */
const RENAME_HINT = "looks like a loader internal; rename it if this is your own binding";

/**
 * Loader internals the specifier scan cannot see, found from the syntax tree and failing closed (no allow-list of files: none in the tree needs one):
 * - a name in LOADER_NAMES read as a member (`Module._load`, `x.mainModule`), a destructured key, an import or export name, a computed key that folds to one
 *   (`NM["create" + "Require"]`, `process["getBuiltin" + "Module"]`) or a string handed to `Reflect.*` / `Object.*`. NOT when it only names something the file
 *   declares (a method, field, variable, parameter or object key called `_cache`) or is read off `this` (`this._cache`), and not as a bare string (`"mainModule"`);
 * - any member of `module`, `Module`, `require` or a `node:module` import outside LOADER_FIRST_HOP_OK / LOADER_DEEPER_HOP_OK (`.constructor`, `require.cache[...]`, `module.children`);
 * - a computed key the text cannot resolve on those objects, on `process` or on `globalThis` (`module[k]`, `process[k]`; `process.env[k]` is not that);
 * - `import.meta.<anything but url, dirname, filename>`, a computed `import.meta[k]`, and `import.meta` used as a value;
 * - `module`, `Module` or a `node:module` import used as a value rather than reached by a member (`const m = module`, `f(Module)`, `export { NM }`, `const { _load } = Module`).
 *   `module` and `Module` count only where the reference does not resolve to a binding of the file's own (`const module = {...}`, a parameter, a catch variable: decided per reference from its enclosing scopes, so a parameter in one function exempts nothing outside it);
 * - `node:module` loaded in any way other than a static import, or a `require()` / `import()` that is bound to a name, read through an allowed member, or destructured with
 *   allowed static keys: `.then(NM => ...)`, `(require("node:module") as any)[k]`, `M = require(...)` and a computed destructuring key are all flagged; and any re-export
 *   of `node:module` other than `export { builtinModules, ... } from` (`export * as X from`, `export * from`, `export { createRequire } from`);
 * - `process` or `globalThis` used as a value rather than reached by a member (`const p = process`, `Reflect.get(process, k)`, `const { [k]: f } = process`, `f(globalThis)`),
 *   and `process` read off `globalThis` / `global`. A `process` that a reference resolves to in its own scope (a parameter, a catch variable) is that scope's own.
 *   `globalThis.globalThis`, `global.global.globalThis` and the like are the global object itself. `node:process` / `process` imports are `process`: the default import, a namespace import
 *   (and its `.default`), `{ default as x }` and a load bound to a name, so the value and computed-key rules apply to them; named imports of static members (`import { env }`) pass.
 */
export function loaderEscapes(sf: ts.SourceFile): string[] {
  const found: string[] = [];
  const add = (label: string): void => {
    if (!found.includes(label)) found.push(label);
  };
  const named = (name: string): string => `${name} (${RENAME_HINT})`;
  const isModuleSpec = (e: ts.Expression | undefined): boolean => !!e && (ts.isStringLiteral(e) || ts.isNoSubstitutionTemplateLiteral(e)) && (e.text === "module" || e.text === "node:module");
  const isProcessSpec = (e: ts.Expression | undefined): boolean => !!e && (ts.isStringLiteral(e) || ts.isNoSubstitutionTemplateLiteral(e)) && (e.text === "process" || e.text === "node:process");
  const isGuardedSpec = (e: ts.Expression | undefined): boolean => isModuleSpec(e) || isProcessSpec(e);
  const isThis = (e: ts.Expression): boolean => peel(e).kind === ts.SyntaxKind.ThisKeyword;
  /** A call that loads the module `spec` names: `import("node:module")`, `require("node:module")`, `X.require("node:module")`. */
  const isLoadCall = (node: ts.Node, spec: (e: ts.Expression | undefined) => boolean): node is ts.CallExpression => {
    if (!ts.isCallExpression(node) || node.arguments.length === 0 || !spec(node.arguments[0])) return false;
    const callee = peel(node.expression);
    if (callee.kind === ts.SyntaxKind.ImportKeyword) return true;
    if (ts.isIdentifier(callee)) return callee.text === "require";
    if (ts.isPropertyAccessExpression(callee)) return callee.name.text === "require";
    return ts.isElementAccessExpression(callee) && isLiteralText(callee.argumentExpression, "require");
  };
  /** The expression that holds `node` once parentheses, casts, `await` and `!` are stripped. */
  const outermost = (node: ts.Node): ts.Node => {
    let top = node;
    while (top.parent && (ts.isParenthesizedExpression(top.parent) || ts.isNonNullExpression(top.parent) || ts.isAsExpression(top.parent) || ts.isTypeAssertionExpression(top.parent) || ts.isSatisfiesExpression(top.parent) || ts.isAwaitExpression(top.parent))) top = top.parent;
    return top;
  };
  const isModuleLoadCall = (node: ts.Node): node is ts.CallExpression => isLoadCall(node, isModuleSpec);
  const isProcessLoadCall = (node: ts.Node): node is ts.CallExpression => isLoadCall(node, isProcessSpec);
  /** Names bound to `node:module` (default, namespace, a non-static named import, a load bound to a name). */
  const aliases = new Set<string>();
  /** Names bound to `node:process` / `process`: the default import, a namespace import (its `.default` is the process), `{ default as x }`, a load bound to a name. */
  const processAliases = new Set<string>();
  const collect = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) && node.importClause) {
      const c = node.importClause;
      if (isModuleSpec(node.moduleSpecifier)) {
        if (c.name) aliases.add(c.name.text);
        if (c.namedBindings && ts.isNamespaceImport(c.namedBindings)) aliases.add(c.namedBindings.name.text);
        if (c.namedBindings && ts.isNamedImports(c.namedBindings)) {
          for (const el of c.namedBindings.elements) if (!LOADER_FIRST_HOP_OK.has((el.propertyName ?? el.name).text)) aliases.add(el.name.text);
        }
      } else if (isProcessSpec(node.moduleSpecifier)) {
        if (c.name) processAliases.add(c.name.text);
        if (c.namedBindings && ts.isNamespaceImport(c.namedBindings)) processAliases.add(c.namedBindings.name.text);
        if (c.namedBindings && ts.isNamedImports(c.namedBindings)) {
          for (const el of c.namedBindings.elements) if ((el.propertyName ?? el.name).text === "default") processAliases.add(el.name.text);
        }
      }
    }
    if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
      if (isModuleSpec(node.moduleReference.expression)) aliases.add(node.name.text);
      else if (isProcessSpec(node.moduleReference.expression)) processAliases.add(node.name.text);
    }
    for (const [isLoad, into] of [[isModuleLoadCall, aliases], [isProcessLoadCall, processAliases]] as const) {
      if (isLoad(node)) {
        const top = outermost(node);
        const p = top.parent;
        if (p && ts.isVariableDeclaration(p) && p.initializer === top && ts.isIdentifier(p.name)) into.add(p.name.text);
      }
    }
    ts.forEachChild(node, collect);
  };
  collect(sf);
  const bindingHas = (b: ts.BindingName, name: string): boolean => (ts.isIdentifier(b) ? b.text === name : b.elements.some((el) => ts.isBindingElement(el) && bindingHas(el.name, name)));
  /** `declare ...` is ambient: it emits nothing, so it binds nothing at runtime. */
  const isDeclare = (n: ts.Node): boolean => ts.canHaveModifiers(n) && (ts.getModifiers(n)?.some((m) => m.kind === ts.SyntaxKind.DeclareKeyword) ?? false);
  /** Names a statement binds in the scope that holds it (imports of `node:module` / `node:process` bind aliases, tracked above, not the file's own names). */
  const statementBinds = (s: ts.Statement, name: string): boolean => {
    // `declare ...` emits nothing: the name still resolves to the real global at runtime.
    if (isDeclare(s)) return false;
    if (ts.isVariableStatement(s)) return s.declarationList.declarations.some((d) => bindingHas(d.name, name));
    if (ts.isFunctionDeclaration(s) || ts.isClassDeclaration(s) || ts.isEnumDeclaration(s)) return s.name?.text === name;
    // `import type x = require(...)` is erased: it binds no value.
    if (ts.isImportEqualsDeclaration(s)) return s.name.text === name && !s.isTypeOnly && !(ts.isExternalModuleReference(s.moduleReference) && isGuardedSpec(s.moduleReference.expression));
    if (ts.isImportDeclaration(s) && s.importClause && !isGuardedSpec(s.moduleSpecifier)) {
      const c = s.importClause;
      if (c.isTypeOnly) return false;
      if (c.name?.text === name) return true;
      if (c.namedBindings && ts.isNamespaceImport(c.namedBindings)) return c.namedBindings.name.text === name;
      if (c.namedBindings && ts.isNamedImports(c.namedBindings)) return c.namedBindings.elements.some((el) => !el.isTypeOnly && el.name.text === name);
    }
    return false;
  };
  const isFunctionLike = (n: ts.Node): n is ts.FunctionLikeDeclaration => ts.isFunctionDeclaration(n) || ts.isFunctionExpression(n) || ts.isArrowFunction(n) || ts.isMethodDeclaration(n) || ts.isConstructorDeclaration(n) || ts.isGetAccessorDeclaration(n) || ts.isSetAccessorDeclaration(n);
  /** `var` names declared anywhere in a function or file, not crossing into a nested function (they hoist to the function). */
  const hoistedVars = new Map<ts.Node, Set<string>>();
  const varNames = (scope: ts.Node): Set<string> => {
    let names = hoistedVars.get(scope);
    if (!names) {
      const found = new Set<string>();
      names = found;
      const grab = (b: ts.BindingName): void => {
        if (ts.isIdentifier(b)) found.add(b.text);
        else for (const el of b.elements) if (ts.isBindingElement(el)) grab(el.name);
      };
      const walk = (n: ts.Node): void => {
        if (n !== scope && (isFunctionLike(n) || ts.isClassLike(n) || ts.isModuleDeclaration(n))) return;
        if (isDeclare(n)) return;
        if (ts.isVariableDeclarationList(n) && !(n.flags & ts.NodeFlags.BlockScoped)) for (const d of n.declarations) grab(d.name);
        ts.forEachChild(n, walk);
      };
      walk(scope);
      hoistedVars.set(scope, found);
    }
    return names;
  };
  /** True when `id` resolves, from where it stands, to a binding this file declares (a parameter, a catch variable, a local, a top-level declaration), not to the global of that name. Decided per reference by walking its enclosing scopes. */
  const bindsLocally = (id: ts.Identifier): boolean => {
    const name = id.text;
    for (let prev: ts.Node = id, a: ts.Node | undefined = id.parent; a; prev = a, a = a.parent) {
      if (ts.isSourceFile(a) || ts.isBlock(a) || ts.isModuleBlock(a)) {
        if (a.statements.some((s) => statementBinds(s, name))) return true;
        if (ts.isSourceFile(a) && varNames(a).has(name)) return true;
        if (ts.isBlock(a) && a.parent && isFunctionLike(a.parent) && varNames(a.parent).has(name)) return true;
      } else if (ts.isCaseBlock(a)) {
        if (a.clauses.some((c) => c.statements.some((s) => statementBinds(s, name)))) return true;
      } else if (ts.isCatchClause(a)) {
        if (a.variableDeclaration && bindingHas(a.variableDeclaration.name, name)) return true;
      } else if (ts.isForStatement(a) || ts.isForInStatement(a) || ts.isForOfStatement(a)) {
        if (a.initializer && ts.isVariableDeclarationList(a.initializer) && a.initializer.declarations.some((d) => bindingHas(d.name, name))) return true;
      } else if (ts.isClassLike(a)) {
        // The class's own name is bound inside its body (members), not in its decorators or heritage clause, which run in the enclosing scope.
        if (a.name?.text === name && a.members.some((m) => m === prev)) return true;
      }
      // A function's parameters are in scope in its body and its parameter list, not in its computed name or decorators.
      if (isFunctionLike(a) && (prev === a.body || a.parameters.some((p) => p === prev))) {
        if (a.parameters.some((p) => bindingHas(p.name, name))) return true;
        if (ts.isFunctionExpression(a) && a.name?.text === name) return true;
      }
    }
    return false;
  };
  /** `module` / `Module` stand for the loader only where this reference does not resolve to a binding of the file's own; an alias of `node:module` always does. */
  const isLoaderName = (id: ts.Identifier | undefined): boolean => id !== undefined && (aliases.has(id.text) || id.text === "require" || ((id.text === "module" || id.text === "Module") && !bindsLocally(id)));
  const isProcessName = (id: ts.Identifier): boolean => id.text === "process" && !bindsLocally(id);
  const isGlobalName = (id: ts.Identifier): boolean => (id.text === "globalThis" || id.text === "global") && !bindsLocally(id);
  const rootIdent = (expr: ts.Expression): ts.Identifier | undefined => {
    const e = peel(expr);
    if (ts.isIdentifier(e)) return e;
    if (ts.isPropertyAccessExpression(e) || ts.isElementAccessExpression(e)) return rootIdent(e.expression);
    return undefined;
  };
  const memberOf = (e: ts.PropertyAccessExpression | ts.ElementAccessExpression): string | undefined => (ts.isPropertyAccessExpression(e) ? e.name.text : foldString(e.argumentExpression));
  /** The global object: `globalThis`, `global`, or a `globalThis` / `global` member read off it (`globalThis.globalThis`, `global.globalThis.global`), through casts and parentheses. */
  const isGlobalExpr = (expr: ts.Expression): boolean => {
    const e = peel(expr);
    if (ts.isIdentifier(e)) return isGlobalName(e);
    if (ts.isPropertyAccessExpression(e) || ts.isElementAccessExpression(e)) {
      const m = memberOf(e);
      return (m === "globalThis" || m === "global") && isGlobalExpr(e.expression);
    }
    return false;
  };
  /** The process object: the global `process`, a `node:process` alias, or `.default` read off a namespace alias. */
  const isProcessExpr = (expr: ts.Expression): boolean => {
    const e = peel(expr);
    if (ts.isIdentifier(e)) return isProcessName(e) || processAliases.has(e.text);
    if (ts.isPropertyAccessExpression(e) || ts.isElementAccessExpression(e)) {
      const base = peel(e.expression);
      return memberOf(e) === "default" && ts.isIdentifier(base) && processAliases.has(base.text);
    }
    return false;
  };
  /** An identifier that reads a binding, as opposed to naming a property, a declaration or a type. */
  const isReference = (id: ts.Identifier): boolean => {
    const p = id.parent;
    if ((ts.isPropertyAccessExpression(p) && p.name === id) || (ts.isQualifiedName(p) && p.right === id)) return false;
    // `export { NM }` and `export { NM as X }` hand the binding to another file; `export { x } from "m"` names no local binding.
    if (ts.isExportSpecifier(p)) return !p.parent.parent.moduleSpecifier && (p.propertyName ? p.propertyName === id : true);
    if (ts.isTypeReferenceNode(p) || ts.isTypeQueryNode(p) || ts.isExpressionWithTypeArguments(p) || ts.isImportSpecifier(p) || ts.isImportClause(p) || ts.isNamespaceImport(p) || ts.isImportEqualsDeclaration(p)) return false;
    if ((ts.isPropertyAssignment(p) || ts.isParameter(p) || ts.isBindingElement(p) || ts.isVariableDeclaration(p) || ts.isMethodDeclaration(p) || ts.isPropertyDeclaration(p) || ts.isPropertySignature(p) || ts.isMethodSignature(p) || ts.isFunctionDeclaration(p) || ts.isClassDeclaration(p) || ts.isFunctionExpression(p) || ts.isClassExpression(p)) && p.name === id) return false;
    return true;
  };
  /** True when `id` is reached by a member access (`id.x`, `id[k]`, through casts and parentheses); an unknown key is judged by the computed-key rule. */
  const reachedByMember = (id: ts.Node): boolean => {
    const top = outermost(id);
    const p = top.parent;
    if (!p) return false;
    if (ts.isPropertyAccessExpression(p)) return p.expression === top;
    return ts.isElementAccessExpression(p) && p.expression === top;
  };
  const reflective = (call: ts.Node): boolean => {
    if (!ts.isCallExpression(call)) return false;
    const callee = peel(call.expression);
    return ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.expression) && (callee.expression.text === "Reflect" || callee.expression.text === "Object");
  };
  const visit = (node: ts.Node): void => {
    // Loader-internal names, where they read a property of something (not where the file declares its own).
    if (ts.isPropertyAccessExpression(node) && LOADER_NAMES.has(node.name.text) && !isThis(node.expression)) add(named(node.name.text));
    if (ts.isElementAccessExpression(node) && !isThis(node.expression)) {
      const key = foldString(node.argumentExpression);
      if (key !== undefined && LOADER_NAMES.has(key)) add(named(key));
    }
    if (ts.isBindingElement(node) && ts.isObjectBindingPattern(node.parent)) {
      const key = node.propertyName ? (ts.isComputedPropertyName(node.propertyName) ? foldString(node.propertyName.expression) : node.propertyName.text) : ts.isIdentifier(node.name) ? node.name.text : undefined;
      if (key !== undefined && LOADER_NAMES.has(key)) add(named(key));
    }
    if (ts.isImportSpecifier(node) && !node.isTypeOnly && !node.parent.parent.isTypeOnly && isProcessSpec(node.parent.parent.parent.moduleSpecifier) && PROCESS_LOADER_MEMBERS.has((node.propertyName ?? node.name).text)) add(`process.${(node.propertyName ?? node.name).text}`);
    // `eval(...)` and `Function(...)` / `new Function(...)` with any argument compile a string into code the scans never read (not when the file binds its own `eval` / `Function`).
    if ((ts.isCallExpression(node) || ts.isNewExpression(node)) && node.arguments && node.arguments.length > 0) {
      let callee = peel(node.expression);
      while (ts.isBinaryExpression(callee) && callee.operatorToken.kind === ts.SyntaxKind.CommaToken) callee = peel(callee.right);
      let fn: string | undefined;
      if (ts.isIdentifier(callee) && !bindsLocally(callee)) fn = callee.text;
      else if ((ts.isPropertyAccessExpression(callee) || ts.isElementAccessExpression(callee)) && isGlobalExpr(callee.expression)) fn = memberOf(callee);
      if (fn === "eval" || fn === "Function") add(`${ts.isNewExpression(node) ? "new " : ""}${fn}(...)`);
    }
    // `Reflect.get(m.constructor, k)` and the like: reaches the loader's own constructor through an alias of `require.main` or `module` that the member rules above cannot follow.
    if (reflective(node) && ts.isCallExpression(node) && node.arguments.length > 0) {
      const first = peel(node.arguments[0]!);
      const ctor = (ts.isPropertyAccessExpression(first) && first.name.text === "constructor" && !isThis(first.expression)) || (ts.isElementAccessExpression(first) && foldString(first.argumentExpression) === "constructor" && !isThis(first.expression));
      const nameOnLoader = node.arguments.slice(1).some((a) => foldString(a) === "constructor") && isLoaderName(rootIdent(first));
      if (ctor || nameOnLoader) add(`${node.getText().slice(0, 40)} reaches a constructor`);
    }
    if ((ts.isImportSpecifier(node) || ts.isExportSpecifier(node)) && !node.parent.parent.isTypeOnly) {
      for (const n of [node.propertyName, node.name]) if (n && LOADER_NAMES.has(n.text)) add(named(n.text));
    }
    if ((ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) || ts.isBinaryExpression(node) || ts.isTemplateExpression(node)) && node.parent && reflective(node.parent)) {
      const key = foldString(node);
      if (key !== undefined && LOADER_NAMES.has(key)) add(named(key));
    }
    if (ts.isMetaProperty(node) && node.keywordToken === ts.SyntaxKind.ImportKeyword) {
      const p = node.parent;
      if (ts.isPropertyAccessExpression(p) && p.expression === node) {
        if (!IMPORT_META_OK.has(p.name.text)) add(`import.meta.${p.name.text}`);
      } else if (ts.isElementAccessExpression(p) && p.expression === node) {
        const key = foldString(p.argumentExpression);
        if (key === undefined || !IMPORT_META_OK.has(key)) add(`import.meta[${p.argumentExpression.getText().slice(0, 30)}]`);
      } else add("import.meta used as a value");
    }
    if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
      const obj = peel(node.expression);
      const member = memberOf(node);
      const onGlobal = isGlobalExpr(obj);
      if (member === undefined && (isLoaderName(rootIdent(obj)) || isProcessExpr(obj) || onGlobal)) add(`computed key ${node.getText().slice(0, 40)}`);
      else if (member !== undefined && isLoaderName(rootIdent(obj))) {
        const first = ts.isIdentifier(obj);
        if (!(first ? LOADER_FIRST_HOP_OK : LOADER_DEEPER_HOP_OK).has(member)) add(`${first ? obj.text : "<chain>"}.${member}`);
      }
      if (member !== undefined && PROCESS_LOADER_MEMBERS.has(member) && isProcessExpr(obj)) add(`process.${member}`);
      // `globalThis.process`: the same object the bare name reaches, by a route the value rule below would not see.
      if (onGlobal && member === "process") add(`${obj.getText().slice(0, 30)}.process`);
      // The process object, or the global object reached by a chain (`globalThis.globalThis`, `P.default`), held as a value rather than reached by a member.
      if ((isProcessExpr(node) || isGlobalExpr(node)) && !ts.isIdentifier(peel(node)) && !reachedByMember(node) && !ts.isTypeOfExpression(outermost(node).parent)) add(`${node.getText().slice(0, 30)} used as a value`);
    }
    if (ts.isIdentifier(node) && isReference(node)) {
      const asLoader = isLoaderName(node) && node.text !== "require";
      if (asLoader && !reachedByMember(node)) add(`${node.text} used as a value`);
      // `process` and `globalThis` may be reached by a member with a known key (`process.env`, `process["argv"]`); an unknown key is judged above.
      if ((isProcessName(node) || isGlobalName(node) || processAliases.has(node.text)) && !reachedByMember(node) && !ts.isTypeOfExpression(outermost(node).parent)) add(`${node.text} used as a value`);
    }
    // Every way to load `node:module` or `node:process` that the name tracking above does not follow. A `node:process` load may be read through any member but `default` and the promise methods.
    for (const [isLoad, okKey] of [[isModuleLoadCall, (k: string) => LOADER_FIRST_HOP_OK.has(k)], [isProcessLoadCall, (k: string) => k !== "default" && k !== "then" && k !== "catch" && k !== "finally"]] as const) {
      if (!isLoad(node)) continue;
      const top = outermost(node);
      const p = top.parent;
      const bound = p && ts.isVariableDeclaration(p) && p.initializer === top;
      let ok = false;
      if (bound && ts.isIdentifier(p.name)) ok = true;
      else if (bound && ts.isObjectBindingPattern(p.name)) ok = p.name.elements.every((el) => !el.dotDotDotToken && !(el.propertyName && ts.isComputedPropertyName(el.propertyName)) && okKey((el.propertyName ?? el.name).getText()));
      else if (p && ts.isPropertyAccessExpression(p) && p.expression === top) ok = okKey(p.name.text);
      if (!ok) add(`${node.getText().slice(0, 40)} not bound to a name`);
    }
    if (ts.isExportDeclaration(node) && isModuleSpec(node.moduleSpecifier) && !node.isTypeOnly) {
      const clause = node.exportClause;
      const names = clause && ts.isNamedExports(clause) ? clause.elements.every((el) => !el.isTypeOnly && LOADER_FIRST_HOP_OK.has((el.propertyName ?? el.name).text)) : false;
      if (!names) add(`re-export of ${(node.moduleSpecifier as ts.StringLiteral).text}`);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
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
