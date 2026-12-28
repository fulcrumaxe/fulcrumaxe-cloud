import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import ts from "typescript";

/** Reads the product source as syntax trees for `promptExits.test.ts`: where text is handed on to a model, where a stored prompt is read, where a model address is written. */

/** Calls that start an agent run, take a model turn, or put a prompt together. */
const EXITS = new Set([
  "startAgentRun", "startRun", "advanceStartRun", "advanceStartFix", "startFix", "startDetached", "startAgent", "runSandboxedPass", "writeSpec", "runSeat",
  "artifactTurn", "streamTurn", "visionTurn", "wallpaperTurn", "wallpaperPromptTurn", "assemblePrompt", "renderPrompt",
]);
/** Exits whose name alone is too common: matched with the object they are called on. */
const QUALIFIED: ReadonlyArray<readonly [RegExp, string]> = [[/[sS]tarter[!?)]*\.start$/, "starter.start"], [/\b(deps|classifier)\.complete$/, "complete"], [/\bports\.vision$/, "vision"], [/\b(port|sandbox|sandboxPort|runtime|target)[!?]*\.resume$/, "resume"]];
/** A function that says it deals in prompts: a builder, or a slot a builder is handed over in. */
const PROMPT_NAME = /^prompt(For)?$|Prompt(For)?$/;
const BUILDER_REF = /^(build|assemble)\w*Prompt$/;
const MODEL_ADDRESS = /\/v1\/(messages|chat\/completions|responses)\b/;
const MODEL_SDK = /^(@anthropic-ai\/|openai$|@ai-sdk\/|ai$)/;

function sourceFiles(dir: string, out: string[]): void {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.isDirectory()) {
      if (!["node_modules", "dist", "test", "__tests__"].includes(e.name) && !e.name.startsWith(".")) sourceFiles(join(dir, e.name), out);
    } else if (/\.(ts|tsx|mts)$/.test(e.name) && !/\.(test|spec)\.|\.d\.ts$/.test(e.name)) out.push(join(dir, e.name));
  }
}

/** Every product source file: each package's `src`, and the web app's routes, library and workflows. */
export function productSources(root: string): string[] {
  const out: string[] = [];
  for (const pkg of readdirSync(join(root, "packages"), { withFileTypes: true })) {
    if (pkg.isDirectory() && readdirSync(join(root, "packages", pkg.name)).includes("src")) sourceFiles(join(root, "packages", pkg.name, "src"), out);
  }
  for (const dir of ["app", "lib", "workflows"]) sourceFiles(join(root, "apps/web", dir), out);
  return out.map((f) => relative(root, f)).sort();
}

/** The names a callee can stand for: `a.b`, `(x.y ?? z)`, `c ? d : e`, `f!`. */
function calleeNames(node: ts.Expression): string[] {
  if (ts.isIdentifier(node)) return [node.text];
  if (ts.isPropertyAccessExpression(node)) return [node.name.text];
  if (ts.isParenthesizedExpression(node) || ts.isNonNullExpression(node)) return calleeNames(node.expression);
  if (ts.isBinaryExpression(node)) return [...calleeNames(node.left), ...calleeNames(node.right)];
  if (ts.isConditionalExpression(node)) return [...calleeNames(node.whenTrue), ...calleeNames(node.whenFalse)];
  return [];
}

const carriesPrompt = (a: ts.Expression): boolean =>
  ts.isObjectLiteralExpression(a) && a.properties.some((p) => p.name !== undefined && ts.isIdentifier(p.name) && (p.name.text === "prompt" || p.name.text === "taskPrompt"));

export interface FileFacts {
  /** Calls that hand a prompt on, counted by name. `wires:<builder>` is a builder handed over as a value. */
  calls: Record<string, number>;
  readsStoredPrompt: boolean;
  reachesModel: boolean;
  /** Functions this file declares or imports by name, and what it calls. */
  known: Set<string>;
  called: Set<string>;
}

export function factsOf(file: string, text: string): FileFacts {
  const facts: FileFacts = { calls: {}, readsStoredPrompt: false, reachesModel: false, known: new Set(), called: new Set() };
  const count = (name: string): void => void (facts.calls[name] = (facts.calls[name] ?? 0) + 1);
  const tree = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const names = calleeNames(node.expression);
      for (const n of names) facts.called.add(n);
      const written = node.expression.getText(tree);
      const hit =
        names.find((n) => EXITS.has(n) || PROMPT_NAME.test(n)) ??
        QUALIFIED.find(([re]) => re.test(written))?.[1] ??
        (!names.some((n) => n === "object" || n === "strictObject") && node.arguments.some(carriesPrompt) ? (names[0] ?? "(call)") : undefined);
      if (hit !== undefined) count(hit);
    }
    if (ts.isPropertyAssignment(node) && ts.isIdentifier(node.initializer) && BUILDER_REF.test(node.initializer.text)) count(`wires:${node.initializer.text}`);
    if (ts.isStringLiteralLike(node) || ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node)) {
      if (node.text.includes("run.input")) facts.readsStoredPrompt = true;
      if (MODEL_ADDRESS.test(node.text)) facts.reachesModel = true;
    }
    if (ts.isFunctionDeclaration(node) && node.name) facts.known.add(node.name.text);
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)) facts.known.add(node.name.text);
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      if (MODEL_SDK.test(node.moduleSpecifier.text) && node.importClause?.isTypeOnly !== true) facts.reachesModel = true;
      const named = node.importClause?.namedBindings;
      if (named && ts.isNamedImports(named)) for (const el of named.elements) facts.known.add(el.name.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(tree);
  return facts;
}

export const read = (root: string, file: string): string => readFileSync(join(root, file), "utf8");
