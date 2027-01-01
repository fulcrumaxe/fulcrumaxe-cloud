import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { createFakeSandbox } from "../src/fakeSandbox.js";
import { restackBase, restackScript, restackSides } from "@fulcrumaxe/runner-protocol/restackBase";
import { runPublishSandbox } from "../src/planePublish/run.js";
import { runPlanePublish, BROKERED, classifyPrivateRead } from "../src/planePublish/hook.js";
import { PLANE_PUBLISH_INPUT_PATH, parsePhaseLines, parsePlanePublishInput, phaseLine, terminalLine, type PlanePublishInput, type PlanePublishLine } from "../src/planePublish/protocol.js";
import { startPublishProxy, type PublishProxyFake } from "./helpers/publishProxyFake.js";

/**
 * D#598 P1f-5a: the publish hook on real git, behind a fake of the gh-proxy that decides every request with the real `plane_publish` rule set.
 * Covers C4 item 25's proxy half (a public PR on the public tip, one mint/use/revoke per request, no token on the sandbox side) and item 27
 * (each refusal leaves the public branch list unchanged and prints a code with place and rule key, never the matched value). Invented values only.
 */
const IDS = "=== FORBIDDEN_PATTERNS_START ===\nacme-internal-host\n=== FORBIDDEN_PATTERNS_END ===\n";
const PLAN = JSON.stringify({ priceUsdPerMonth: 7391 });
/** Edited rule files: a pattern that matches nothing here, and a figure nothing states. */
const EDITED_IDS = "=== FORBIDDEN_PATTERNS_START ===\n^zz[0-9]{50}$\n=== FORBIDDEN_PATTERNS_END ===\n";
const EDITED_PLAN = JSON.stringify({ priceUsdPerMonth: 918273645 });
const PUBLIC_FILES: Record<string, string> = { "README.md": "# widgets\n", "src/a.ts": "export const a = 1;\n", "src/b.ts": "export const b = 2;\n" };
const OVERLAY_FILES: Record<string, string> = { "docs/ops/plan.md": "private plan\n", "rules/ids.txt": IDS, "rules/plan.json": PLAN };
const BRANCH = "fx/p-11111111-2222-4333-8444-555555555555";
const MATCHED = ["acme-internal-host", "7391"];
/** GitHub credential shapes: installation, user, OAuth, refresh, server tokens, and fine-grained tokens. */
const TOKEN_SHAPES = [/gh[pousr]_[A-Za-z0-9]{20,}/, /github_pat_[A-Za-z0-9_]{20,}/];
const TOKEN_SHAPE_ANY = new RegExp(TOKEN_SHAPES.map((r) => r.source).join("|"));
const decodeBasic = (header: string): string => (header.startsWith("Basic ") ? Buffer.from(header.slice(6), "base64").toString("utf8") : header);

const cleanEnv = (): NodeJS.ProcessEnv => ({ ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_"))), GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" });
const sh = (dir: string, ...args: string[]): string =>
  execFileSync("git", ["-C", dir, "-c", "user.name=Item Author", "-c", "user.email=private-author@example.test", "-c", "commit.gpgsign=false", ...args], { encoding: "utf8", env: cleanEnv() }).trim();
const put = (dir: string, files: Record<string, string | Buffer>): void => {
  for (const [p, c] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(dir, p)), { recursive: true });
    writeFileSync(path.join(dir, p), c);
  }
};
const commitAll = (dir: string, msg: string): string => {
  sh(dir, "add", "-A");
  sh(dir, "commit", "-q", "-m", msg);
  return sh(dir, "rev-parse", "HEAD");
};

interface World {
  root: string;
  tmp: string;
  priv: string;
  pubBare: string;
  privBare: string;
  publicTip: string;
  base: string;
  proxy: PublishProxyFake;
}
let world: World;

beforeEach(async () => {
  const root = mkdtempSync(path.join(tmpdir(), "p15a-hook-"));
  const srv = path.join(root, "srv");
  const pubBare = path.join(srv, "acme", "widgets.git");
  const privBare = path.join(srv, "acme", "widgets-private.git");
  for (const b of [pubBare, privBare]) {
    mkdirSync(b, { recursive: true });
    sh(b, "init", "-q", "--bare", "-b", "main");
  }
  // GitHub serves a fetch by full commit id; a stock smart-HTTP server needs this switched on to do the same.
  sh(privBare, "config", "uploadpack.allowAnySHA1InWant", "true");
  const pubWork = path.join(root, "pubwork");
  mkdirSync(pubWork);
  sh(pubWork, "init", "-q", "-b", "main");
  put(pubWork, PUBLIC_FILES);
  const publicTip = commitAll(pubWork, "initial public");
  sh(pubWork, "push", "-q", pubBare, "main");
  const priv = path.join(root, "priv");
  mkdirSync(priv);
  sh(priv, "init", "-q", "-b", "main");
  put(priv, { ...PUBLIC_FILES, ...OVERLAY_FILES });
  const base = commitAll(priv, "private base");
  sh(priv, "push", "-q", privBare, "main");
  const tmp = path.join(root, "tmp");
  mkdirSync(tmp);
  const proxy = await startPublishProxy({ root: srv, privateRepo: { owner: "acme", repo: "widgets-private" }, publishTarget: { codeRepo: "acme/widgets", branch: BRANCH }, env: cleanEnv() });
  world = { root, tmp, priv, pubBare, privBare, publicTip, base, proxy };
});
afterEach(async () => {
  await world.proxy.close();
  rmSync(world.root, { recursive: true, force: true });
});

/** The item's work: a commit on a private run branch (on `from`, default the base), pushed to the private server. Returns its id. */
function runWith(files: Record<string, string | Buffer>, from = world.base, branch = "fx/run"): string {
  sh(world.priv, "checkout", "-q", "-B", branch, from);
  put(world.priv, files);
  const head = commitAll(world.priv, "item work by a private author");
  sh(world.priv, "push", "-q", "-f", world.privBare, branch);
  return head;
}
const branches = (): string => sh(world.pubBare, "for-each-ref", "--sort=refname", "--format=%(refname) %(objectname)", "refs/heads");
const inputFor = (head: string, over: Partial<PlanePublishInput> = {}): PlanePublishInput => ({
  own: { owner: "acme", name: "widgets-private" },
  codeRepo: "acme/widgets",
  privateBase: world.base,
  privateHead: head,
  privateDefaultTip: world.base,
  branch: BRANCH,
  title: "Change from fulcrumaxe run 0b1b6c52",
  body: "Opened by a fulcrumaxe run, id 0b1b6c52-7a43-4d5e-8a77-0f0f0f0f0f0f.",
  identity: { name: "Fulcrumaxe Bot", email: "bot@example.test" },
  commitTime: 1_700_000_000,
  pairing: { overlayGlobs: ["docs/ops/", "rules/"], identifierRulesPath: "rules/ids.txt", planDataRulesPath: "rules/plan.json" },
  ...over,
});
async function runHook(input: PlanePublishInput): Promise<{ raw: string[]; lines: PlanePublishLine[] }> {
  const raw: string[] = [];
  await runPlanePublish(input, { gitOrigin: world.proxy.origin, apiOrigin: world.proxy.origin, say: (l) => raw.push(l), tmpRoot: world.tmp });
  return { raw, lines: parsePhaseLines(raw.join("\n")) };
}

describe("a publish run end to end (item 25, the proxy half)", () => {
  it("ends with one public PR whose single commit sits on the public tip and changes only the item's paths", async () => {
    const head = runWith({ "src/c.ts": "export const c = 3;\n", "src/a.ts": "export const a = 10;\n", "docs/ops/plan.md": "private plan\n" });
    // The overlay file above is unchanged from the base, so only the two src paths are the item's change.
    const { raw, lines } = await runHook(inputFor(head));
    expect(lines.map((l) => l.phase)).toEqual(["building", "scanning", "pushed", "pr_opened"]);
    const last = lines.at(-1)!;
    const commit = sh(world.pubBare, "rev-parse", BRANCH);
    expect(last).toMatchObject({ phase: "pr_opened", branch: BRANCH, head_sha: commit, tip_sha: world.publicTip, pr_number: 9 });
    expect(sh(world.pubBare, "rev-list", "--parents", "-n1", BRANCH).split(" ")).toEqual([commit, world.publicTip]);
    expect(sh(world.pubBare, "diff", "--name-only", world.publicTip, BRANCH).split("\n").sort()).toEqual(["src/a.ts", "src/c.ts"]);
    expect(branches()).toBe(`refs/heads/${BRANCH} ${commit}\nrefs/heads/main ${world.publicTip}`);
    expect(world.proxy.pulls).toEqual([expect.objectContaining({ head: BRANCH, base: "main", title: "Change from fulcrumaxe run 0b1b6c52" })]);
    // Every output line is one of the fixed shapes, and the private author never reaches the public commit.
    expect(raw.every((l) => parsePhaseLines(l).length === 1)).toBe(true);
    expect(sh(world.pubBare, "log", "-1", "--format=%an %ae %cn %ce", BRANCH)).toBe("Fulcrumaxe Bot bot@example.test Fulcrumaxe Bot bot@example.test");
  }, 60_000);

  it("every request passed the plane_publish rule set, and each public request had exactly one mint, one use and one revoke, in that order", async () => {
    const head = runWith({ "src/c.ts": "export const c = 3;\n" });
    await runHook(inputFor(head));
    expect(world.proxy.log.length).toBeGreaterThan(5);
    expect(world.proxy.log.every((e) => e.decision === "allowed")).toBe(true);
    for (const e of world.proxy.log) expect(e.steps, `${e.method} ${e.path}`).toEqual(["mint", "use", "revoke"]);
    expect(world.proxy.liveTokens.size).toBe(0);
    const kinds = new Set(world.proxy.log.map((e) => `${e.method} ${e.path.replace(/\?.*/, "")}`));
    expect([...kinds].sort()).toEqual(
      [
        "GET /acme/widgets-private.git/info/refs",
        "POST /acme/widgets-private.git/git-upload-pack",
        "GET /acme/widgets.git/info/refs",
        "POST /acme/widgets.git/git-upload-pack",
        "GET /repos/acme/widgets/git/ref/heads/" + BRANCH,
        "GET /acme/widgets.git/info/refs",
        "POST /acme/widgets.git/git-receive-pack",
        "POST /repos/acme/widgets/pulls",
      ].filter((v, i, a) => a.indexOf(v) === i).sort(),
    );
  }, 60_000);

  it("the sandbox side holds no token: nothing it sent or printed carries a token shape or a minted value, and the temporary repository is gone", async () => {
    const head = runWith({ "src/c.ts": "export const c = 3;\n" });
    const { raw } = await runHook(inputFor(head));
    expect(world.proxy.minted.length).toBeGreaterThan(5);
    // Literal shapes of GitHub credentials, searched in the decoded form of every Basic header as well as the raw text.
    const sent = [...world.proxy.clientAuth.filter((a): a is string => a !== undefined).flatMap((a) => [a, decodeBasic(a)]), ...raw];
    expect(sent.filter((t) => TOKEN_SHAPES.some((re) => re.test(t)))).toEqual([]);
    for (const token of world.proxy.minted) expect(sent.some((t) => t.includes(token))).toBe(false);
    expect(BROKERED).not.toMatch(TOKEN_SHAPE_ANY);
    expect(readdirSync(world.tmp)).toEqual([]);
  }, 60_000);

  it("the token check itself catches a leak: a marker shaped like a token, or a minted value in a Basic header, is found (control)", () => {
    const basic = (v: string): string => `Basic ${Buffer.from(`x-access-token:${v}`).toString("base64")}`;
    const shaped = `ghs_${"a1B2".repeat(9)}`;
    expect(TOKEN_SHAPES.some((re) => re.test(decodeBasic(basic(shaped))))).toBe(true);
    expect(TOKEN_SHAPES.some((re) => re.test(basic(shaped)))).toBe(false); // raw base64 hides it: decoding is what finds it
    expect(shaped).toMatch(TOKEN_SHAPE_ANY);
    expect(TOKEN_SHAPES.some((re) => re.test(decodeBasic(basic(BROKERED))))).toBe(false);
  });

  it("GitHub refusing the PR after the push prints pr_failed with the pushed branch; the branch stays and nothing is pushed twice", async () => {
    const head = runWith({ "src/c.ts": "export const c = 3;\n" });
    world.proxy.failNextPull(422);
    const { lines } = await runHook(inputFor(head));
    const commit = sh(world.pubBare, "rev-parse", BRANCH);
    expect(lines.at(-1)).toMatchObject({ phase: "pr_failed", branch: BRANCH, head_sha: commit, tip_sha: world.publicTip });
    expect(world.proxy.log.filter((e) => e.method === "POST" && e.path.endsWith("git-receive-pack"))).toHaveLength(1);
    expect(world.proxy.pulls).toEqual([]);
  }, 60_000);

  it("a run whose change the public repo already has prints no_change and pushes nothing", async () => {
    const head = runWith({ "src/a.ts": "export const a = 1;\n", "src/new.ts": "export const n = 1;\n" });
    // Public gets the same new file first.
    const pubWork = path.join(world.root, "pubwork");
    put(pubWork, { "src/new.ts": "export const n = 1;\n" });
    commitAll(pubWork, "public has it");
    sh(pubWork, "push", "-q", world.pubBare, "main");
    const before = branches();
    const { lines } = await runHook(inputFor(head));
    expect(lines.at(-1)).toEqual({ phase: "no_change" });
    expect(branches()).toBe(before);
  }, 60_000);
});

describe("a stacked item: its recorded base is the parent's unmerged head, and the rules come from the default branch", () => {
  it("a parent that edited a declared rule file refuses the child's first push (rule_file_changed): nothing is pushed and no PR opened", async () => {
    const parent = runWith({ "rules/ids.txt": EDITED_IDS }, world.base, "fx/parent");
    const head = runWith({ "src/host.ts": "export const host = 'acme-internal-host';\n" }, parent);
    const before = branches();
    const { raw, lines } = await runHook(inputFor(head, { privateBase: parent }));
    expect(terminalLine(lines)).toMatchObject({ phase: "refused", code: "scan_refused", refusals: [{ kind: "rule_file_changed", place: "rules/ids.txt", rule_key: "rule_file_changed" }] });
    expect(branches()).toBe(before);
    expect(world.proxy.pulls).toEqual([]);
    for (const v of MATCHED) expect(raw.join("\n"), v).not.toContain(v);
  }, 60_000);

  it("a parent that left the rules alone: the child opens its PR with only its own change", async () => {
    const parent = runWith({ "src/p.ts": "export const p = 1;\n" }, world.base, "fx/parent");
    const head = runWith({ "src/c.ts": "export const c = 3;\n" }, parent);
    const { lines } = await runHook(inputFor(head, { privateBase: parent }));
    expect(terminalLine(lines)).toMatchObject({ phase: "pr_opened" });
    expect(sh(world.pubBare, "diff", "--name-only", world.publicTip, BRANCH)).toBe("src/c.ts");
  }, 60_000);

  it("a default tip that is not in the private repository is refused before anything is built", async () => {
    const head = runWith({ "src/c.ts": "export const c = 3;\n" });
    const before = branches();
    const { lines } = await runHook(inputFor(head, { privateDefaultTip: "e".repeat(40) }));
    expect(terminalLine(lines)).toMatchObject({ phase: "refused", code: "private_read_failed", failure_class: "not_found" });
    expect(branches()).toBe(before);
  }, 60_000);
});

