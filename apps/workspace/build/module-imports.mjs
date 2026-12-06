// apps/workspace/build/module-imports.mjs
//
// Finds the module specifiers a shell JS file loads, wherever they sit in the
// source: build.mjs follows each one and ships its target.
//
// Why a tokenizer: the build used to read a file line by line and only looked
// at lines that START with `import` or `export`, so `x ||= import("./a.js")`
// in the middle of a line was never followed, the file was not shipped, and
// the page broke at runtime. This scans tokens instead, so the line layout
// does not matter, and a specifier inside a comment, string or regex literal
// is never mistaken for code.
//
// No dependency (same approach as strip-comments.mjs). It knows comments,
// '..' and ".." strings, template literals (with nested `${ ... }` code), and
// the regex-versus-division decision from the previous token.
//
// scanModuleImports(src) returns
//   static:     [{ spec, line }]  import "x" / import ... from "x" /
//                                 export ... from "x"
//   dynamic:    [{ spec, line }]  import("x") with a literal argument (a
//                                 template without substitutions counts as
//                                 literal)
//   nonLiteral: [{ line }]        import(<anything else>) -- the target cannot
//                                 be known at build time
//
// Fail closed: an unterminated string, template, regex or block comment
// throws rather than guessing.

const REGEX_KEYWORDS = new Set([
  "return", "typeof", "instanceof", "in", "of", "new", "delete", "void", "throw", "case", "do", "else", "yield", "await",
]);

function isLineTerm(c) {
  return c === "\n" || c === "\r" || c === " " || c === " ";
}

function isIdentChar(c) {
  return (
    (c >= "a" && c <= "z") ||
    (c >= "A" && c <= "Z") ||
    (c >= "0" && c <= "9") ||
    c === "_" ||
    c === "$" ||
    c === "\\" ||
    (c > "\x7f" && !isLineTerm(c))
  );
}

