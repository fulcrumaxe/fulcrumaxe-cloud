#!/usr/bin/env node
// Proves that the vitest shards the CI `check-tests (i/N)` jobs run cover the unsharded suite exactly: every test
// file in exactly one shard, none dropped, none run twice.
//
//   node scripts/ci/vitest-shard-union.mjs          N is read from the check-tests matrix in .github/workflows/ci.yml
//   node scripts/ci/vitest-shard-union.mjs 4        or given
//
// It asks vitest itself, through the same calls `vitest run` makes, and runs no test:
//   - the file list is Vitest.listFiles(), the list Vitest.start() runs (every workspace project, the same filters);
//   - each shard is chosen the way the run chooses it (vitest 2.1, the pool step of `runFiles`): the files are
//     grouped by pool and each group goes through the configured sequencer's shard() with config.shard = i/N.
// Files are keyed by project name and path, so a file that two projects both run counts twice, as it runs twice.
// scripts/check.sh runs this in its static part (FX_CHECK_PART=static, and a whole run), after the install.
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

/** The shard count of the check-tests matrix in ci.yml, or null when the workflow has no such job. */
export function shardCountFromWorkflow(text) {
  const at = text.indexOf("\n  check-tests:");
  if (at === -1) return null;
  const job = text.slice(at, text.indexOf("\n  check:", at) === -1 ? undefined : text.indexOf("\n  check:", at));
  const m = /\n {8}shard: \[([0-9, ]+)\]/.exec(job);
  if (!m) return null;
  const list = m[1].split(",").map((s) => Number(s.trim()));
  const n = list.length;
  // the matrix must be exactly 1..n, and the job name must say /n
  if (!list.every((v, i) => v === i + 1)) return null;
  if (!job.includes(`name: check-tests (\${{ matrix.shard }}/${n})`)) return null;
  return n;
}

/** Compares the shards with the whole list (arrays of keys). Returns a list of problems, empty when exact. */
export function unionProblems(all, shards) {
  const problems = [];
  const count = (xs) => xs.reduce((m, x) => m.set(x, (m.get(x) ?? 0) + 1), new Map());
  const want = count(all);
  const got = count(shards.flat());
  for (const [k, n] of want) {
    const g = got.get(k) ?? 0;
    if (g < n) problems.push(`dropped: ${k}`);
    if (g > n) problems.push(`run ${g - n} extra time(s): ${k}`);
  }
  for (const k of got.keys()) if (!want.has(k)) problems.push(`not in the unsharded run: ${k}`);
  return problems;
}

async function main() {
  const arg = process.argv[2];
  const n = arg !== undefined ? Number(arg) : shardCountFromWorkflow(readFileSync(path.join(repoRoot, ".github/workflows/ci.yml"), "utf8"));
  if (!Number.isInteger(n) || n < 1) {
    console.error(`vitest-shard-union: no shard count (argument ${JSON.stringify(arg)}, or the check-tests matrix in ci.yml)`);
    process.exit(2);
  }
  const { createVitest } = await import("vitest/node");
  const ctx = await createVitest("test", { watch: false, run: true, root: repoRoot });
  try {
    const specs = await ctx.listFiles([]);
    const key = (s) => `${s.project.name}\t${path.relative(repoRoot, s.moduleId)}`;
    const all = specs.map(key);
    const Sequencer = ctx.config.sequence.sequencer;
    const sequencer = new Sequencer(ctx);
    const byPool = new Map();
    for (const s of specs) byPool.set(s.pool, [...(byPool.get(s.pool) ?? []), s]);
    const shards = [];
    for (let i = 1; i <= n; i++) {
      ctx.config.shard = { index: i, count: n };
      const picked = [];
      for (const group of byPool.values()) picked.push(...(await sequencer.shard(group)));
      shards.push(picked.map(key));
    }
    delete ctx.config.shard;
    const problems = unionProblems(all, shards);
    console.log(`vitest-shard-union: ${all.length} test file(s) unsharded; ${n} shard(s): ${shards.map((s) => s.length).join(" + ")} = ${shards.flat().length}`);
    if (problems.length) {
      for (const p of problems.slice(0, 50)) console.error(`vitest-shard-union: ${p}`);
      console.error(`vitest-shard-union: FAILED, ${problems.length} problem(s)`);
      process.exitCode = 1;
    } else {
      console.log("vitest-shard-union: every file is in exactly one shard");
    }
  } finally {
    await ctx.close();
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => {
    console.error(`vitest-shard-union: ${e instanceof Error ? e.stack : String(e)}`);
    process.exit(1);
  });
}