describe("every refusal leaves the public branches as they were (item 27)", () => {
  interface Case {
    name: string;
    files: Record<string, string | Buffer>;
    code: string;
    refusal?: { kind: string; place?: string; rule_key?: string };
    input?: Partial<PlanePublishInput>;
    proxy?: (p: PublishProxyFake) => void;
  }
  const cases: Case[] = [
    { name: "an overlay path", files: { "docs/ops/new.md": "private\n" }, code: "private_path_change", refusal: { kind: "overlay_path", place: "docs/ops/new.md" } },
    { name: "an identifier hit", files: { "src/a.ts": "export const a = 1;\nconst host = 'acme-internal-host';\n" }, code: "scan_refused", refusal: { kind: "identifier_hit", place: "src/a.ts:2", rule_key: "identifier-rule#1" } },
    { name: "a plan-data key", files: { "src/a.ts": "export const a = 1;\nconst o = { priceUsdPerMonth: 7391 };\n" }, code: "scan_refused", refusal: { kind: "plan_data_hit", place: "src/a.ts:2", rule_key: "priceUsdPerMonth" } },
    { name: "a binary file", files: { "src/blob.dat": Buffer.from([1, 2, 0, 3]) }, code: "scan_refused", refusal: { kind: "binary_file", place: "src/blob.dat" } },
    { name: "a file over 8 MB", files: { "src/big.txt": ("y".repeat(99) + "\n").repeat(81_000) }, code: "scan_refused", refusal: { kind: "file_too_large", place: "src/big.txt" } },
    {
      name: "a declared rule file that is missing",
      files: { "src/c.ts": "export const c = 1;\n" },
      code: "scan_refused",
      refusal: { kind: "rule_file_missing", place: "rules/gone.txt" },
      input: { pairing: { overlayGlobs: ["docs/ops/", "rules/"], identifierRulesPath: "rules/gone.txt", planDataRulesPath: null } },
    },
    // The rules a first push is scanned by are the run's recorded base: a run that rewrites a rule file is refused before anything is built.
    {
      name: "an edited identifier-rules file at the run's head, with a change the base's rules refuse",
      files: { "rules/ids.txt": EDITED_IDS, "src/host.ts": "export const host = 'acme-internal-host';\n" },
      code: "scan_refused",
      refusal: { kind: "rule_file_changed", place: "rules/ids.txt" },
    },
    {
      name: "an edited plan-data file at the run's head, with a figure the base's rules refuse",
      files: { "rules/plan.json": EDITED_PLAN, "src/price.ts": "export const price = 7391;\n" },
      code: "scan_refused",
      refusal: { kind: "rule_file_changed", place: "rules/plan.json" },
    },
    {
      name: "a stored pairing whose rule files are not private paths",
      files: { "src/c.ts": "export const c = 1;\n" },
      code: "rule_files_not_private",
      refusal: { kind: "rule_file_not_private", place: "rules/ids.txt" },
      input: { pairing: { overlayGlobs: ["docs/ops/"], identifierRulesPath: "rules/ids.txt", planDataRulesPath: "rules/plan.json" } },
    },
    {
      name: "the same stored pairing, with an edited rule file and a change the base's rules refuse",
      files: { "rules/ids.txt": EDITED_IDS, "src/host.ts": "export const host = 'acme-internal-host';\n" },
      code: "rule_files_not_private",
      refusal: { kind: "rule_file_not_private", place: "rules/ids.txt" },
      input: { pairing: { overlayGlobs: ["docs/ops/"], identifierRulesPath: "rules/ids.txt", planDataRulesPath: "rules/plan.json" } },
    },
    // The proxy mints for the sandbox, so an uninstalled App and a failed mint reach the hook as the proxy's refusal of the public repository.
    { name: "the App not installed (the proxy refuses the public repo)", files: { "src/c.ts": "export const c = 1;\n" }, code: "public_unavailable", proxy: (p) => p.failPublic(404) },
    { name: "a mint that failed (the proxy cannot serve the public repo)", files: { "src/c.ts": "export const c = 1;\n" }, code: "public_unavailable", proxy: (p) => p.failPublic(502) },
    { name: "a network error on the push", files: { "src/c.ts": "export const c = 1;\n" }, code: "push_failed", proxy: (p) => p.dropReceivePack() },
  ];
  for (const c of cases) {
    it(`${c.name}: the branch list is unchanged and the terminal line names the code with place and rule key, never the value`, async () => {
      const head = runWith(c.files);
      const before = branches();
      c.proxy?.(world.proxy);
      const { raw, lines } = await runHook(inputFor(head, c.input));
      expect(branches()).toBe(before);
      const final = lines.at(-1)!;
      expect(terminalLine(lines)).toMatchObject({ phase: "refused", code: c.code });
      if (c.refusal) expect(final.refusals).toEqual(expect.arrayContaining([expect.objectContaining(c.refusal)]));
      for (const r of final.refusals ?? []) expect(Object.keys(r).sort()).toEqual(["kind", "place", "rule_key"]);
      for (const v of MATCHED) expect(raw.join("\n"), v).not.toContain(v);
      expect(world.proxy.pulls).toEqual([]);
      expect(world.proxy.liveTokens.size).toBe(0);
      expect(readdirSync(world.tmp)).toEqual([]);
    }, 60_000);
  }

  it("a scan refusal makes no receive-pack request at all", async () => {
    const head = runWith({ "docs/ops/new.md": "private\n" });
    await runHook(inputFor(head));
    expect(world.proxy.log.filter((e) => e.method === "POST" && e.path.endsWith("git-receive-pack"))).toEqual([]);
  }, 60_000);

  it("a commit the private repository does not have refuses private_read_failed with class not_found, and nothing is pushed", async () => {
    runWith({ "src/c.ts": "export const c = 1;\n" });
    const missing = await runHook(inputFor("e".repeat(40)));
    expect(terminalLine(missing.lines)).toEqual({ phase: "refused", code: "private_read_failed", failure_class: "not_found" });
    expect(branches()).toBe(`refs/heads/main ${world.publicTip}`);
  }, 60_000);

  it("a private upload-pack the proxy denies with 403 refuses private_read_failed with class auth_denied, and the output carries no address or tool text", async () => {
    const head = runWith({ "src/c.ts": "export const c = 1;\n" });
    // The same real rule set, told that the run's private repository is a different one: it answers its fixed 403 `denied` to every request for this one.
    const other = await startPublishProxy({ root: path.join(world.root, "srv"), privateRepo: { owner: "acme", repo: "someone-elses" }, publishTarget: { codeRepo: "acme/widgets", branch: BRANCH }, env: cleanEnv() });
    try {
      const raw: string[] = [];
      await runPlanePublish(inputFor(head), { gitOrigin: other.origin, apiOrigin: other.origin, say: (l) => raw.push(l), tmpRoot: world.tmp });
      expect(terminalLine(parsePhaseLines(raw.join("\n")))).toEqual({ phase: "refused", code: "private_read_failed", failure_class: "auth_denied" });
      expect(raw.join("\n")).not.toMatch(/127\.0\.0\.1|https?:|widgets|fatal|returned error|403/);
    } finally {
      await other.close();
    }
    expect(branches()).toBe(`refs/heads/main ${world.publicTip}`);
  }, 60_000);

  it("a base that is not an ancestor of the head refuses base_not_ancestor", async () => {
    const head = runWith({ "src/c.ts": "export const c = 1;\n" });
    const swapped = await runHook(inputFor(world.base, { privateBase: head }));
    expect(terminalLine(swapped.lines)).toEqual({ phase: "refused", code: "base_not_ancestor" });
    expect(branches()).toBe(`refs/heads/main ${world.publicTip}`);
  }, 60_000);

  it("a default tip that shares no history with the base is still bad_input (a genuine input error, from the route)", async () => {
    const head = runWith({ "src/c.ts": "export const c = 1;\n" });
    const lone = path.join(world.root, "lone");
    mkdirSync(lone);
    sh(lone, "init", "-q", "-b", "main");
    put(lone, { "x.txt": "x\n" });
    const unrelated = commitAll(lone, "unrelated root");
    sh(lone, "push", "-q", world.privBare, "main:refs/heads/unrelated");
    const res = await runHook(inputFor(head, { privateDefaultTip: unrelated }));
    expect(terminalLine(res.lines)).toMatchObject({ phase: "refused", code: "bad_input" });
    expect(branches()).toBe(`refs/heads/main ${world.publicTip}`);
  }, 60_000);

  it("a 1 MB stderr (one long line, or a repeated near-match) classifies in under 100 ms", () => {
    const e = (stderr: string): Error => Object.assign(new Error("x"), { stderr });
    for (const text of ["a".repeat(1_000_000), "object file ".repeat(100_000), `object file ${"x ".repeat(500_000)}`]) {
      const t0 = performance.now();
      expect(classifyPrivateRead(e(text))).toBe("other");
      expect(performance.now() - t0).toBeLessThan(100);
    }
    // Only the head is read: a marker past 8 KB is not seen.
    expect(classifyPrivateRead(e(`${"a".repeat(9000)} returned error: 403`))).toBe("other");
  });

  it("the failure class is a closed word: classified locally from stderr, anything else is other, and a class on another code or an unknown class is not printed", () => {
    const e = (stderr: string): Error => Object.assign(new Error("x"), { stderr });
    expect(classifyPrivateRead(e("fatal: unable to access 'https://h/o/r.git/': The requested URL returned error: 403"))).toBe("auth_denied");
    expect(classifyPrivateRead(e("fatal: remote error: upload-pack: not our ref abc"))).toBe("not_found");
    expect(classifyPrivateRead(e("error: object abc: fsck error in tree"))).toBe("object_check_failed");
    expect(classifyPrivateRead(e("fatal: something new"))).toBe("other");
    expect(classifyPrivateRead(new Error("spawn git ENOENT"))).toBe("other");
    expect(phaseLine({ phase: "refused", code: "private_read_failed", failure_class: "auth_denied" })).toContain('"failure_class":"auth_denied"');
    expect(() => phaseLine({ phase: "refused", code: "private_read_failed", failure_class: "https://h/o/r" } as never)).toThrow();
    expect(() => phaseLine({ phase: "refused", code: "bad_input", failure_class: "other" })).toThrow();
  });
});

describe("a failure that is not a decision about the change is a crash, not a refusal", () => {
  it("an unusable temp directory ends the run with no terminal line and no push", async () => {
    const head = runWith({ "src/c.ts": "export const c = 3;\n" });
    const raw: string[] = [];
    await expect(runPlanePublish(inputFor(head), { gitOrigin: world.proxy.origin, apiOrigin: world.proxy.origin, say: (l) => raw.push(l), tmpRoot: path.join(world.tmp, "missing", "dir") })).rejects.toThrow();
    expect(terminalLine(parsePhaseLines(raw.join("\n")))).toBeUndefined();
    expect(parsePhaseLines(raw.join("\n")).map((l) => l.phase)).toEqual(["building"]);
    expect(world.proxy.log).toEqual([]);
  });

  it("git is pinned to the system CA bundle the role env exports, in the hook and in the public transport", async () => {
    const { SYSTEM_CA_BUNDLE } = await import("../src/planePublish/hook.js");
    const { SANDBOX_CA_ENV } = await import("../src/sandboxEnv.js");
    expect(SYSTEM_CA_BUNDLE).toBe(SANDBOX_CA_ENV.SSL_CERT_FILE);
    const src = readFileSync(path.resolve(__dirname, "../src/planePublish/hook.ts"), "utf8");
    expect(src).toContain("http.sslCAInfo=${SYSTEM_CA_BUNDLE}");
    expect(src).toContain("caInfo: SYSTEM_CA_BUNDLE");
    const { createGitTransport } = await import("@fulcrumaxe/runner-protocol/planePush");
    expect(() => createGitTransport({ caInfo: "relative/ca.pem" })).toThrow(/absolute path/);
    expect(() => createGitTransport({ caInfo: "/etc/ssl/certs/x y" })).toThrow(/absolute path/);
    expect(() => createGitTransport({ caInfo: SYSTEM_CA_BUNDLE })).not.toThrow();
  });
});

describe("the protocol: closed shapes both ways", () => {
  it("the input parser accepts exactly the shape and nothing else", () => {
    const good = JSON.stringify(inputFor("b".repeat(40), { privateBase: "a".repeat(40) }));
    expect(parsePlanePublishInput(good)).toBeDefined();
    const obj = JSON.parse(good) as Record<string, unknown>;
    for (const bad of [{ ...obj, token: "x" }, { ...obj, codeRepo: "../x" }, { ...obj, privateHead: "main" }, { ...obj, own: { owner: "a", name: "b", extra: 1 } }, { ...obj, pairing: { ...(obj.pairing as object), overlayGlobs: [""] } }, { ...obj, pairing: { overlayGlobs: [], identifierRulesPath: "../x/../y", planDataRulesPath: null } }]) {
      expect(parsePlanePublishInput(JSON.stringify(bad)), JSON.stringify(bad).slice(0, 60)).toBeUndefined();
    }
    expect(parsePlanePublishInput("not json")).toBeUndefined();
  });

  it("a line with an unknown field, an unknown code or a value outside its pattern is neither printed nor read", () => {
    expect(() => phaseLine({ phase: "refused", code: "scan_refused", content: "secret" } as never)).toThrow();
    expect(() => phaseLine({ phase: "refused", code: "made_up" } as never)).toThrow();
    expect(() => phaseLine({ phase: "pr_opened", head_sha: "not-a-sha" })).toThrow();
    expect(() => phaseLine({ phase: "refused", code: "scan_refused", refusals: [{ kind: "k", place: "a\nb", rule_key: "r" }] })).toThrow();
    const mark = '{"fx":"plane_publish",';
    const lines = [`${mark}"phase":"refused","code":"scan_refused","diff":"+secret"}`, `${mark}"phase":"nope"}`, `${mark}"phase":"pr_opened","pr_number":-1}`, "noise", phaseLine({ phase: "no_change" })];
    expect(parsePhaseLines(lines.join("\n"))).toEqual([{ phase: "no_change" }]);
  });

  it("one terminal line is required: none, or two, is no outcome", () => {
    expect(terminalLine([{ phase: "building" }])).toBeUndefined();
    expect(terminalLine([{ phase: "no_change" }, { phase: "no_change" }])).toBeUndefined();
    expect(terminalLine([{ phase: "building" }, { phase: "no_change" }])).toEqual({ phase: "no_change" });
  });
});