// Decodes the body of a string literal for use as a specifier. Only the plain
// cases matter here; anything with an escape other than a quote or backslash
// is returned undecoded-as-written, which will not resolve and so fails
// loudly at the existence check.
function decodeString(body) {
  return body.replace(/\\(["'`\\])/g, "$1");
}

// Tokens: { t: "id"|"str"|"tpl"|"p", v, line }. "tpl" carries `simple: true`
// (and the text in v) when the template has no substitutions. Template text is
// not code, so only its `${ ... }` parts are tokenized further.
function tokenize(src) {
  const toks = [];
  const n = src.length;
  let i = 0;
  let line = 1;
  let regexOk = true;
  let afterDot = false;
  const stack = []; // template contexts: brace depth inside the current `${`
  let depth = 0;

  const push = (t, v, extra) => toks.push({ t, v, line, ...extra });

  function templateText() {
    // Scans just after a backtick or a closing `}` of a `${`. Returns true when
    // it stopped at a `${`, false at the closing backtick.
    let hasSubst = false;
    const start = i;
    while (i < n) {
      const c = src[i];
      if (c === "\n") line++;
      if (c === "\\") {
        if (src[i + 1] === "\n") line++;
        i += 2;
        continue;
      }
      if (c === "`") {
        const body = src.slice(start, i);
        i++;
        return { open: false, body, hasSubst };
      }
      if (c === "$" && src[i + 1] === "{") {
        i += 2;
        hasSubst = true;
        return { open: true, body: src.slice(start, i - 2), hasSubst };
      }
      i++;
    }
    throw new Error("module-imports: unterminated template literal");
  }

  while (i < n) {
    const c = src[i];
    if (c === "\n") {
      line++;
      i++;
      continue;
    }
    if (c === " " || c === "\t" || c === "\r" || c === "\f" || c === "\v" || c === " " || c === " " || c === "﻿") {
      i++;
      continue;
    }
    if (c === "#" && i === 0 && src[1] === "!") {
      while (i < n && !isLineTerm(src[i])) i++;
      continue;
    }
    if (c === "/") {
      const d = src[i + 1];
      if (d === "/") {
        while (i < n && !isLineTerm(src[i])) i++;
        continue;
      }
      if (d === "*") {
        const close = src.indexOf("*/", i + 2);
        if (close === -1) throw new Error("module-imports: unterminated block comment");
        for (let k = i; k < close; k++) if (src[k] === "\n") line++;
        i = close + 2;
        continue;
      }
      if (regexOk) {
        let j = i + 1;
        let inClass = false;
        for (;;) {
          if (j >= n || isLineTerm(src[j])) throw new Error("module-imports: unterminated regex literal");
          const e = src[j];
          if (e === "\\") {
            j += 2;
            continue;
          }
          if (e === "[") inClass = true;
          else if (e === "]") inClass = false;
          else if (e === "/" && !inClass) break;
          j++;
        }
        j++;
        while (j < n && isIdentChar(src[j])) j++;
        push("regex", src.slice(i, j));
        i = j;
        regexOk = false;
        afterDot = false;
        continue;
      }
      push("p", "/");
      i++;
      regexOk = true;
      afterDot = false;
      continue;
    }
    if (c === '"' || c === "'") {
      let j = i + 1;
      for (;;) {
        if (j >= n || src[j] === "\n" || src[j] === "\r") throw new Error("module-imports: unterminated string literal");
        const e = src[j];
        if (e === "\\") {
          if (src[j + 1] === "\n") line++;
          j += src[j + 1] === "\r" && src[j + 2] === "\n" ? 3 : 2;
          continue;
        }
        if (e === c) break;
        j++;
      }
      push("str", decodeString(src.slice(i + 1, j)));
      i = j + 1;
      regexOk = false;
      afterDot = false;
      continue;
    }
    if (c === "`") {
      i++;
      const startLine = line;
      const r = templateText();
      if (r.open) {
        toks.push({ t: "tpl", v: "", line: startLine, simple: false });
        stack.push(depth);
        depth = 0;
        regexOk = true;
      } else {
        toks.push({ t: "tpl", v: decodeString(r.body), line: startLine, simple: !r.hasSubst });
        regexOk = false;
      }
      afterDot = false;
      continue;
    }
    if (c === "{") {
      depth++;
      push("p", "{");
      i++;
      regexOk = true;
      afterDot = false;
      continue;
    }
    if (c === "}") {
      if (depth === 0 && stack.length > 0) {
        i++;
        depth = stack.pop();
        const r = templateText();
        if (r.open) {
          stack.push(depth);
          depth = 0;
          regexOk = true;
        } else {
          regexOk = false;
        }
        // The template as a whole is one non-simple token (pushed at its start).
        afterDot = false;
        continue;
      }
      if (depth > 0) depth--;
      push("p", "}");
      i++;
      regexOk = true;
      afterDot = false;
      continue;
    }
    if (isIdentChar(c)) {
      let j = i + 1;
      while (j < n && isIdentChar(src[j])) j++;
      const word = src.slice(i, j);
      push("id", word, { afterDot });
      i = j;
      regexOk = !afterDot && REGEX_KEYWORDS.has(word);
      afterDot = false;
      continue;
    }
    if (c === ".") {
      if (src[i + 1] === "." && src[i + 2] === ".") {
        push("p", "...");
        i += 3;
        regexOk = true;
        afterDot = false;
        continue;
      }
      if (src[i + 1] >= "0" && src[i + 1] <= "9") {
        // .5 -- a number
        let j = i + 1;
        while (j < n && isIdentChar(src[j])) j++;
        push("id", src.slice(i, j), { afterDot: false });
        i = j;
        regexOk = false;
        afterDot = false;
        continue;
      }
      push("p", ".");
      i++;
      afterDot = true;
      regexOk = false;
      continue;
    }
    if ((c === "+" || c === "-") && src[i + 1] === c) {
      push("p", c + c);
      i += 2;
      afterDot = false;
      continue;
    }
    if (c === "?" && src[i + 1] === "." && !(src[i + 2] >= "0" && src[i + 2] <= "9")) {
      push("p", "?.");
      i += 2;
      afterDot = true;
      regexOk = false;
      continue;
    }
    if (c === ")" || c === "]") {
      push("p", c);
      i++;
      regexOk = false;
      afterDot = false;
      continue;
    }
    push("p", c);
    i++;
    regexOk = true;
    afterDot = false;
  }
  if (stack.length > 0) throw new Error("module-imports: unterminated template substitution");
  return toks;
}

const isP = (tok, v) => tok !== undefined && tok.t === "p" && tok.v === v;
const isId = (tok, v) => tok !== undefined && tok.t === "id" && tok.v === v && !tok.afterDot;

export function scanModuleImports(src) {
  const toks = tokenize(src);
  const out = { static: [], dynamic: [], nonLiteral: [] };

  // After a clause, `from "x"`. Returns the specifier token or undefined.
  const fromSpec = (k) => (isId(toks[k], "from") && toks[k + 1]?.t === "str" ? toks[k + 1] : undefined);

  for (let k = 0; k < toks.length; k++) {
    const tok = toks[k];
    if (tok.t !== "id" || tok.afterDot) continue;

    if (tok.v === "import") {
      const next = toks[k + 1];
      if (isP(next, "(")) {
        const arg = toks[k + 2];
        const after = toks[k + 3];
        // The argument is a literal when nothing but `)` or `,` (import
        // attributes) follows it; `import("./a.js" + x)` is not.
        const closes = isP(after, ")") || isP(after, ",");
        if (arg !== undefined && closes && (arg.t === "str" || (arg.t === "tpl" && arg.simple))) {
          out.dynamic.push({ spec: arg.v, line: tok.line });
        } else {
          out.nonLiteral.push({ line: tok.line });
        }
        continue;
      }
      if (next === undefined || isP(next, ".")) continue; // import.meta
      if (next.t === "str") {
        out.static.push({ spec: next.v, line: tok.line });
        continue;
      }
      // import <default>, { a as b }, * as ns from "x"
      let j = k + 1;
      for (; j < toks.length; j++) {
        const t = toks[j];
        if (isP(t, "{")) {
          while (j < toks.length && !isP(toks[j], "}")) j++;
          continue;
        }
        if (t.t === "id" && t.v !== "from") continue;
        if (isP(t, "*") || isP(t, ",")) continue;
        break;
      }
      const s = fromSpec(j);
      if (s !== undefined) out.static.push({ spec: s.v, line: tok.line });
      continue;
    }

    if (tok.v === "export") {
      const next = toks[k + 1];
      let j;
      if (isP(next, "*")) {
        j = k + 2;
        if (isId(toks[j], "as")) j += 2;
      } else if (isP(next, "{")) {
        j = k + 2;
        while (j < toks.length && !isP(toks[j], "}")) j++;
        j++;
      } else {
        continue;
      }
      const s = fromSpec(j);
      if (s !== undefined) out.static.push({ spec: s.v, line: tok.line });
    }
  }
  return out;
}
