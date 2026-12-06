import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const SRC = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src');
const tsFiles = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? tsFiles(path.join(dir, e.name)) : /\.ts$/.test(e.name) ? [path.join(dir, e.name)] : []));
const stripComments = (src: string): string => src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`])\/\/.*$/gm, '$1');

/**
 * FA-03c-3b: the api package records intent and never signs. A stop or delete job for an uninstalled app is signed by the worker with the worker's own key; if any module under packages/api could reach a signer or a key, a route
 * could mint a job. This is a STATIC guard over the source text of packages/api/src, and it is not a proof. What it catches, per file (returns what the file does that it must not; empty when clean):
 *   - an import or re-export of the worker, of its signer modules, of `@fx/runner`'s `createJobSigner`, or of `issueAppBackendJob` from `@fx/runner-cloud`;
 *   - any `sign*` name, or a namespace import or `export *`, from `@fulcrumaxe/runner-protocol` or `@fx/runner-cloud` or `@fx/runner` (a namespace reaches every sign function);
 *   - `node:crypto` (or `crypto`) default and namespace imports, and named imports of sign, createSign, createPrivateKey, generateKeyPair(Sync), subtle, webcrypto; a `.subtle` use; `crypto.sign(`;
 *   - `createRequire`, `require(` with a non-literal, and `import()` with anything but a plain string literal (a template or a variable can name any module); a literal `import()` is held to the same specifier rules;
 *   - a name of the signing key variables, a private-key constructor, and a `sign*` call on something called a signer.
 * What it cannot catch, by nature: a key variable name built at run time (`process.env['FX_' + ...]`), a signer reached through a value another module hands in (the routes receive injected dependencies, and a dependency could carry one),
 * code outside packages/api/src (apps/web composes the dependencies and is outside this check), and a package that re-exports a signer under another name. Review of the dependencies a route is given is what covers those.
 * Legitimate use today, which this allows: `createHash`, `createHmac`, `randomBytes`, `randomUUID`, `timingSafeEqual`, cipher functions, and `import("./local.js")` with a literal.
 */
const CRYPTO_BAD = new Set(['sign', 'createSign', 'createPrivateKey', 'generateKeyPair', 'generateKeyPairSync', 'subtle', 'webcrypto']);
const nameList = (clause: string): string[] =>
  [...clause.replace(/^\s*type\s+/, '').matchAll(/(?:^|[{,])\s*(?:type\s+)?([A-Za-z_$][\w$]*)(?:\s+as\s+[\w$]+)?\s*(?=[,}]|$)/g)].map((m) => m[1]!);
export function signingUse(source: string): string[] {
  const code = stripComments(source);
  const found: string[] = [];
  const specs: { spec: string; clause: string }[] = [];
  for (const m of code.matchAll(/\b(?:import|export)\s+(type\s+)?([^'";]*?)\s*from\s*['"]([^'"]+)['"]/g)) specs.push({ spec: m[3]!, clause: m[2]!.trim() });
  for (const m of code.matchAll(/\bimport\s*['"]([^'"]+)['"]/g)) specs.push({ spec: m[1]!, clause: '' });
  for (const m of code.matchAll(/\bimport\s*\(\s*(['"])([^'"`$]*)\1\s*\)/g)) specs.push({ spec: m[2]!, clause: '' });
  for (const { spec, clause } of specs) {
    const namespace = /^\*|\*\s+as\s/.test(clause) || /^[\w$]+\s*(,|$)/.test(clause); // `* as x`, `export *`, or a default import
    const names = nameList(clause.replace(/^[\w$]+\s*,\s*/, ''));
    if (/^@fx\/worker(\/|$)|(^|\/)worker\/src\/|(^|\/)jobSigner(\.js)?$|(^|\/)gitTicketSigner(\.js)?$/.test(spec)) found.push(`imports ${spec}`);
    if (/^@fulcrumaxe\/runner-protocol(\/|$)|^@fx\/runner(-cloud)?(\/|$)/.test(spec)) {
      if (/^\*|\*\s+as\s/.test(clause)) found.push(`namespace import or re-export of ${spec}`);
      for (const n of names) if (/^sign[A-Z]/.test(n) || n === 'createJobSigner' || n === 'issueAppBackendJob') found.push(`imports ${n}`);
    }
    if (/^(node:)?crypto$/.test(spec)) {
      if (namespace) found.push(`namespace or default import of ${spec}`);
      for (const n of names) if (CRYPTO_BAD.has(n)) found.push(`imports ${n} from ${spec}`);
    }
  }
  if (/\bimport\s*\(/.test(code) && [...code.matchAll(/\bimport\s*\(\s*(?!(['"])[^'"`$]*\1\s*\))/g)].length > 0) found.push('import() with a non-literal argument');
  if (/\bcreateRequire\b/.test(code)) found.push('uses createRequire');
  if ([...code.matchAll(/\brequire\s*\(\s*(?!(['"])[^'"`$]*\1\s*\))/g)].length > 0) found.push('require() with a non-literal argument');
  if (/\.subtle\b|\bcrypto\.sign\s*\(/.test(code)) found.push('uses crypto sign');
  if (/\bsign[A-Z][A-Za-z]*\s*[:(]|\.sign[A-Z]\w*\b/.test(code) && /Signer|signer/.test(code)) found.push('uses a signer');
  if (/SIGNING_KEY|SIGNER_ID|_KEY_PEM/.test(code)) found.push('names a signing key variable');
  if (/\b(createPrivateKey|generateKeyPairSync|createSign)\b/.test(code) && !found.some((f) => /^imports (createPrivateKey|createSign|generateKeyPairSync)/.test(f))) found.push('holds a private key');
  return found;
}

describe('no signer or key in packages/api (FA-03c-3b)', () => {
  it('no file under packages/api/src imports a signer, the sign functions of the signing package or the worker, reaches crypto signing, or names a signing key', () => {
    const files = tsFiles(SRC);
    expect(files.length).toBeGreaterThan(50);
    const offenders = files.flatMap((f) => signingUse(readFileSync(f, 'utf8')).map((why) => `${path.relative(SRC, f)}: ${why}`));
    expect(offenders).toEqual([]);
  });

  // The samples are written in pieces so the repo-wide scans for worker imports do not take them for real ones.
  const [from, w] = ['fr' + 'om', 'work' + 'er'];
  const bad: [string, string][] = [
    ['a relative worker import', `import { loadJobSigner } ${from} '../../../${w}/src/jobSigner.js';`],
    ['a package worker import', `import { loadJobSigner } ${from} "@fx/${w}/src/jobSigner.js";`],
    ['a sign function of the signing package', `import { signAppBackendJob } ${from} '@fulcrumaxe/runner-protocol';`],
    ['a renamed sign function', `import { signMachineJob as s } ${from} '@fulcrumaxe/runner-protocol';`],
    ['a multi-line type-qualified import', `import {\n  type X,\n  signMachineCommand,\n} ${from} '@fulcrumaxe/runner-protocol';`],
    ['a namespace import of the signing package', `import * as p ${from} '@fulcrumaxe/runner-protocol';`],
    ['a re-export of every name', `export * ${from} '@fulcrumaxe/runner-protocol';`],
    ['a named re-export of a sign function', `export { signJob } ${from} '@fulcrumaxe/runner-protocol';`],
    ['issueAppBackendJob', `import { issueAppBackendJob } ${from} '@fx/runner-cloud';`],
    ['a namespace import of runner-cloud', `import * as rc ${from} '@fx/runner-cloud';`],
    ['createJobSigner', `import { createJobSigner } ${from} '@fx/runner';`],
    ['a template dynamic import', 'const m = await import(`@fx/${name}`);'],
    ['a variable dynamic import', 'const m = await import(spec);'],
    ['a literal dynamic import of the worker', `const m = await import('@fx/${w}/src/jobSigner.js');`],
    ['createRequire', `import { createRequire } ${from} 'node:module'; const r = createRequire(import.meta.url);`],
    ['require of a variable', 'const m = require(name);'],
    ['crypto sign', `import { sign } ${from} 'node:crypto';`],
    ['crypto createSign', `import { createSign } ${from} 'crypto';`],
    ['a crypto namespace', `import * as c ${from} 'node:crypto'; c.sign(null, b, k);`],
    ['a crypto default', `import crypto ${from} 'node:crypto'; crypto.sign(null, b, k);`],
    ['webcrypto subtle', `import { webcrypto } ${from} 'node:crypto'; await webcrypto.subtle.sign(a, k, d);`],
    ['a signing key variable', 'const k = process.env.FX_RUNNER_JOB_SIGNING_KEY_PEM;'],
    ['a private key constructor', `import { createPrivateKey } ${from} 'node:crypto'; createPrivateKey(pem);`],
    ['a signer call on an injected signer', 'const s = await deps.engineCommandSigner?.(); s.signAppBackendJob(job);'],
  ];
  it.each(bad)('the check fails on %s', (_name, source) => {
    expect(signingUse(source)).not.toEqual([]);
  });

  it('what the api package legitimately does is not flagged', () => {
    expect(signingUse(`import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual, createCipheriv } ${from} "node:crypto";`)).toEqual([]);
    expect(signingUse(`const { x } = await import("./split-parent-envelope.js"); type P = import("pg").PoolClient;`)).toEqual([]);
    expect(signingUse(`// the worker signs with FX_RUNNER_JOB_SIGNING_KEY_PEM\n/* signAppBackendJob */ import { AppBackendJob } ${from} '@fulcrumaxe/runner-protocol';`)).toEqual([]);
    expect(signingUse(`import { RunnerHttpError, type RunnerCloudDeps } ${from} '@fx/runner-cloud';`)).toEqual([]);
  });
});