describe("the built output moved to another directory (N6: nothing reads a path baked in at build time)", () => {
  it("bundles the hook and the entry, moves them, and runs both", async () => {
    const { buildSync } = await import("esbuild");
    const built = mkdtempSync(path.join(tmpdir(), "p15a-built-"));
    const moved = mkdtempSync(path.join(tmpdir(), "p15a-moved-"));
    try {
      buildSync({
        entryPoints: [path.resolve(__dirname, "../src/planePublish/hook.ts"), path.resolve(__dirname, "../src/planePublish/main.ts")],
        bundle: true,
        platform: "node",
        format: "esm",
        outdir: built,
        entryNames: "[name]",
        logLevel: "silent",
        outExtension: { ".js": ".mjs" },
      });
      for (const f of readdirSync(built)) writeFileSync(path.join(moved, f), readFileSync(path.join(built, f)));
      rmSync(built, { recursive: true, force: true });
      for (const f of readdirSync(moved)) {
        const text = readFileSync(path.join(moved, f), "utf8");
        expect(text.includes(path.resolve(__dirname, "..")), `${f} holds a build-time path`).toBe(false);
        expect(text).not.toMatch(/process\.env\.(FX_|GH_|ANTHROPIC)/);
      }
      const mod = (await import(path.join(moved, "hook.mjs"))) as typeof import("../src/planePublish/hook.js");
      const head = runWith({ "src/c.ts": "export const c = 3;\n" });
      const raw: string[] = [];
      await mod.runPlanePublish(inputFor(head), { gitOrigin: world.proxy.origin, apiOrigin: world.proxy.origin, say: (l) => raw.push(l), tmpRoot: world.tmp });
      expect(parsePhaseLines(raw.join("\n")).at(-1)).toMatchObject({ phase: "pr_opened", tip_sha: world.publicTip });
      expect(sh(world.pubBare, "rev-list", "--parents", "-n1", BRANCH).split(" ")[1]).toBe(world.publicTip);
      // N2: the bytes the port records for the hook are the bytes of the real built bundle (hash against the file on disk).
      const bundle = readFileSync(path.join(moved, "main.mjs"), "utf8");
      const fake = createFakeSandbox({ start: async () => undefined, stop: async () => undefined, resume: async () => undefined } as never);
      const name = "pp-11111111-2222-4333-8444-555555555555";
      fake.scriptCommand(name, { exitCode: 0, stdout: `${phaseLine({ phase: "no_change" })}\n` });
      await runPublishSandbox(fake.port, { sandboxName: name, hook: bundle, input: inputFor(head), networkPolicy: [{ host: "gh-proxy.fulcrumaxe.app", purpose: "github_proxy" }] });
      const hookFile = fake.state.writtenFiles.find((f) => f.path === "/fx/plane-publish/fx-plane-publish.mjs")!;
      expect(hookFile.mode).toBe(0o555);
      expect(bundle.length).toBeGreaterThan(10_000);
      expect(hookFile.sha256).toBe(createHash("sha256").update(readFileSync(path.join(moved, "main.mjs"))).digest("hex"));
      // The entry, run as the sandbox runs it (`node <file>`): with no input file at its fixed path it prints one closed refusal and exits 0.
      expect(existsSync(PLANE_PUBLISH_INPUT_PATH)).toBe(false);
      const out = execFileSync(process.execPath, [path.join(moved, "main.mjs")], { encoding: "utf8" });
      expect(parsePhaseLines(out)).toEqual([{ phase: "refused", code: "bad_input" }]);
    } finally {
      rmSync(built, { recursive: true, force: true });
      rmSync(moved, { recursive: true, force: true });
    }
  }, 90_000);
});

describe("a fix round updates the open public branch (FIXROUND-REPUBLISH R2-c2)", () => {
  /** The first publication: the item's work, one commit on the public tip, on the platform's branch. Returns the head the platform left there (the stamp). */
  async function published(): Promise<string> {
    const head = runWith({ "src/c.ts": "export const c = 3;\n", "src/a.ts": "export const a = 10;\n" });
    const { lines } = await runHook(inputFor(head));
    expect(lines.at(-1)).toMatchObject({ phase: "pr_opened" });
    return sh(world.pubBare, "rev-parse", BRANCH);
  }
  /**
   * Main moves on both sides (a public file in both, an overlay file in the private one only), the cloud merges the private main into the item's branch and the round adds a fix.
   * Returns the cloud's base (the private main tip it merged), the new public tip and the round's head.
   */
  function fixRound(): { base2: string; tip2: string; head2: string } {
    sh(world.priv, "checkout", "-q", "-B", "main2", world.base);
    put(world.priv, { "src/b.ts": "export const b = 22;\n", "docs/ops/plan.md": "private plan, changed on main\n" });
    const base2 = commitAll(world.priv, "main moved (private)");
    const pubWork = path.join(world.root, "pubwork");
    put(pubWork, { "src/b.ts": "export const b = 22;\n" });
    const tip2 = commitAll(pubWork, "main moved (public)");
    sh(pubWork, "push", "-q", world.pubBare, "main");
    sh(world.priv, "checkout", "-q", "fx/run");
    sh(world.priv, "merge", "-q", "--no-edit", base2);
    put(world.priv, { "src/d.ts": "export const d = 5;\n" });
    const head2 = commitAll(world.priv, "fix round");
    sh(world.priv, "push", "-q", "-f", world.privBare, "fx/run", "main2:main");
    return { base2, tip2, head2 };
  }
  const personCommit = (): string => {
    const pubWork = path.join(world.root, "pubwork");
    put(pubWork, { "src/person.ts": "export const p = 1;\n" });
    const c = commitAll(pubWork, "a person's commit");
    sh(pubWork, "push", "-q", "-f", world.pubBare, `${c}:refs/heads/${BRANCH}`);
    return c;
  };

  it("replaces the branch with ONE commit whose only parent is the new public tip: no private commit goes along, the diff is the item's paths, and the private overlay change that came with the sync is not in it", async () => {
    const stamp = await published();
    const { base2, tip2, head2 } = fixRound();
    const { lines } = await runHook(inputFor(head2, { privateBase: base2, updateOf: stamp }));
    const commit = sh(world.pubBare, "rev-parse", BRANCH);
    expect(commit).not.toBe(stamp);
    expect(lines.map((l) => l.phase)).toEqual(["building", "scanning", "updated"]);
    expect(lines.at(-1)).toEqual({ phase: "updated", branch: BRANCH, head_sha: commit, tip_sha: tip2 });
    expect(sh(world.pubBare, "rev-list", "--parents", "-n1", BRANCH)).toBe(`${commit} ${tip2}`);
    expect(sh(world.pubBare, "rev-list", "--count", `${tip2}..${BRANCH}`)).toBe("1");
    for (const privateCommit of [head2, base2, sh(world.priv, "rev-parse", `${head2}^`)]) expect(() => sh(world.pubBare, "cat-file", "-e", privateCommit)).toThrow();
    expect(sh(world.pubBare, "diff", "--name-only", tip2, commit).split("\n").sort()).toEqual(["src/a.ts", "src/c.ts", "src/d.ts"]);
    expect(() => sh(world.pubBare, "cat-file", "-e", `${commit}:docs/ops/plan.md`)).toThrow();
    // No second pull request, and every request still passed the rule set with one mint, one use and one revoke.
    expect(world.proxy.pulls).toHaveLength(1);
    expect(world.proxy.log.every((e) => e.decision === "allowed" && e.steps.join() === "mint,use,revoke")).toBe(true);
  }, 60_000);

  it("leaves the public branch holding exactly what the private head holds, the private-only paths aside: one review of that private head is a review of the public one", async () => {
    const stamp = await published();
    const { base2, head2 } = fixRound();
    expect((await runHook(inputFor(head2, { privateBase: base2, updateOf: stamp }))).lines.at(-1)).toMatchObject({ phase: "updated" });
    const files = (repo: string, rev: string) => sh(repo, "ls-tree", "-r", rev).split("\n").filter((l) => !/\t(docs\/ops\/|rules\/)/.test(l));
    expect(files(world.pubBare, BRANCH)).toEqual(files(world.priv, head2));
  }, 60_000);

  it("is a compare-and-swap: a branch that moved before the update is refused public_branch_moved with no push, and keeps the person's commit", async () => {
    const stamp = await published();
    const { base2, head2 } = fixRound();
    const person = personCommit();
    const pushes = world.proxy.log.filter((e) => e.method === "POST" && e.path.endsWith("git-receive-pack")).length;
    const { lines } = await runHook(inputFor(head2, { privateBase: base2, updateOf: stamp }));
    expect(terminalLine(lines)).toMatchObject({ phase: "refused", code: "public_branch_moved" });
    expect(sh(world.pubBare, "rev-parse", BRANCH)).toBe(person);
    expect(world.proxy.log.filter((e) => e.method === "POST" && e.path.endsWith("git-receive-pack"))).toHaveLength(pushes);
  }, 60_000);

  it("a commit a person pushes between the hook's own read of the branch and its push is kept, and the update is refused public_branch_moved", async () => {
    const stamp = await published();
    const { base2, head2 } = fixRound();
    let person = "";
    // The race: right after the hook reads the branch through the API, a person's commit lands.
    const racing: typeof fetch = async (url, init) => {
      const res = await fetch(url, init);
      if (String(url).includes("/git/ref/heads/") && person === "") person = personCommit();
      return res;
    };
    const raw: string[] = [];
    await runPlanePublish(inputFor(head2, { privateBase: base2, updateOf: stamp }), { gitOrigin: world.proxy.origin, apiOrigin: world.proxy.origin, say: (l) => raw.push(l), tmpRoot: world.tmp, fetchFn: racing });
    expect(terminalLine(parsePhaseLines(raw.join("\n")))).toMatchObject({ phase: "refused", code: "public_branch_moved" });
    expect(person).not.toBe("");
    expect(sh(world.pubBare, "rev-parse", BRANCH)).toBe(person);
  }, 60_000);

  it("the proxy's rule set allows the lease-checked update of the recorded branch: both pushes (the first publish and the update) passed it, and nothing was denied", async () => {
    const stamp = await published();
    const { base2, head2 } = fixRound();
    await runHook(inputFor(head2, { privateBase: base2, updateOf: stamp }));
    expect(world.proxy.log.filter((e) => e.method === "POST" && e.path.endsWith("git-receive-pack")).map((e) => e.decision)).toEqual(["allowed", "allowed"]);
    expect(world.proxy.log.some((e) => e.decision === "denied")).toBe(false);
  }, 60_000);

  it("a republish whose fix-round base predates a rule update is scanned by the rules at the trusted private default tip, not the ones at the base", async () => {
    const stamp = await published();
    // The private default branch gains a new forbidden pattern after the item's base; the item's branch (and its base) never saw it.
    sh(world.priv, "checkout", "-q", "-B", "main2", world.base);
    put(world.priv, { "rules/ids.txt": IDS.replace("acme-internal-host\n", "acme-internal-host\nacme-new-secret\n") });
    const tipWithRule = commitAll(world.priv, "rules updated on private main");
    sh(world.priv, "checkout", "-q", "fx/run");
    put(world.priv, { "src/d.ts": "export const d = 'acme-new-secret';\n" });
    const head2 = commitAll(world.priv, "fix round");
    sh(world.priv, "push", "-q", "-f", world.privBare, "fx/run", "main2:main");
    const before = branches();
    // Control: the rules as of the base do not know the pattern, so the same change would have been published.
    const { lines } = await runHook(inputFor(head2, { privateBase: world.base, privateDefaultTip: tipWithRule, updateOf: stamp }));
    expect(terminalLine(lines)).toMatchObject({ phase: "refused", code: "scan_refused" });
    expect(branches()).toBe(before);
    const old = await runHook(inputFor(head2, { privateBase: world.base, privateDefaultTip: world.base, updateOf: stamp }));
    expect(terminalLine(old.lines)).toMatchObject({ phase: "updated" });
  }, 60_000);

  it("the input shape accepts updateOf only as a full commit id, and nothing else extra", () => {
    const base = inputFor("a".repeat(40));
    expect(parsePlanePublishInput(JSON.stringify({ ...base, updateOf: "b".repeat(40) }))).toMatchObject({ updateOf: "b".repeat(40) });
    expect(parsePlanePublishInput(JSON.stringify({ ...base, updateOf: "main" }))).toBeUndefined();
    expect(parsePlanePublishInput(JSON.stringify(base))).toMatchObject({ branch: BRANCH });
    expect(parsePlanePublishInput(JSON.stringify({ ...base, extra: 1 }))).toBeUndefined();
  });
});

/**
 * D#6 FIRST-PUBLISH-BASE-DRIFT, on real git: a round before the first publish merged the default branch into the item's branch. For a change on the default branch the hook diffs from the merge
 * base of the head with the default tip, read from the fetched commits, so no round's record is needed and nothing a round merged is part of the change.
 */
describe("a change on the default branch whose branch merged the default branch before it was published", () => {
  let moved: string;
  let merged: string;
  const pubPaths = (): string[] => sh(world.pubBare, "diff", "--name-only", world.publicTip, BRANCH).split("\n").filter(Boolean).sort();

  beforeEach(() => {
    // The item's work, cut at the base.
    const own = runWith({ "src/c.ts": "export const c = 3;\n" });
    // The default branch moves on: a private-only doc, and a public file the public repo gets too.
    sh(world.priv, "checkout", "-q", "main");
    put(world.priv, { "docs/ops/plan.md": "private plan, moved\n", "src/b.ts": "export const b = 20;\n" });
    moved = commitAll(world.priv, "default branch moves on");
    sh(world.priv, "push", "-q", world.privBare, "main");
    const pubWork = path.join(world.root, "pubwork");
    put(pubWork, { "src/b.ts": "export const b = 20;\n" });
    commitAll(pubWork, "public gets b");
    sh(pubWork, "push", "-q", world.pubBare, "main");
    world.publicTip = sh(world.pubBare, "rev-parse", "main");
    // The round: merge the default branch into the item's branch.
    sh(world.priv, "checkout", "-q", "fx/run");
    sh(world.priv, "merge", "-q", "--no-ff", "-m", "Bring fx/run up to date with main", moved);
    merged = sh(world.priv, "rev-parse", "HEAD");
    sh(world.priv, "push", "-q", "-f", world.privBare, "fx/run");
    expect(own).not.toBe(merged);
  });

  it("control: signed with the build's start commit, the default branch's private-only change refuses the publish", async () => {
    const { lines } = await runHook(inputFor(merged, { privateDefaultTip: moved }));
    expect(terminalLine(lines)).toMatchObject({ phase: "refused", code: "private_path_change", refusals: [{ kind: "overlay_path", place: "docs/ops/plan.md" }] });
  }, 60_000);

  it("with the flag, only the item's own paths are published", async () => {
    const { lines } = await runHook(inputFor(merged, { privateDefaultTip: moved, baseIsDefaultMergeBase: true }));
    expect(terminalLine(lines)).toMatchObject({ phase: "pr_opened" });
    expect(pubPaths()).toEqual(["src/c.ts"]);
  }, 60_000);

  it("the default branch moved further since the merge: the base stays at what was merged, and the item's work from before the merge still publishes", async () => {
    sh(world.priv, "checkout", "-q", "main");
    put(world.priv, { "docs/ops/plan.md": "private plan, moved again\n", "src/a.ts": "export const a = 99;\n" });
    const later = commitAll(world.priv, "default branch moves on again");
    sh(world.priv, "push", "-q", world.privBare, "main");
    const { lines } = await runHook(inputFor(merged, { privateDefaultTip: later, baseIsDefaultMergeBase: true }));
    expect(terminalLine(lines)).toMatchObject({ phase: "pr_opened" });
    expect(pubPaths()).toEqual(["src/c.ts"]);
  }, 60_000);

  it("no merge happened: the base is where the branch was cut, whatever the default branch did since", async () => {
    const plain = runWith({ "src/d.ts": "export const d = 1;\n" }, world.base, "fx/plain");
    const { lines } = await runHook(inputFor(plain, { privateDefaultTip: moved, baseIsDefaultMergeBase: true }));
    expect(terminalLine(lines)).toMatchObject({ phase: "pr_opened" });
    expect(pubPaths()).toEqual(["src/d.ts"]);
  }, 60_000);

  it("a head with no history in common with the default branch is refused base_not_on_default, and nothing is built or pushed", async () => {
    sh(world.priv, "checkout", "-q", "--orphan", "fx/orphan");
    sh(world.priv, "rm", "-rf", "-q", "--cached", ".");
    put(world.priv, { "src/o.ts": "export const o = 1;\n" });
    const orphan = commitAll(world.priv, "unrelated history");
    sh(world.priv, "push", "-q", "-f", world.privBare, "fx/orphan");
    const before = branches();
    const { lines } = await runHook(inputFor(orphan, { privateBase: orphan, privateDefaultTip: moved, baseIsDefaultMergeBase: true }));
    expect(terminalLine(lines)).toMatchObject({ phase: "refused", code: "base_not_on_default" });
    expect(branches()).toBe(before);
  }, 60_000);

  it("a recorded start that is not on the default branch (a parent's unmerged tip, the stack link gone) is refused base_not_on_default with the flag, and nothing is pushed", async () => {
    // A parent branch with work the default branch does not have, and a child cut from it.
    sh(world.priv, "checkout", "-q", "-B", "fx/parent", world.base);
    put(world.priv, { "src/p.ts": "export const p = 1;\n" });
    const parentTip = commitAll(world.priv, "parent work");
    sh(world.priv, "checkout", "-q", "-B", "fx/child", parentTip);
    put(world.priv, { "src/c.ts": "export const c = 3;\n" });
    const child = commitAll(world.priv, "child work");
    sh(world.priv, "push", "-q", "-f", world.privBare, "fx/child");
    const before = branches();
    const { lines } = await runHook(inputFor(child, { privateBase: parentTip, privateDefaultTip: moved, baseIsDefaultMergeBase: true }));
    expect(terminalLine(lines)).toMatchObject({ phase: "refused", code: "base_not_on_default" });
    expect(branches()).toBe(before);
  }, 60_000);

  it("the input shape accepts the flag only as true", () => {
    const base = inputFor("a".repeat(40));
    expect(parsePlanePublishInput(JSON.stringify({ ...base, baseIsDefaultMergeBase: true }))).toMatchObject({ baseIsDefaultMergeBase: true });
    expect(parsePlanePublishInput(JSON.stringify({ ...base, baseIsDefaultMergeBase: false }))).toBeUndefined();
    expect(parsePlanePublishInput(JSON.stringify({ ...base, baseIsDefaultMergeBase: "yes" }))).toBeUndefined();
    expect(parsePlanePublishInput(JSON.stringify({ ...base, updateOf: "b".repeat(40), baseIsDefaultMergeBase: true }))).toMatchObject({ updateOf: "b".repeat(40) });
  });
});

/**
 * D#6 FIRST-PUBLISH-BASE-DRIFT, on real git, for a change stacked on a parent branch: the parent's work is on the parent's branch and not on the public repo, so a base older than the parent's merged tip would publish it
 * in the child's change. The hook diffs from the merge base of the head with the parent's branch tip the worker read.
 */
describe("a change stacked on a parent branch whose branch merged the parent's tip before it was published", () => {
  let parentOld: string;
  let parentMerged: string;
  let parentNewer: string;
  let head: string;
  const pubPaths = (): string[] => sh(world.pubBare, "diff", "--name-only", world.publicTip, BRANCH).split("\n").filter(Boolean).sort();

  beforeEach(() => {
    // The parent's branch, with work the public repo does not have.
    sh(world.priv, "checkout", "-q", "-B", "fx/parent", world.base);
    put(world.priv, { "src/p.ts": "export const p = 1;\n" });
    parentOld = commitAll(world.priv, "parent work");
    // The child is cut from it and does its own work.
    sh(world.priv, "checkout", "-q", "-B", "fx/run", parentOld);
    put(world.priv, { "src/c.ts": "export const c = 3;\n" });
    commitAll(world.priv, "child work");
    // The parent moves (more of its work, and a private-only doc); a round before the first publish merges that tip into the child.
    sh(world.priv, "checkout", "-q", "fx/parent");
    put(world.priv, { "src/q.ts": "export const q = 1;\n", "docs/ops/plan.md": "private plan, moved\n" });
    parentMerged = commitAll(world.priv, "parent moves on");
    sh(world.priv, "checkout", "-q", "fx/run");
    sh(world.priv, "merge", "-q", "--no-ff", "-m", "Bring fx/run up to date with fx/parent", parentMerged);
    head = sh(world.priv, "rev-parse", "HEAD");
    // The parent moves further afterwards, and the child never merges that.
    sh(world.priv, "checkout", "-q", "fx/parent");
    put(world.priv, { "src/r.ts": "export const r = 1;\n" });
    parentNewer = commitAll(world.priv, "parent moves again");
    for (const b of ["fx/run", "fx/parent"]) sh(world.priv, "push", "-q", "-f", world.privBare, b);
  });

  it("control: signed with the commit the child was cut at, the parent's merged-in work refuses the publish on its private-only doc", async () => {
    const { lines } = await runHook(inputFor(head, { privateBase: world.base }));
    expect(terminalLine(lines)).toMatchObject({ phase: "refused", code: "private_path_change" });
  }, 60_000);

  it("with the parent's tip, the merge base is the tip the child merged, though the parent moved further: only the child's own path is published", async () => {
    const { lines } = await runHook(inputFor(head, { privateBase: world.base, privateBaseTip: parentNewer }));
    expect(terminalLine(lines)).toMatchObject({ phase: "pr_opened" });
    expect(pubPaths()).toEqual(["src/c.ts"]);
  }, 60_000);

  it("a parent tip with no history in common with the head is refused base_not_on_parent and nothing is pushed", async () => {
    sh(world.priv, "checkout", "-q", "--orphan", "fx/orphan");
    sh(world.priv, "rm", "-rf", "-q", "--cached", ".");
    put(world.priv, { "src/o.ts": "export const o = 1;\n" });
    const orphan = commitAll(world.priv, "unrelated history");
    sh(world.priv, "push", "-q", "-f", world.privBare, "fx/orphan");
    const before = branches();
    const { lines } = await runHook(inputFor(head, { privateBase: world.base, privateBaseTip: orphan }));
    expect(terminalLine(lines)).toMatchObject({ phase: "refused", code: "base_not_on_parent" });
    expect(branches()).toBe(before);
  }, 60_000);

  it("the input shape accepts the parent tip only as a full commit id and never together with the default-branch flag", () => {
    const base = inputFor("a".repeat(40));
    expect(parsePlanePublishInput(JSON.stringify({ ...base, privateBaseTip: "c".repeat(40) }))).toMatchObject({ privateBaseTip: "c".repeat(40) });
    expect(parsePlanePublishInput(JSON.stringify({ ...base, privateBaseTip: "main" }))).toBeUndefined();
    expect(parsePlanePublishInput(JSON.stringify({ ...base, privateBaseTip: "c".repeat(40), baseIsDefaultMergeBase: true }))).toBeUndefined();
  });
});

/**
 * D#6 FIRST-PUBLISH-BASE-DRIFT, on real git: the stacked cases a review found. A parent that was rewound or force-pushed has dropped the commit the child started from; a parent that was squash-merged to the default branch has
 * commits that are not on it; and a change three deep (grandparent, parent, child) still publishes only its own path, as one commit on the public tip.
 */
describe("stacked changes: a rewound parent, a squash-merged parent and a change three deep", () => {
  const pubPaths = (): string[] => sh(world.pubBare, "diff", "--name-only", world.publicTip, BRANCH).split("\n").filter(Boolean).sort();
  const pushAll = (...bs: string[]): void => {
    for (const b of bs) sh(world.priv, "push", "-q", "-f", world.privBare, b);
  };

  it("a parent rewound after the child was cut: the child's start is not in the parent's history, so the publish is refused base_not_on_parent and nothing is pushed", async () => {
    sh(world.priv, "checkout", "-q", "-B", "fx/parent", world.base);
    put(world.priv, { "src/p.ts": "export const p = 1;\n" });
    const parentOld = commitAll(world.priv, "parent work");
    sh(world.priv, "checkout", "-q", "-B", "fx/child", parentOld);
    put(world.priv, { "src/c.ts": "export const c = 3;\n" });
    const child = commitAll(world.priv, "child work");
    // The parent is rewound to the base and given other work: the dropped commit is only in the child's history now.
    sh(world.priv, "checkout", "-q", "fx/parent");
    sh(world.priv, "reset", "-q", "--hard", world.base);
    put(world.priv, { "src/q.ts": "export const q = 1;\n" });
    const parentNew = commitAll(world.priv, "parent starts over");
    pushAll("fx/child", "fx/parent");
    const before = branches();
    const { lines } = await runHook(inputFor(child, { privateBase: parentOld, privateBaseTip: parentNew }));
    expect(terminalLine(lines)).toMatchObject({ phase: "refused", code: "base_not_on_parent" });
    expect(branches()).toBe(before);
  }, 60_000);

  describe("a parent squash-merged to the default branch (its commits are not on it, its content is)", () => {
    let parentTip: string;
    let child: string;
    const treeOf = (rev: string): string[] => sh(world.pubBare, "ls-tree", "-r", "--name-only", rev).split("\n").filter(Boolean).sort();
    const defaultTip = (): string => sh(world.priv, "rev-parse", "main");
    const told = (head: string, base: string, over: Partial<PlanePublishInput> = {}): PlanePublishInput => inputFor(head, { privateBase: base, privateDefaultTip: defaultTip(), baseIsDefaultMergeBase: true, parentMerged: true, ...over });
    /** The squash: one new commit on the default branch with `files`, on the private repository and (with `publicToo`) the public one. */
    const squash = (files: Record<string, string>, publicToo = true): void => {
      sh(world.priv, "checkout", "-q", "main");
      put(world.priv, files);
      commitAll(world.priv, "parent, squashed");
      sh(world.priv, "push", "-q", "-f", world.privBare, "main");
      if (!publicToo) return;
      const pubWork = path.join(world.root, "pubwork");
      put(pubWork, files);
      commitAll(pubWork, "parent, squashed");
      sh(pubWork, "push", "-q", world.pubBare, "main");
      world.publicTip = sh(world.pubBare, "rev-parse", "main");
    };
    beforeEach(() => {
      sh(world.priv, "checkout", "-q", "-B", "fx/parent", world.base);
      put(world.priv, { "src/p.ts": "export const p = 1;\n" });
      parentTip = commitAll(world.priv, "parent work");
      sh(world.priv, "checkout", "-q", "-B", "fx/child", parentTip);
      put(world.priv, { "src/c.ts": "export const c = 3;\n" });
      child = commitAll(world.priv, "child work");
      squash({ "src/p.ts": "export const p = 1;\n" });
      pushAll("fx/child");
    });

    it("control: without being told the parent merged, the child's start is not on the default branch and the publish is refused", async () => {
      const { lines } = await runHook(inputFor(child, { privateBase: parentTip, privateDefaultTip: defaultTip(), baseIsDefaultMergeBase: true }));
      expect(terminalLine(lines)).toMatchObject({ phase: "refused", code: "base_not_on_default" });
    }, 60_000);

    it("told the parent merged, only the child's own path is published and nothing else changes in the public tree", async () => {
      const before = treeOf(world.publicTip);
      const { lines } = await runHook(told(child, parentTip));
      expect(terminalLine(lines)).toMatchObject({ phase: "pr_opened" });
      expect(pubPaths()).toEqual(["src/c.ts"]);
      expect(treeOf(BRANCH)).toEqual([...before, "src/c.ts"].sort());
    }, 60_000);

    it("the parent's path changed on public main since the squash is not the child's change: only the child's path is published", async () => {
      const pubWork = path.join(world.root, "pubwork");
      put(pubWork, { "src/p.ts": "export const p = 2;\n" });
      commitAll(pubWork, "public edits p");
      sh(pubWork, "push", "-q", world.pubBare, "main");
      world.publicTip = sh(world.pubBare, "rev-parse", "main");
      const { lines } = await runHook(told(child, parentTip));
      expect(terminalLine(lines)).toMatchObject({ phase: "pr_opened" });
      expect(pubPaths()).toEqual(["src/c.ts"]);
    }, 60_000);

    it("a parent with no public copy whose private pull request was squash-merged: its path is not in the public repo and is not published", async () => {
      sh(world.priv, "checkout", "-q", "-B", "fx/parent3", world.base);
      put(world.priv, { "src/parent.ts": "export const parent = 1;\n" });
      const parent3 = commitAll(world.priv, "parent work, never published");
      sh(world.priv, "checkout", "-q", "-B", "fx/child3", parent3);
      put(world.priv, { "src/c.ts": "export const c = 4;\n" });
      const child3 = commitAll(world.priv, "child work");
      squash({ "src/parent.ts": "export const parent = 1;\n" }, false);
      pushAll("fx/child3");
      const before = treeOf(world.publicTip);
      const { lines } = await runHook(told(child3, parent3));
      expect(terminalLine(lines)).toMatchObject({ phase: "pr_opened" });
      expect(pubPaths()).toEqual(["src/c.ts"]);
      expect(treeOf(BRANCH)).toEqual([...before, "src/c.ts"].sort());
    }, 60_000);

    it("a parent whose public copy merged at an older head, with the child cut from a newer private tip: the unpublished work is not published", async () => {
      sh(world.priv, "checkout", "-q", "-B", "fx/parent4", world.base);
      put(world.priv, { "src/q.ts": "export const q = 1;\n" });
      commitAll(world.priv, "parent work, published");
      put(world.priv, { "src/unpublished.ts": "export const u = 1;\n" });
      const parent4 = commitAll(world.priv, "parent work after its public copy");
      sh(world.priv, "checkout", "-q", "-B", "fx/child4", parent4);
      put(world.priv, { "src/c.ts": "export const c = 5;\n" });
      const child4 = commitAll(world.priv, "child work");
      pushAll("fx/child4");
      const before = treeOf(world.publicTip);
      const { lines } = await runHook(told(child4, parent4));
      expect(terminalLine(lines)).toMatchObject({ phase: "pr_opened" });
      expect(treeOf(BRANCH)).toEqual([...before, "src/c.ts"].sort());
      expect(treeOf(BRANCH)).not.toContain("src/unpublished.ts");
    }, 60_000);

    describe("a path the parent and the child both changed", () => {
      let shared: string;
      beforeEach(() => {
        sh(world.priv, "checkout", "-q", "-B", "fx/parent5", world.base);
        put(world.priv, { "src/a.ts": "export const a = 2; // the parent's line\n" });
        const parent5 = commitAll(world.priv, "parent changes a");
        sh(world.priv, "checkout", "-q", "-B", "fx/child5", parent5);
        put(world.priv, { "src/a.ts": "export const a = 2; // the parent's line\nexport const a3 = 3;\n", "src/c.ts": "export const c = 6;\n" });
        shared = commitAll(world.priv, "child changes a further");
        pushAll("fx/child5");
        squash({ "src/a.ts": "export const a = 2; // the parent's line\n" }, false);
        sh(world.priv, "branch", "-f", "parent5-tip", parent5);
      });
      const input5 = (): PlanePublishInput => told(shared, sh(world.priv, "rev-parse", "parent5-tip"));

      it("the public repo has the parent's version: the child's whole file goes out", async () => {
        const pubWork = path.join(world.root, "pubwork");
        put(pubWork, { "src/a.ts": "export const a = 2; // the parent's line\n" });
        commitAll(pubWork, "public has the parent's version");
        sh(pubWork, "push", "-q", world.pubBare, "main");
        world.publicTip = sh(world.pubBare, "rev-parse", "main");
        const { lines } = await runHook(input5());
        expect(terminalLine(lines)).toMatchObject({ phase: "pr_opened" });
        expect(pubPaths()).toEqual(["src/a.ts", "src/c.ts"]);
      }, 60_000);

      it("the public repo does not have the parent's version: base_diverged, and nothing is pushed", async () => {
        const before = branches();
        const { lines } = await runHook(input5());
        expect(terminalLine(lines)).toMatchObject({ phase: "refused", code: "base_diverged" });
        expect(branches()).toBe(before);
      }, 60_000);
    });

    describe("what the child itself did is published as it was, with no merge in its range", () => {
      it("a deletion", async () => {
        sh(world.priv, "checkout", "-q", "-B", "fx/childd", parentTip);
        sh(world.priv, "rm", "-q", "src/b.ts");
        const head = commitAll(world.priv, "child deletes b");
        pushAll("fx/childd");
        const { lines } = await runHook(told(head, parentTip));
        expect(terminalLine(lines)).toMatchObject({ phase: "pr_opened" });
        expect(pubPaths()).toEqual(["src/b.ts"]);
        expect(treeOf(BRANCH)).not.toContain("src/b.ts");
      }, 60_000);

      it("a rename: the source disappears and the target appears", async () => {
        sh(world.priv, "checkout", "-q", "-B", "fx/childr", parentTip);
        sh(world.priv, "mv", "src/b.ts", "src/b2.ts");
        const head = commitAll(world.priv, "child renames b");
        pushAll("fx/childr");
        const { lines } = await runHook(told(head, parentTip));
        expect(terminalLine(lines)).toMatchObject({ phase: "pr_opened" });
        expect(sh(world.pubBare, "diff", "--no-renames", "--name-only", world.publicTip, BRANCH).split("\n").sort()).toEqual(["src/b.ts", "src/b2.ts"]);
        expect(treeOf(BRANCH)).toContain("src/b2.ts");
        expect(treeOf(BRANCH)).not.toContain("src/b.ts");
      }, 60_000);

      it("a revert, and a child that only reverts (the change is not 'no change')", async () => {
        // The parent changed a.ts (and the public repo has it); the child puts it back as it was at the build base.
        sh(world.priv, "checkout", "-q", "-B", "fx/parent7", world.base);
        put(world.priv, { "src/a.ts": "export const a = 2;\n" });
        const parent7 = commitAll(world.priv, "parent changes a");
        sh(world.priv, "checkout", "-q", "-B", "fx/child7", parent7);
        put(world.priv, { "src/a.ts": "export const a = 1;\n" });
        const head = commitAll(world.priv, "child reverts a");
        pushAll("fx/child7");
        squash({ "src/a.ts": "export const a = 2;\n" });
        const { lines } = await runHook(told(head, parent7));
        expect(terminalLine(lines)).toMatchObject({ phase: "pr_opened" });
        expect(pubPaths()).toEqual(["src/a.ts"]);
        expect(sh(world.pubBare, "show", `${BRANCH}:src/a.ts`)).toBe("export const a = 1;");
      }, 60_000);
    });

    describe("a merge commit between the recorded start and the head is refused merge_in_change, with nothing pushed", () => {
      it("a round that merged the default branch into the child", async () => {
        sh(world.priv, "checkout", "-q", "main");
        put(world.priv, { "src/m.ts": "export const m = 1; // a private line on the default branch\n" });
        commitAll(world.priv, "default branch moves");
        sh(world.priv, "push", "-q", "-f", world.privBare, "main");
        sh(world.priv, "checkout", "-q", "fx/child");
        sh(world.priv, "merge", "-q", "--no-ff", "-m", "Bring fx/child up to date with main", "main");
        const head = sh(world.priv, "rev-parse", "HEAD");
        pushAll("fx/child");
        const before = branches();
        const { lines } = await runHook(told(head, parentTip));
        expect(terminalLine(lines)).toMatchObject({ phase: "refused", code: "merge_in_change" });
        expect(branches()).toBe(before);
      }, 60_000);

      it("a round that merged a newer tip of the parent", async () => {
        sh(world.priv, "checkout", "-q", "fx/parent");
        put(world.priv, { "src/later.ts": "export const later = 1;\n" });
        commitAll(world.priv, "parent moves on");
        sh(world.priv, "checkout", "-q", "fx/child");
        sh(world.priv, "merge", "-q", "--no-ff", "-m", "Bring fx/child up to date with fx/parent", "fx/parent");
        const head = sh(world.priv, "rev-parse", "HEAD");
        pushAll("fx/child");
        const before = branches();
        const { lines } = await runHook(told(head, parentTip));
        expect(terminalLine(lines)).toMatchObject({ phase: "refused", code: "merge_in_change" });
        expect(branches()).toBe(before);
      }, 60_000);

      it("a merge the agent made itself", async () => {
        sh(world.priv, "checkout", "-q", "-B", "side", world.base);
        put(world.priv, { "src/side.ts": "export const side = 1;\n" });
        commitAll(world.priv, "side work");
        sh(world.priv, "checkout", "-q", "fx/child");
        sh(world.priv, "merge", "-q", "--no-ff", "-m", "merge side", "side");
        const head = sh(world.priv, "rev-parse", "HEAD");
        pushAll("fx/child");
        const before = branches();
        const { lines } = await runHook(told(head, parentTip));
        expect(terminalLine(lines)).toMatchObject({ phase: "refused", code: "merge_in_change" });
        expect(branches()).toBe(before);
      }, 60_000);
    });

    it("a parent that changed a rule file still matters: the rule-file check ranges from where the parent left the default branch, so the change is refused", async () => {
      sh(world.priv, "checkout", "-q", "-B", "fx/parent8", world.base);
      put(world.priv, { "rules/ids.txt": EDITED_IDS });
      const parent8 = commitAll(world.priv, "parent edits the identifier rules");
      sh(world.priv, "checkout", "-q", "-B", "fx/child8", parent8);
      put(world.priv, { "src/d.ts": "export const d = 1;\n" });
      const child8 = commitAll(world.priv, "child work");
      pushAll("fx/child8");
      const before = branches();
      const { lines } = await runHook(told(child8, parent8));
      expect(terminalLine(lines)).toMatchObject({ phase: "refused", code: "scan_refused", refusals: [{ kind: "rule_file_changed" }] });
      expect(branches()).toBe(before);
    }, 60_000);

    it("a true-merge parent (its commits are on the default branch) uses the ordinary merge-base path: only the child's path", async () => {
      sh(world.priv, "checkout", "-q", "-B", "fx/parent9", world.base);
      put(world.priv, { "src/p9.ts": "export const p9 = 1;\n" });
      const parent9 = commitAll(world.priv, "parent work");
      sh(world.priv, "checkout", "-q", "-B", "fx/child9", parent9);
      put(world.priv, { "src/c.ts": "export const c = 9;\n" });
      const child9 = commitAll(world.priv, "child work");
      sh(world.priv, "checkout", "-q", "main");
      sh(world.priv, "merge", "-q", "--no-ff", "-m", "merge the parent", "fx/parent9");
      sh(world.priv, "push", "-q", "-f", world.privBare, "main");
      pushAll("fx/child9");
      const pubWork = path.join(world.root, "pubwork");
      put(pubWork, { "src/p9.ts": "export const p9 = 1;\n" });
      commitAll(pubWork, "parent, merged");
      sh(pubWork, "push", "-q", world.pubBare, "main");
      world.publicTip = sh(world.pubBare, "rev-parse", "main");
      const { lines } = await runHook(told(child9, parent9));
      expect(terminalLine(lines)).toMatchObject({ phase: "pr_opened" });
      expect(pubPaths()).toEqual(["src/c.ts"]);
    }, 60_000);
  });

  it("three deep: the child publishes only its own path, as one commit whose parent is the public tip", async () => {
    sh(world.priv, "checkout", "-q", "-B", "fx/gp", world.base);
    put(world.priv, { "src/g.ts": "export const g = 1;\n" });
    const gp = commitAll(world.priv, "grandparent work");
    sh(world.priv, "checkout", "-q", "-B", "fx/parent", gp);
    put(world.priv, { "src/p.ts": "export const p = 1;\n" });
    commitAll(world.priv, "parent work");
    sh(world.priv, "checkout", "-q", "-B", "fx/child", "fx/parent");
    put(world.priv, { "src/c.ts": "export const c = 3;\n" });
    commitAll(world.priv, "child work");
    // The grandparent and the parent move; a round before the first publish merges the parent's tip into the child.
    sh(world.priv, "checkout", "-q", "fx/gp");
    put(world.priv, { "src/g2.ts": "export const g2 = 1;\n", "docs/ops/plan.md": "private plan, moved\n" });
    commitAll(world.priv, "grandparent moves");
    sh(world.priv, "checkout", "-q", "fx/parent");
    sh(world.priv, "merge", "-q", "--no-ff", "-m", "parent takes the grandparent's move", "fx/gp");
    const parentTip = sh(world.priv, "rev-parse", "HEAD");
    sh(world.priv, "checkout", "-q", "fx/child");
    sh(world.priv, "merge", "-q", "--no-ff", "-m", "child takes the parent's tip", parentTip);
    const child = sh(world.priv, "rev-parse", "HEAD");
    pushAll("fx/child", "fx/parent");
    const { lines } = await runHook(inputFor(child, { privateBase: gp, privateBaseTip: parentTip }));
    expect(terminalLine(lines)).toMatchObject({ phase: "pr_opened" });
    expect(pubPaths()).toEqual(["src/c.ts"]);
    expect(sh(world.pubBare, "rev-parse", `${BRANCH}^`)).toBe(world.publicTip);
  }, 60_000);

  it("the input shape: parentMerged only as true and only with the default-branch flag", () => {
    const base = inputFor("a".repeat(40));
    expect(parsePlanePublishInput(JSON.stringify({ ...base, baseIsDefaultMergeBase: true, parentMerged: true }))).toMatchObject({ parentMerged: true });
    expect(parsePlanePublishInput(JSON.stringify({ ...base, parentMerged: true }))).toBeUndefined();
    expect(parsePlanePublishInput(JSON.stringify({ ...base, baseIsDefaultMergeBase: true, parentMerged: false }))).toBeUndefined();
    expect(parsePlanePublishInput(JSON.stringify({ ...base, privateBaseTip: "c".repeat(40), parentMerged: true }))).toBeUndefined();
  });
});


/**
 * A piece that merged its parent's branch (the platform does so before every fix round) and whose parent was then squash-merged. Its recorded start is not on the default branch and merge commits lie after it: what it publishes is
 * its own change only, and only when the parent's last published head, from the platform's record, shows each merge brought in nothing else.
 */
describe("a stacked piece that merged its parent's branch, published after the parent's squash merge", () => {
  let start: string;
  let parentFinal: string;
  const PARENT_FILES = { "src/p.ts": "export const p = 1;\n", "src/q.ts": "export const q = 1;\n", "src/r.ts": "export const r = 1;\n" };
  const on = (branch: string): void => void sh(world.priv, "checkout", "-q", branch);
  const branchAt = (branch: string, from: string): void => void sh(world.priv, "checkout", "-q", "-B", branch, from);
  const work = (files: Record<string, string>, message: string): string => {
    put(world.priv, files);
    return commitAll(world.priv, message);
  };
  const merge = (ref: string): string => {
    sh(world.priv, "merge", "-q", "--no-ff", "-m", `merge ${ref}`, ref);
    return sh(world.priv, "rev-parse", "HEAD");
  };
  const push = (...bs: string[]): void => {
    for (const b of bs) sh(world.priv, "push", "-q", "-f", world.privBare, b);
  };
  /** The squash merge: one commit on both default branches. `publicFiles` differs when the public pull request was corrected by hand. */
  const squash = (files: Record<string, string>, publicFiles: Record<string, string> = files): void => {
    on("main");
    work(files, "parent, squashed");
    push("main");
    const pubWork = path.join(world.root, "pubwork");
    put(pubWork, publicFiles);
    commitAll(pubWork, "parent, squashed (public)");
    sh(pubWork, "push", "-q", world.pubBare, "main");
  };
  const publish = async (head: string, final: string | null = parentFinal, begun: string = start) => {
    const mainTip = sh(world.priv, "rev-parse", "main");
    const publicTip = sh(world.pubBare, "rev-parse", "main");
    const before = branches();
    const { lines } = await runHook(inputFor(head, { privateBase: begun, privateDefaultTip: mainTip, baseIsDefaultMergeBase: true, parentMerged: true, ...(final === null ? {} : { parentFinalHead: final }) }));
    const line = terminalLine(lines)!;
    if (line.phase !== "pr_opened") expect(branches()).toBe(before);
    return { line, paths: () => sh(world.pubBare, "diff", "--name-only", publicTip, BRANCH).split("\n").filter(Boolean).sort() };
  };

  /** fx/child: cut from the parent, its own work, two merges of the parent's tip, more work. */
  beforeEach(() => {
    branchAt("fx/parent", world.base);
    start = work({ "src/p.ts": PARENT_FILES["src/p.ts"] }, "parent work");
    branchAt("fx/child", start);
    work({ "src/c.ts": "export const c = 3;\n" }, "child work");
    on("fx/parent");
    work({ "src/q.ts": PARENT_FILES["src/q.ts"], "docs/ops/plan.md": "private plan, moved\n" }, "parent moves");
    on("fx/child");
    merge("fx/parent");
    on("fx/parent");
    parentFinal = work({ "src/r.ts": PARENT_FILES["src/r.ts"] }, "parent moves again");
    on("fx/child");
    merge("fx/parent");
    work({ "src/c2.ts": "export const c2 = 2;\n" }, "child fix");
    push("fx/child", "fx/parent");
  });
  const head = (): string => sh(world.priv, "rev-parse", "fx/child");

  it("publishes only the piece's own files", async () => {
    squash(PARENT_FILES);
    const { line, paths } = await publish(head());
    expect(line).toMatchObject({ phase: "pr_opened" });
    expect(paths()).toEqual(["src/c.ts", "src/c2.ts"]);
  }, 60_000);

  it("the parent moved after the last merge: still only the piece's own files, and the parent's newer work stays", async () => {
    on("fx/parent");
    const newer = work({ "src/s.ts": "export const s = 1;\n" }, "parent, after the last merge");
    push("fx/parent");
    squash({ ...PARENT_FILES, "src/s.ts": "export const s = 1;\n" });
    const { line, paths } = await publish(head(), newer);
    expect(line).toMatchObject({ phase: "pr_opened" });
    expect(paths()).toEqual(["src/c.ts", "src/c2.ts"]);
  }, 60_000);

  it("the default branch was merged into the piece as well, with a private-only change on it: only the piece's own files", async () => {
    squash(PARENT_FILES);
    work({ "docs/ops/other.md": "private, on the default branch\n" }, "default branch moves, privately");
    push("main");
    on("fx/child");
    merge("main");
    push("fx/child");
    const { line, paths } = await publish(head());
    expect(line).toMatchObject({ phase: "pr_opened" });
    expect(paths()).toEqual(["src/c.ts", "src/c2.ts"]);
  }, 60_000);

  it("a grandparent's work that came in through the parent is the parent's", async () => {
    branchAt("fx/grand", world.base);
    work({ "src/g.ts": "export const g = 1;\n" }, "grandparent");
    on("fx/parent");
    merge("fx/grand");
    const withGrand = sh(world.priv, "rev-parse", "HEAD");
    on("fx/child");
    merge("fx/parent");
    push("fx/child", "fx/parent");
    squash({ ...PARENT_FILES, "src/g.ts": "export const g = 1;\n" });
    const { line, paths } = await publish(head(), withGrand);
    expect(line).toMatchObject({ phase: "pr_opened" });
    expect(paths()).toEqual(["src/c.ts", "src/c2.ts"]);
  }, 60_000);

  it("the public pull request was corrected by hand in a file the piece does not touch: the correction stays", async () => {
    squash(PARENT_FILES, { ...PARENT_FILES, "src/q.ts": "export const q = 2; // corrected in public\n" });
    const { line, paths } = await publish(head());
    expect(line).toMatchObject({ phase: "pr_opened" });
    expect(paths()).toEqual(["src/c.ts", "src/c2.ts"]);
    expect(sh(world.pubBare, "show", `${BRANCH}:src/q.ts`)).toBe("export const q = 2; // corrected in public");
  }, 60_000);

  it("the public pull request was corrected by hand in a file the piece changes: refused, never overwritten", async () => {
    work({ "src/q.ts": "export const q = 1;\nexport const mine = 1;\n" }, "child changes the parent's file");
    push("fx/child");
    squash(PARENT_FILES, { ...PARENT_FILES, "src/q.ts": "export const q = 2; // corrected in public\n" });
    expect((await publish(head())).line).toMatchObject({ phase: "refused", code: "base_diverged" });
  }, 60_000);

  describe("a file the parent renamed and the piece edited", () => {
    const body = (last: string): string => `${Array.from({ length: 12 }, (_, n) => `export const v${n} = ${n};`).join("\n")}\n${last}\n`;
    let begun: string;
    let final: string;
    beforeEach(() => {
      branchAt("fx/parent", world.base);
      begun = work({ "src/old.ts": body("// parent") }, "parent work");
      branchAt("fx/child", begun);
      work({ "src/old.ts": body("// the piece's line") }, "child edits the parent's file");
      on("fx/parent");
      sh(world.priv, "mv", "src/old.ts", "src/moved.ts");
      sh(world.priv, "commit", "-q", "-m", "parent renames it");
      final = sh(world.priv, "rev-parse", "HEAD");
      on("fx/child");
    });
    const landed = (): void => {
      push("fx/child", "fx/parent");
      squash({ "src/moved.ts": body("// parent") });
    };

    it("the clean merge git makes, following the rename, is accepted and publishes the piece's edit at the new name", async () => {
      merge("fx/parent");
      landed();
      const { line, paths } = await publish(head(), final, begun);
      expect(line).toMatchObject({ phase: "pr_opened" });
      expect(paths()).toEqual(["src/moved.ts"]);
      expect(sh(world.pubBare, "show", `${BRANCH}:src/moved.ts`)).toBe(body("// the piece's line").trimEnd());
    }, 60_000);

    it("the same merge with the piece's edit taken out by hand is still refused", async () => {
      sh(world.priv, "merge", "-q", "--no-ff", "--no-commit", "fx/parent");
      work({ "src/moved.ts": body("// parent") }, "merge, edited by hand");
      landed();
      expect((await publish(head(), final, begun)).line).toMatchObject({ phase: "refused", code: "merge_in_change" });
    }, 60_000);
  });

  it("a merge made the other way round, on top of unrelated work with the parent's tip second, is refused: that work is not published as the piece's", async () => {
    branchAt("fx/child", world.base);
    work({ "src/unrelated.ts": "export const unmerged = 1;\n" }, "unrelated, never merged");
    merge("fx/parent");
    work({ "src/c.ts": "export const c = 3;\n" }, "a round's commit");
    push("fx/child");
    squash(PARENT_FILES);
    expect((await publish(head())).line).toMatchObject({ phase: "refused", code: "merge_in_change" });
  }, 60_000);

  it("the platform's merge onto a piece with no commit of its own yet, then a round's commit, is accepted", async () => {
    branchAt("fx/child", start);
    merge("fx/parent");
    work({ "src/c.ts": "export const c = 3;\n" }, "a round's commit");
    push("fx/child");
    squash(PARENT_FILES);
    const { line, paths } = await publish(head());
    expect(line).toMatchObject({ phase: "pr_opened" });
    expect(paths()).toEqual(["src/c.ts"]);
  }, 60_000);

  describe("refused merge_in_change, with nothing pushed", () => {
    const refused = async (final: string | null = parentFinal): Promise<void> => {
      squash(PARENT_FILES);
      expect((await publish(head(), final)).line).toMatchObject({ phase: "refused", code: "merge_in_change" });
    };

    it("a merge of a branch that is neither the parent's nor the default", async () => {
      branchAt("side", world.base);
      work({ "src/side.ts": "export const side = 1;\n" }, "someone else's work");
      on("fx/child");
      merge("side");
      push("fx/child");
      await refused();
    }, 60_000);

    it("a merge of the parent with something added by hand in the merge commit", async () => {
      on("fx/parent");
      const later = work({ "src/s.ts": "export const s = 1;\n" }, "parent again");
      on("fx/child");
      sh(world.priv, "merge", "-q", "--no-ff", "--no-commit", "fx/parent");
      work({ "src/slipped.ts": "export const slipped = 1;\n" }, "merge with more in it");
      push("fx/child", "fx/parent");
      await refused(later);
    }, 60_000);

    it("a conflict resolved by hand that drops the parent's change", async () => {
      on("fx/parent");
      const later = work({ "src/c.ts": "export const c = 'parent';\n" }, "parent takes the same file");
      on("fx/child");
      sh(world.priv, "merge", "-q", "--no-ff", "-s", "ours", "-m", "keep ours", "fx/parent");
      push("fx/child", "fx/parent");
      await refused(later);
    }, 60_000);

    it("an octopus merge", async () => {
      branchAt("side", world.base);
      work({ "src/side.ts": "export const side = 1;\n" }, "someone else's work");
      on("fx/parent");
      const later = work({ "src/s.ts": "export const s = 1;\n" }, "parent again");
      on("fx/child");
      sh(world.priv, "merge", "-q", "--no-ff", "-m", "octopus", "fx/parent", "side");
      push("fx/child", "fx/parent");
      await refused(later);
    }, 60_000);

    it("a parent whose record is from before the commits the piece merged (rewound since)", async () => {
      await refused(start);
    }, 60_000);

    it("no record of the parent's head at all", async () => {
      await refused(null);
    }, 60_000);
  });

  it("a parent rewound past the piece's recorded start is refused base_not_on_parent", async () => {
    squash(PARENT_FILES);
    expect((await publish(head(), world.base)).line).toMatchObject({ phase: "refused", code: "base_not_on_parent" });
  }, 60_000);

  it("a parent head that cannot be fetched refuses with a code that can be tried again", async () => {
    squash(PARENT_FILES);
    expect((await publish(head(), "d".repeat(40))).line).toMatchObject({ phase: "refused", code: "private_read_failed", failure_class: "not_found" });
  }, 60_000);

  it("the input shape: the parent's final head only as a full commit id and only with parentMerged", () => {
    const base = inputFor("a".repeat(40));
    const merged = { ...base, baseIsDefaultMergeBase: true, parentMerged: true };
    expect(parsePlanePublishInput(JSON.stringify({ ...merged, parentFinalHead: "c".repeat(40) }))).toMatchObject({ parentFinalHead: "c".repeat(40) });
    expect(parsePlanePublishInput(JSON.stringify({ ...merged, parentFinalHead: "fx/parent" }))).toBeUndefined();
    expect(parsePlanePublishInput(JSON.stringify({ ...base, parentFinalHead: "c".repeat(40) }))).toBeUndefined();
  });
});

/**
 * The restack round's merge commit R: parents [the piece's head, the default branch], the tree the piece's own changes (measured from the parent head it holds) laid on the
 * default branch. The case is a piece whose parent was corrected on the public side before it merged, so the piece holds an older version of files both of them changed.
 */
describe("a stacked piece restacked onto the default branch after its parent merged", () => {
  const lines = (first: string, last: string): string => `${first}\n\n\n\n\n\n\n\n${last}\n`;
  const PARENT_V1 = lines("export const q = 1;", "export const tail = 0;");
  const MERGED = lines("export const q = 1; // corrected in review", "export const tail = 0;");
  let start: string;
  let parentFinal: string;
  const on = (branch: string): void => void sh(world.priv, "checkout", "-q", branch);
  const work = (files: Record<string, string>, message: string): string => {
    put(world.priv, files);
    return commitAll(world.priv, message);
  };
  const push = (...bs: string[]): void => {
    for (const b of bs) sh(world.priv, "push", "-q", "-f", world.privBare, b);
  };
  const landed = (files: Record<string, string>): void => {
    on("main");
    work(files, "parent, squashed, with the correction");
    push("main");
    const pubWork = path.join(world.root, "pubwork");
    put(pubWork, files);
    commitAll(pubWork, "parent, squashed (public)");
    sh(pubWork, "push", "-q", world.pubBare, "main");
  };
  const child = (files: Record<string, string>): void => {
    sh(world.priv, "checkout", "-q", "-B", "fx/child", parentFinal);
    work(files, "child work");
  };
  /** The shell block the restack round is given. `resolve` is what a person or an agent does to the conflicted files before amending. */
  const restack = (resolve?: Record<string, string>, extra?: Record<string, string>): string => {
    push("fx/parent");
    on("fx/child");
    sh(world.priv, "config", "remote.origin.url", world.privBare);
    execFileSync("bash", ["-c", restackScript(parentFinal, sh(world.priv, "rev-parse", "main"))], { cwd: world.priv, env: agentEnv(), stdio: "pipe" });
    if (resolve !== undefined || extra !== undefined) {
      put(world.priv, { ...resolve, ...extra });
      sh(world.priv, "add", "-A");
      sh(world.priv, "commit", "-q", "--amend", "--no-edit");
    }
    return sh(world.priv, "rev-parse", "HEAD");
  };
  // A UTF-8 locale, as the sandbox may have: the block must read bytes whatever it is.
  const agentEnv = (): NodeJS.ProcessEnv => ({ ...cleanEnv(), LC_ALL: "C.UTF-8", GIT_AUTHOR_NAME: "Agent", GIT_AUTHOR_EMAIL: "a@example.test", GIT_COMMITTER_NAME: "Agent", GIT_COMMITTER_EMAIL: "a@example.test" });
  /** Other people's work lands on both default branches; null deletes a file. */
  const mainMoves = (files: Record<string, string | Buffer | null>, message: string): void => {
    const pubWork = path.join(world.root, "pubwork");
    on("main");
    for (const [dir, push_] of [[world.priv, () => push("main")], [pubWork, () => sh(pubWork, "push", "-q", world.pubBare, "main")]] as const) {
      for (const [file, content] of Object.entries(files)) if (content === null) sh(dir, "rm", "-q", file);
      put(dir, Object.fromEntries(Object.entries(files).filter((e): e is [string, string | Buffer] => e[1] !== null)));
      commitAll(dir, message);
      push_();
    }
  };
  const publish = async () => {
    push("fx/child", "fx/parent");
    const mainTip = sh(world.priv, "rev-parse", "main");
    const publicTip = sh(world.pubBare, "rev-parse", "main");
    const before = branches();
    const { lines: out } = await runHook(inputFor(sh(world.priv, "rev-parse", "fx/child"), { privateBase: start, privateDefaultTip: mainTip, baseIsDefaultMergeBase: true, parentMerged: true, parentFinalHead: parentFinal }));
    const line = terminalLine(out)!;
    if (line.phase !== "pr_opened") expect(branches()).toBe(before);
    return { line, paths: () => sh(world.pubBare, "diff", "--name-only", publicTip, BRANCH).split("\n").filter(Boolean).sort(), at: (file: string) => sh(world.pubBare, "show", `${BRANCH}:${file}`) };
  };

  beforeEach(() => {
    sh(world.priv, "checkout", "-q", "-B", "fx/parent", world.base);
    start = work({ "src/q.ts": PARENT_V1 }, "parent work");
    parentFinal = start;
    child({ "src/q.ts": lines("export const q = 1;", "export const tail = 2;"), "src/c.ts": "export const c = 3;\n" });
  });

  it("as it stands the piece cannot be published: the public side holds a file differently from the piece's base", async () => {
    landed({ "src/q.ts": MERGED });
    expect((await publish()).line).toMatchObject({ phase: "refused", code: "base_diverged" });
  }, 60_000);

  it("a clean restack publishes only the piece's own changes, on top of the correction", async () => {
    landed({ "src/q.ts": MERGED });
    restack();
    const { line, paths, at } = await publish();
    expect(line).toMatchObject({ phase: "pr_opened" });
    expect(paths()).toEqual(["src/c.ts", "src/q.ts"]);
    expect(at("src/q.ts")).toBe(lines("export const q = 1; // corrected in review", "export const tail = 2;").trim());
  }, 60_000);

  it("a restack whose conflict was resolved in the conflicted file is accepted", async () => {
    child({ "src/q.ts": lines("export const q = 2;", "export const tail = 0;") });
    landed({ "src/q.ts": MERGED });
    restack({ "src/q.ts": lines("export const q = 2; // corrected in review", "export const tail = 0;") });
    const { line, paths } = await publish();
    expect(line).toMatchObject({ phase: "pr_opened" });
    expect(paths()).toEqual(["src/q.ts"]);
  }, 60_000);

  it("a conflict left in the file with its markers is refused", async () => {
    child({ "src/q.ts": lines("export const q = 2;", "export const tail = 0;") });
    landed({ "src/q.ts": MERGED });
    restack();
    expect((await publish()).line).toMatchObject({ phase: "refused", code: "merge_in_change" });
  }, 60_000);

  it("a hand edit outside the conflicted files, smuggled into the restack, is refused", async () => {
    child({ "src/q.ts": lines("export const q = 2;", "export const tail = 0;") });
    landed({ "src/q.ts": MERGED });
    restack({ "src/q.ts": lines("export const q = 2;", "export const tail = 0;") }, { "src/a.ts": "export const a = 'smuggled';\n" });
    expect((await publish()).line).toMatchObject({ phase: "refused", code: "merge_in_change" });
  }, 60_000);

  it("a hand edit in a clean restack is refused", async () => {
    landed({ "src/q.ts": MERGED });
    restack(undefined, { "src/a.ts": "export const a = 'smuggled';\n" });
    expect((await publish()).line).toMatchObject({ phase: "refused", code: "merge_in_change" });
  }, 60_000);

  it("the old parent branch merged in after the restack is refused", async () => {
    landed({ "src/q.ts": MERGED });
    restack();
    on("fx/parent");
    parentFinal = work({ "src/s.ts": "export const s = 1;\n" }, "parent, later");
    on("fx/child");
    sh(world.priv, "merge", "-q", "--no-ff", "-m", "merge the old parent", "fx/parent");
    expect((await publish()).line).toMatchObject({ phase: "refused", code: "merge_in_change" });
  }, 60_000);

  it("work after the restack, and a later merge of the default branch, still publish", async () => {
    landed({ "src/q.ts": MERGED });
    restack();
    work({ "src/c2.ts": "export const c2 = 2;\n" }, "child fix after the restack");
    on("main");
    work({ "docs/ops/plan.md": "private, later\n" }, "default branch moves, privately");
    push("main");
    on("fx/child");
    sh(world.priv, "merge", "-q", "--no-ff", "-m", "merge main", "main");
    const { line, paths } = await publish();
    expect(line).toMatchObject({ phase: "pr_opened" });
    expect(paths()).toEqual(["src/c.ts", "src/c2.ts", "src/q.ts"]);
  }, 60_000);

  it("a piece stacked on the restacked one, which took it in, still publishes only its own file while that one is open", async () => {
    landed({ "src/q.ts": MERGED });
    const restacked = restack();
    sh(world.priv, "checkout", "-q", "-B", "fx/grandchild", `${restacked}~1`);
    const begun = sh(world.priv, "rev-parse", "HEAD");
    work({ "src/g.ts": "export const g = 1;\n" }, "grandchild work");
    sh(world.priv, "merge", "-q", "--no-ff", "-m", "merge the parent piece", "fx/child");
    push("fx/child", "fx/grandchild");
    const mainTip = sh(world.priv, "rev-parse", "main");
    const publicTip = sh(world.pubBare, "rev-parse", "main");
    const { lines: out } = await runHook(inputFor(sh(world.priv, "rev-parse", "fx/grandchild"), { privateBase: begun, privateDefaultTip: mainTip, privateBaseTip: restacked }));
    expect(terminalLine(out)).toMatchObject({ phase: "pr_opened" });
    expect(sh(world.pubBare, "diff", "--name-only", publicTip, BRANCH).split("\n")).toEqual(["src/g.ts"]);
  }, 60_000);

  // After a restack the next move of main is taken in by an ordinary merge: a second restack over a corrected parent cannot be told apart from the piece's own work, so it is refused.
  const mergeMain = (extra?: Record<string, string>): void => {
    push("main");
    on("fx/child");
    sh(world.priv, "merge", "-q", "--no-ff", "-m", "ordinary merge of main", "main");
    if (extra !== undefined) {
      put(world.priv, extra);
      sh(world.priv, "add", "-A");
      sh(world.priv, "commit", "-q", "--amend", "--no-edit");
    }
  };

  it("after a restack, an ordinary merge leaves deleted what main deleted and keeps a line main reverted", async () => {
    landed({ "src/q.ts": MERGED, "src/other.ts": "export const other = 1;\n", "src/shared.ts": "export const s = 'broken';\n" });
    restack();
    mainMoves({ "src/other.ts": null, "src/shared.ts": "export const s = 'good';\n" }, "someone removes one file and reverts another");
    mergeMain();
    const { line, paths, at } = await publish();
    expect(line).toMatchObject({ phase: "pr_opened" });
    expect(paths()).toEqual(["src/c.ts", "src/q.ts"]);
    expect(at("src/shared.ts")).toBe("export const s = 'good';");
  }, 60_000);

  it("a second restack after main moved stops and commits nothing", () => {
    landed({ "src/q.ts": MERGED });
    const first = restack();
    mainMoves({ "src/other.ts": "export const other = 1;\n" }, "main moves on");
    expect(() => restack()).toThrow(/Command failed/);
    expect(sh(world.priv, "rev-parse", "HEAD")).toBe(first);
  }, 60_000);

  it("a file only main changed cannot be hand edited in the merge that follows a restack", async () => {
    landed({ "src/q.ts": MERGED, "src/shared.ts": "export const s = 'one';\n" });
    restack();
    mainMoves({ "src/shared.ts": "export const s = 'two';\n" }, "someone changes it again");
    mergeMain({ "src/shared.ts": "export const s = 'smuggled';\n" });
    expect((await publish()).line).toMatchObject({ phase: "refused", code: "merge_in_change" });
  }, 60_000);

  const body = (one: string, five: string, nine: string): string => [one, "2", "3", "4", five, "6", "7", "8", nine].join("\n") + "\n";
  /** The piece holds the parent's first version of `s.txt` (line 1 "UNSAFE") and has merged main, where other work changed line 9 of the same file, before the parent was there. */
  const sharedNames = (): void => {
    mainMoves({ "src/s.txt": body("safe", "5", "9") }, "s.txt exists before the parent");
    sh(world.priv, "checkout", "-q", "-B", "fx/parent", "main");
    start = work({ "src/s.txt": body("UNSAFE", "5", "9") }, "parent, first version");
    parentFinal = start;
    child({ "src/c.ts": "export const c = 3;\n" });
    on("fx/parent");
    parentFinal = work({ "src/p2.ts": "export const p2 = 1;\n" }, "parent, second version");
    mainMoves({ "src/s.txt": body("safe", "5", "9 other") }, "other work in the same file");
    mergeMain();
  };
  const dropped = (): void => mainMoves({ "src/s.txt": body("safe", "5 parent", "9 other"), "src/p2.ts": "export const p2 = 1;\n" }, "parent merged, UNSAFE dropped in review");
  const reverted = (): void => {
    mainMoves({ "src/s.txt": body("UNSAFE", "5", "9 other"), "src/p2.ts": "export const p2 = 1;\n" }, "parent merged as it was");
    mainMoves({ "src/s.txt": body("safe", "5", "9 other") }, "somebody reverts UNSAFE");
  };

  it.each([["the parent's review dropped a line", dropped], ["somebody reverted it after the merge", reverted]])("main changed the parent's files for another reason and then %s: the restack does not bring the line back", async (_l, merge) => {
    sharedNames();
    merge();
    restack();
    const { line, paths, at } = await publish();
    expect(line).toMatchObject({ phase: "pr_opened" });
    expect(paths()).toEqual(["src/c.ts"]);
    expect(at("src/s.txt")).toMatch(/^safe\n/);
  }, 60_000);

  const runner = async (args: string[], env?: Record<string, string>, raw?: "utf8" | "latin1"): Promise<string> => {
    const out = execFileSync("git", args, { cwd: world.priv, env: { ...cleanEnv(), ...env }, stdio: "pipe" });
    return raw === undefined ? out.toString().trim() : out.toString(raw);
  };
  const who = { GIT_AUTHOR_NAME: "A", GIT_AUTHOR_EMAIL: "a@example.test", GIT_COMMITTER_NAME: "A", GIT_COMMITTER_EMAIL: "a@example.test" };
  /** A restack commit made by hand, measured from `base`. */
  const byHand = (base: string): void => {
    on("fx/child");
    const [ontoSide, headSide] = restackSides("HEAD", "main", base);
    const tree = sh(world.priv, "merge-tree", "--write-tree", "--no-messages", sh(world.priv, ...ontoSide), sh(world.priv, ...headSide)).split("\n")[0]!;
    sh(world.priv, "merge", "-q", "--ff-only", sh(world.priv, "commit-tree", tree, "-p", "HEAD", "-p", "main", "-m", "by hand"));
  };

  it("the parent's work and newer main work that conflict: no base, so a restack made from the parent commit alone is refused by the hook", async () => {
    on("fx/parent");
    parentFinal = work({ "src/p2.ts": "export const p2 = 1;\n" }, "parent work, second file");
    child({ "src/c.ts": "export const c = 3;\n" });
    mainMoves({ "src/q.ts": lines("export const q = 7;", "export const tail = 0;") }, "someone else writes the parent's line first");
    on("fx/child");
    sh(world.priv, "merge", "-q", "--no-ff", "-X", "ours", "-m", "merge main", "main");
    landed({ "src/p2.ts": "export const p2 = 2;\n" });
    push("fx/parent");
    expect(await restackBase(runner, "fx/child", "main", parentFinal, who)).toBeNull();
    byHand(parentFinal);
    expect((await publish()).line).toMatchObject({ phase: "refused", code: "merge_in_change" });
  }, 60_000);

  it("several possible bases with main: the block stops, and the hook refuses a restack made anyway", async () => {
    mainMoves({ "src/base.txt": "0\n" }, "base");
    const pubWork = path.join(world.root, "pubwork");
    // Two commits side by side, both in main; the piece merges them one by one, so neither is the only newest one it shares with main.
    for (const dir of [world.priv, pubWork]) {
      sh(dir, "checkout", "-q", "-B", "side", "main");
      put(dir, { "src/b.txt": "b\n" });
      commitAll(dir, "side work");
      sh(dir, "checkout", "-q", "main");
      put(dir, { "src/a.txt": "a\n" });
      commitAll(dir, "main work");
    }
    const [a, b] = [sh(world.priv, "rev-parse", "main"), sh(world.priv, "rev-parse", "side")];
    for (const dir of [world.priv, pubWork]) sh(dir, "merge", "-q", "--no-ff", "-m", "join", "side");
    push("main");
    sh(pubWork, "push", "-q", world.pubBare, "main");
    on("fx/child");
    for (const commit of [b, a]) sh(world.priv, "merge", "-q", "--no-ff", "-m", "merge", commit);
    landed({ "src/q.ts": MERGED });
    push("fx/parent");
    expect(sh(world.priv, "merge-base", "--all", "fx/child", "main").split("\n")).toHaveLength(2);
    expect(await restackBase(runner, "fx/child", "main", parentFinal, who)).toBeNull();
    const before = sh(world.priv, "rev-parse", "fx/child");
    expect(() => restack()).toThrow(/Command failed/);
    expect(sh(world.priv, "rev-parse", "HEAD")).toBe(before);
    byHand(parentFinal);
    expect((await publish()).line).toMatchObject({ phase: "refused", code: "merge_in_change" });
  }, 60_000);

  const droppedLine = (): void => {
    mainMoves({ "src/s.txt": body("safe", "5", "9") }, "s.txt");
    sh(world.priv, "checkout", "-q", "-B", "fx/parent", "main");
    start = work({ "src/s.txt": body("LINE", "5", "9") }, "parent");
    parentFinal = start;
    child({ "src/c.ts": "export const c = 3;\n" });
    mainMoves({ "src/s.txt": body("safe", "5 parent", "9") }, "parent merged, LINE dropped in review");
    restack();
  };
  const lineLandsAlone = (): void => mainMoves({ "src/s.txt": body("LINE", "5 parent", "9") }, "LINE lands on its own later");

  it("two restacks in one history are refused: the script stops, and the hook refuses one made by hand, which would have removed a line that landed since", async () => {
    droppedLine();
    lineLandsAlone();
    const first = sh(world.priv, "rev-parse", "fx/child");
    expect(() => restack()).toThrow(/Command failed/);
    expect(sh(world.priv, "rev-parse", "fx/child")).toBe(first);
    push("fx/parent");
    const found = await restackBase(runner, "fx/child", "main", parentFinal, who);
    byHand(found!.base);
    expect(sh(world.priv, "show", "HEAD:src/s.txt")).not.toContain("LINE");
    expect((await publish()).line).toMatchObject({ phase: "refused", code: "merge_in_change" });
  }, 60_000);

  /** The parent merges and is then reverted on main; the piece takes both by ordinary merges, so it holds main's file without the parent's line. The line then lands again. */
  const tookAReversion = (): void => {
    mainMoves({ "src/s.txt": body("safe", "5", "9") }, "s.txt");
    sh(world.priv, "checkout", "-q", "-B", "fx/parent", "main");
    start = work({ "src/s.txt": body("safe", "5 parent", "9") }, "parent");
    parentFinal = start;
    child({ "src/c.ts": "export const c = 3;\n" });
    mainMoves({ "src/s.txt": body("safe", "5 parent", "9") }, "parent merged");
    mergeMain();
    mainMoves({ "src/s.txt": body("safe", "5", "9") }, "parent reverted");
    mergeMain();
    push("fx/parent");
  };

  it("main reverted the parent, the piece took that, and the line landed again: the piece is not published as removing it", async () => {
    tookAReversion();
    mainMoves({ "src/s.txt": body("safe", "5 parent", "9") }, "the line lands again");
    expect((await publish()).line).toMatchObject({ phase: "refused", code: "merge_in_change" });
  }, 60_000);

  it("and it is not restacked: there is no base, and the block stops", async () => {
    tookAReversion();
    mainMoves({ "src/s.txt": body("safe edited", "5 parent", "9") }, "the line lands again, and another");
    expect(await restackBase(runner, "fx/child", "main", parentFinal, who)).toBeNull();
    const before = sh(world.priv, "rev-parse", "fx/child");
    expect(() => restack()).toThrow(/Command failed/);
    expect(sh(world.priv, "rev-parse", "HEAD")).toBe(before);
  }, 60_000);

  /**
   * A parent on top of `s.txt`, committed once per entry of `parent`, and a piece that writes `own`. The parent merges as its last commit left it; the piece takes main by an ordinary merge,
   * then main does `after` (a revert, or anything else) and the piece takes that too.
   */
  const took = (parent: Array<string | Buffer>, after: string | Buffer | null, own: Record<string, string> = { "src/c.ts": "export const c = 3;\n" }): void => {
    mainMoves({ "src/s.txt": body("safe", "5", "9") }, "s.txt");
    sh(world.priv, "checkout", "-q", "-B", "fx/parent", "main");
    for (const [i, text] of parent.entries()) {
      put(world.priv, { "src/s.txt": text });
      parentFinal = commitAll(world.priv, `parent ${i}`);
      if (i === 0) start = parentFinal;
    }
    start = parentFinal;
    child(own);
    mainMoves({ "src/s.txt": parent.at(-1)! }, "parent merged");
    mergeMain();
    if (after !== null) {
      mainMoves({ "src/s.txt": after }, "main changes it");
      mergeMain();
    }
    push("fx/parent");
  };
  const refusedAndNotRestacked = async (landsAgain: string | Buffer, file = "src/s.txt"): Promise<void> => {
    mainMoves({ [file]: landsAgain }, "the parent's line lands again");
    expect(await restackBase(runner, "fx/child", "main", parentFinal, who)).toBeNull();
    const before = sh(world.priv, "rev-parse", "fx/child");
    // The block stops on this rule, not on some other failure further on.
    let said = "";
    try {
      restack();
    } catch (error) {
      said = String((error as { stdout?: Buffer }).stdout);
    }
    expect(said).toMatch(/STOP: (main has taken out|a file is as main has it)/);
    expect(sh(world.priv, "rev-parse", "HEAD")).toBe(before);
    expect((await publish()).line).toMatchObject({ phase: "refused", code: "merge_in_change" });
  };

  it("the same when the piece changes another line of that file", async () => {
    took([body("safe", "5 parent", "9")], body("safe", "5", "9"), { "src/s.txt": body("safe", "5 parent", "9 child") });
    await refusedAndNotRestacked(body("safe", "5 parent", "9"));
  }, 60_000);

  it("the same when the parent has several commits and main reverts one of them", async () => {
    took([body("safe", "5 parent", "9"), body("safe parent", "5 parent", "9")], body("safe parent", "5", "9"), { "src/s.txt": body("safe parent", "5 parent", "9 child") });
    await refusedAndNotRestacked(body("safe parent", "5 parent", "9"));
  }, 60_000);

  it("the same for a file with no lines to read", async () => {
    took(["\u0000parent\n"], body("safe", "5", "9"));
    await refusedAndNotRestacked("\u0000parent\n");
  }, 60_000);

  it("the same after main renames the file: the parent's line is looked for under both names", async () => {
    took([body("safe", "5 parent", "9")], body("safe", "5", "9"));
    mainMoves({ "src/s.txt": null, "src/t.txt": body("safe", "5", "9") }, "renamed");
    mergeMain();
    push("fx/parent");
    await refusedAndNotRestacked(body("safe", "5 parent", "9"), "src/t.txt");
  }, 60_000);

  it("the same when an attribute in the branch says its files are not to be diffed", async () => {
    took([body("safe", "5 parent", "9")], body("safe", "5", "9"), { "src/s.txt": body("safe", "5 parent", "9 child"), ".gitattributes": "* -diff\n" });
    await refusedAndNotRestacked(body("safe", "5 parent", "9"));
  }, 60_000);

  it("the same for a line that is not valid UTF-8", async () => {
    // The parent only adds a line, so that one line is all the rule has to go by.
    const latin = (five: string): Buffer => Buffer.from(body("safe", five, "9"), "latin1");
    took([latin("5\ncaf\u00e9 parent")], latin("5"), { "src/s.txt": body("safe", "5", "9 child") });
    await refusedAndNotRestacked(latin("5\ncaf\u00e9 parent"));
  }, 60_000);

  it("a name that starts with a space is read whole", async () => {
    took([body("safe", "5 parent", "9")], null, { " lead.txt": "x\n" });
    const { line, paths } = await publish();
    expect(line).toMatchObject({ phase: "pr_opened" });
    expect(paths()).toEqual(["lead.txt"]);
  }, 60_000);

  it.each([
    ["binary", Buffer.from("\u0000parent\n")],
    ["empty", Buffer.alloc(0)],
  ])("a piece that deletes a parent's %s file, after merging main from before the parent, goes through", async (_l, content) => {
    sh(world.priv, "checkout", "-q", "-B", "fx/parent", "main");
    put(world.priv, { "src/p.bin": content });
    parentFinal = commitAll(world.priv, "parent");
    start = parentFinal;
    child({ "src/c.ts": "export const c = 3;\n" });
    sh(world.priv, "rm", "-q", "src/p.bin");
    commitAll(world.priv, "take the parent's file away");
    mainMoves({ "src/other.ts": "export const other = 1;\n" }, "other work");
    mergeMain();
    mainMoves({ "src/p.bin": content }, "parent merged");
    expect((await publish()).line).toMatchObject({ phase: "pr_opened" });
  }, 60_000);

  it("main changing the parent's file elsewhere is no reason: the piece publishes its own lines", async () => {
    took([body("safe", "5 parent", "9")], body("safe main", "5 parent", "9"), { "src/s.txt": body("safe", "5 parent", "9 child") });
    const { line, paths, at } = await publish();
    expect(line).toMatchObject({ phase: "pr_opened" });
    expect(paths()).toEqual(["src/s.txt"]);
    expect(at("src/s.txt")).toBe(body("safe main", "5 parent", "9 child").trimEnd());
  }, 60_000);

  it("a piece with its own change in the parent's file, and no revert, goes through", async () => {
    took([body("safe", "5 parent", "9")], null, { "src/s.txt": body("safe", "5 parent", "9 child") });
    const { line, paths } = await publish();
    expect(line).toMatchObject({ phase: "pr_opened" });
    expect(paths()).toEqual(["src/s.txt"]);
  }, 60_000);

  it.each([["deletes", false], ["renames", true]])("a piece that %s a file the parent added, after merging main from before the parent, goes through", async (_l, renamed) => {
    sh(world.priv, "checkout", "-q", "-B", "fx/parent", "main");
    start = work({ "src/p.ts": "export const p = 1;\n" }, "parent");
    parentFinal = start;
    child({ "src/c.ts": "export const c = 3;\n" });
    sh(world.priv, "rm", "-q", "src/p.ts");
    if (renamed) put(world.priv, { "src/moved.ts": "export const p = 1;\n" });
    commitAll(world.priv, "take the parent's file away");
    mainMoves({ "src/other.ts": "export const other = 1;\n" }, "other work");
    mergeMain();
    mainMoves({ "src/p.ts": "export const p = 1;\n" }, "parent merged");
    const { line, paths } = await publish();
    expect(line).toMatchObject({ phase: "pr_opened" });
    // git shows a rename under its new name only.
    expect(paths()).toEqual(renamed ? ["src/c.ts", "src/moved.ts"] : ["src/c.ts", "src/p.ts"]);
  }, 60_000);

  it("an ordinary merge after a restack keeps the line that landed on its own", async () => {
    droppedLine();
    lineLandsAlone();
    mergeMain();
    const { line, paths } = await publish();
    expect(line).toMatchObject({ phase: "pr_opened" });
    expect(paths()).toEqual(["src/c.ts"]);
    expect(sh(world.priv, "show", "fx/child:src/s.txt")).toContain("LINE");
  }, 60_000);

  it.each([["alone", false], ["followed by an ordinary merge of the merged parent", true]])("a restack onto a main that does not have the parent yet, %s, publishes only the piece's file", async (_l, then) => {
    mainMoves({ "src/s.txt": body("safe", "5", "9") }, "s.txt");
    sh(world.priv, "checkout", "-q", "-B", "fx/parent", "main");
    start = work({ "src/s.txt": body("UNSAFE", "5", "9") }, "parent");
    parentFinal = start;
    child({ "src/c.ts": "export const c = 3;\n" });
    mainMoves({ "src/s.txt": body("safe", "5", "9 other") }, "other");
    restack();
    if (then) {
      mainMoves({ "src/s.txt": body("safe", "5 parent", "9 other") }, "parent merged, UNSAFE dropped");
      mergeMain();
    }
    const { line, paths } = await publish();
    expect(line).toMatchObject({ phase: "pr_opened" });
    expect(paths()).toEqual(["src/c.ts"]);
  }, 60_000);

  it("an older parent commit merged after a restack is refused", async () => {
    on("fx/parent");
    parentFinal = work({ "src/p2.ts": "export const p2 = 1;\n" }, "parent 2");
    landed({ "src/q.ts": MERGED, "src/p2.ts": "export const p2 = 1;\n" });
    restack();
    sh(world.priv, "merge", "-q", "--ff-only", sh(world.priv, "commit-tree", "HEAD^{tree}", "-p", "HEAD", "-p", parentFinal, "-m", "parent again"));
    expect((await publish()).line).toMatchObject({ phase: "refused", code: "merge_in_change" });
  }, 60_000);

  it("a merge of main settled by hand after a restack is refused", async () => {
    landed({ "src/q.ts": MERGED });
    restack();
    mainMoves({ "src/q.ts": lines("export const q = 1; // corrected in review", "export const tail = 5;") }, "main edits the piece's line");
    on("fx/child");
    expect(() => sh(world.priv, "merge", "-q", "--no-ff", "-m", "m", "main")).toThrow();
    put(world.priv, { "src/q.ts": lines("export const q = 1; // corrected in review", "export const tail = 7;") });
    sh(world.priv, "add", "-A");
    sh(world.priv, "commit", "-q", "-m", "m");
    expect((await publish()).line).toMatchObject({ phase: "refused", code: "merge_in_change" });
  }, 60_000);

  // Histories with no restack commit are decided exactly as they were before restack existed: each outcome here was checked against that hook.
  it.each<[string, () => void, Record<string, unknown>]>([
    ["other work in the parent's file merged while it was open, then the parent merged with a line dropped", () => { sharedNames(); dropped(); }, { phase: "pr_opened", paths: ["src/c.ts"] }],
    ["the same, merged as it was", () => { sharedNames(); mainMoves({ "src/s.txt": body("UNSAFE", "5", "9 other"), "src/p2.ts": "export const p2 = 1;\n" }, "parent merged"); }, { phase: "pr_opened", paths: ["src/c.ts"] }],
    ["the parent merged corrected, and main merged the ordinary way with the conflict settled by hand", () => { landed({ "src/q.ts": MERGED }); on("fx/child"); sh(world.priv, "merge", "-q", "--no-ff", "-X", "theirs", "-m", "settled", "main"); }, { phase: "refused", code: "merge_in_change" }],
    ["the parent merged unchanged and main merged the ordinary way", () => { child({ "src/c.ts": "export const c = 3;\n" }); landed({ "src/q.ts": PARENT_V1 }); mergeMain(); }, { phase: "pr_opened", paths: ["src/c.ts"] }],
    ["unrelated main work merged, then the parent merged corrected", () => { mainMoves({ "src/z.txt": "z\n" }, "unrelated"); mergeMain(); landed({ "src/q.ts": MERGED }); }, { phase: "refused", code: "base_diverged" }],
  ])("no restack: %s", async (_l, build, expected) => {
    build();
    const { line, paths } = await publish();
    const { paths: published, ...wanted } = expected;
    expect(line).toMatchObject(wanted);
    if (published !== undefined) expect(paths()).toEqual(published);
  }, 60_000);

  it("a first restack after an ordinary merge of main leaves deleted what main deleted since", async () => {
    mainMoves({ "src/other.ts": "export const other = 1;\n" }, "unrelated, before the parent merged");
    on("fx/child");
    sh(world.priv, "merge", "-q", "--no-ff", "-m", "merge main", "main");
    mainMoves({ "src/other.ts": null }, "someone removes other.ts");
    landed({ "src/q.ts": MERGED });
    restack();
    const { line, paths } = await publish();
    expect(line).toMatchObject({ phase: "pr_opened" });
    expect(paths()).toEqual(["src/c.ts", "src/q.ts"]);
  }, 60_000);

  it("a restack measured from the old parent commit alone, when the piece holds newer main work, is refused", async () => {
    mainMoves({ "src/other.ts": "export const other = 1;\n" }, "unrelated");
    on("fx/child");
    sh(world.priv, "merge", "-q", "--no-ff", "-m", "merge main", "main");
    mainMoves({ "src/other.ts": null }, "someone removes other.ts");
    landed({ "src/q.ts": MERGED });
    on("fx/child");
    const onto = sh(world.priv, "commit-tree", "main^{tree}", "-p", parentFinal, "-m", "onto");
    const tree = sh(world.priv, "merge-tree", "--write-tree", "--no-messages", onto, "HEAD").split("\n")[0]!;
    sh(world.priv, "merge", "-q", "--ff-only", sh(world.priv, "commit-tree", tree, "-p", "HEAD", "-p", "main", "-m", "stale restack"));
    expect((await publish()).line).toMatchObject({ phase: "refused", code: "merge_in_change" });
  }, 60_000);

  it("the parent's work and newer main work that conflict cannot be combined: the block stops and commits nothing", () => {
    // The parent also changed a second file, so main changing the first one is not mistaken for main holding the parent.
    on("fx/parent");
    parentFinal = work({ "src/p2.ts": "export const p2 = 1;\n" }, "parent work, second file");
    child({ "src/c.ts": "export const c = 3;\n" });
    mainMoves({ "src/q.ts": lines("export const q = 7;", "export const tail = 0;") }, "someone else writes the parent's line first");
    on("fx/child");
    const before = sh(world.priv, "rev-parse", "HEAD");
    // The piece holds that main work beside the parent's, with its own side kept.
    sh(world.priv, "merge", "-q", "--no-ff", "-X", "ours", "-m", "merge main", "main");
    const merged = sh(world.priv, "rev-parse", "HEAD");
    expect(merged).not.toBe(before);
    expect(() => restack()).toThrow(/STOP|Command failed/);
    expect(sh(world.priv, "rev-parse", "HEAD")).toBe(merged);
  }, 60_000);

  it.each([["the closing lines", "=======\n>>>>>>> x\n"], ["the middle line", "a\n=======\nb\n"]])("a conflicted file left with %s is refused", async (_l, left) => {
    child({ "src/q.ts": lines("export const q = 2;", "export const tail = 0;") });
    landed({ "src/q.ts": MERGED });
    restack({ "src/q.ts": left });
    expect((await publish()).line).toMatchObject({ phase: "refused", code: "merge_in_change" });
  }, 60_000);
});
