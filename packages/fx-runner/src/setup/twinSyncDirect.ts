/**
 * D#845 TR-8b: the DIRECT `twin_sync` handler, for a twin in two-repo mode. The twin's planning side lives on its own default branch and the public repository keeps the code, so a sync is ONE ordinary commit, never forced, on the
 * twin's default branch: its tree is the public tip's tree outside the twin's private set, plus the twin's own entries at the private paths. Same threat model and the same fences as the branch sync (`twinSync.ts`): the public
 * repository is read anonymously into a scratch repository, nothing is checked out, the twin's tip must be the signed base, the credential is the twin's alone and asked for once, only after the commit was built.
 * Specific here: the private set is the twin's always (rule M-4: a public file at a private path is left out and reported as the warning `public_file_at_private_path`, never written); every non-private path where the twin's tip
 * differs from the tree of the last-synced public commit (`synced`) is a `conflict` and nothing is pushed; the push is a plain fast-forward from the signed base (a twin that moved is `private_tip_moved`; nothing is forced).
 */
import { randomBytes } from "node:crypto";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { TWIN_SYNC_MAX_FILE_BYTES, TWIN_SYNC_WARNING, TWIN_SEED_MAX_PACK_BYTES, isTwinDefaultBranch, isTwinSyncPath } from "@fulcrumaxe/runner-protocol";
import { compileOverlay } from "@fulcrumaxe/runner-protocol/planePush";
import type { MachineJobHandler } from "../daemon/machineJobs.js";
import { remoteBranchTip } from "../daemon/push.js";
import { withCredential } from "./setupPush.js";
import { FULL, PUBLIC_REF, Stop, TWIN_SYNC_IDENTITY, ensureRoot, privatePatternsOf, storedBytes, targetOf, type TwinSyncDeps } from "./twinSync.js";

/**
 * A code point a name can hold without showing it (zero-width joiners, soft hyphens, variation selectors, the byte-order mark). The overlay matcher folds case and NFC, not these: they are distinct names on Linux and APFS, but HFS+ ignores
 * them, so on such a checkout `.cla<U+200C>ude/x` would be the private `.claude/x`. An incoming entry that holds one is refused (`sync_unsafe_path`).
 */
const INVISIBLE = /\p{Default_Ignorable_Code_Point}/u;
/** The most entries at private paths this handler rewrites one at a time (each is one git call). */
const MAX_PRIVATE_ENTRIES = 5000;
interface Entry { mode: string; type: string; sha: string; size: number }

/** `ls-tree -r -l -z`: path to entry. Paths are read literally. */
function parseTree(out: string): Map<string, Entry> {
  const map = new Map<string, Entry>();
  for (const record of out.split("\0")) {
    if (record === "") continue;
    const m = record.match(/^(\d+) (\w+) ([0-9a-f]{40}) +(\d+|-)\t([\s\S]*)$/);
    if (m === null) throw new Stop("twin_fetch", "bad_input", "tree");
    map.set(m[5]!, { mode: m[1]!, type: m[2]!, sha: m[3]!, size: m[4] === "-" ? 0 : Number(m[4]) });
  }
  return map;
}

export function createTwinSyncDirectHandler(deps: TwinSyncDeps): MachineJobHandler<"twin_sync"> {
  return async ({ job, reporter, signal }) => {
    const { public: from, private: to } = job.args;
    let token: string | undefined;
    let scratch: string | undefined;
    let at: "twin_fetch" | "push" = "twin_fetch";
    try {
      const synced = job.args.synced;
      if (job.setup_id === undefined || to.gh_id !== job.repo_gh_id || from.gh_id === job.repo_gh_id || job.args.mode !== "direct" || job.args.paths !== undefined || synced === undefined || !FULL.test(synced) || !FULL.test(from.tip) || !FULL.test(to.base) || !isTwinDefaultBranch(job.args.branch)) {
        throw new Stop("twin_fetch", "bad_input", "target");
      }
      const branch = job.args.branch;
      const overlay = compileOverlay(privatePatternsOf(job));
      if ("error" in overlay) throw new Stop("twin_fetch", "bad_input", "overlay");
      await reporter.report({ sub_step: "twin_fetch", state: "started" });
      ensureRoot(deps.scratchRoot);
      scratch = path.join(deps.scratchRoot, `twin-sync-${randomBytes(8).toString("hex")}.git`);
      mkdirSync(scratch, { mode: 0o700 });
      const git = (args: readonly string[], env?: Record<string, string>): Promise<string> => deps.git.run("mirror_failed", args, undefined, undefined, env);
      await git(["init", "-q", "--bare", "--template=", "--", scratch]);
      const twin = { id: String(to.gh_id), owner: to.owner, name: to.name };
      try {
        if ((await deps.mirrors.sync(twin)).base !== to.base) throw new Stop("twin_fetch", "private_tip_moved", "base");
      } catch (error) {
        // fx-swallow-ok: replaced by one closed code; the tool's own text can carry a path
        if (error instanceof Stop) throw error;
        throw new Stop("twin_fetch", "twin_fetch_failed", "mirror");
      }
      if (signal.aborted) return;
      const source = targetOf(deps, { id: String(from.gh_id), owner: from.owner, name: from.name });
      try {
        await withCredential(deps.git, undefined, source.target).run("mirror_failed", ["-C", scratch, "fetch", "--no-tags", "--no-write-fetch-head", "--no-recurse-submodules", "--no-auto-gc", "--", source.url, `+refs/heads/${from.ref ?? "main"}:${PUBLIC_REF}`], [["transfer.unpackLimit", "1"]], deps.fetchTimeoutMs);
      } catch {
        // fx-swallow-ok: replaced by one closed code; git's own text can hold the address
        throw new Stop("twin_fetch", "public_unavailable", "fetch");
      }
      if (signal.aborted) return;
      if ((await git(["-C", scratch, "rev-parse", "--verify", `${PUBLIC_REF}^{commit}`]).catch(() => "")).trim() !== from.tip) throw new Stop("twin_fetch", "public_tip_moved", "tip"); // fx-swallow-ok: no commit is read as a tip that is not the signed one
      if ((await storedBytes(deps.git, scratch)) > Math.min(deps.maxPackBytes ?? TWIN_SEED_MAX_PACK_BYTES, TWIN_SEED_MAX_PACK_BYTES)) throw new Stop("twin_fetch", "twin_too_large", "pack");
      // The twin's objects are attached only now, so the anonymous fetch above never advertised them.
      try {
        mkdirSync(path.join(scratch, "objects", "info"), { recursive: true });
        writeFileSync(path.join(scratch, "objects", "info", "alternates"), `${deps.mirrors.objects(twin)}\n`, { mode: 0o600 });
        await git(["-C", scratch, "rev-parse", "--verify", `${to.base}^{commit}`]);
      } catch {
        // fx-swallow-ok: replaced by one closed code; the tool's own text can carry a path
        throw new Stop("twin_fetch", "twin_fetch_failed", "mirror");
      }
      // The last-synced public commit must be present: in the fetched public history, or through the twin mirror's alternates (they are attached above, so a commit the twin already holds also answers). The check that matters for a conflict
      // is the tree comparison below, which needs the tree and nothing else; a public history rewritten away from it shows as a tip that moved, or as a conflict.
      if (!FULL.test((await git(["-C", scratch, "rev-parse", "--verify", `${synced}^{tree}`]).catch(() => "")).trim())) throw new Stop("twin_fetch", "public_tip_moved", "synced"); // fx-swallow-ok: one closed code
      mkdirSync(path.join(scratch, "fx-wt"), { mode: 0o700 });
      const env = { GIT_LITERAL_PATHSPECS: "1", GIT_INDEX_FILE: path.join(scratch, "fx-sync-index"), GIT_WORK_TREE: path.join(scratch, "fx-wt") };
      const names = async (a: string, b: string): Promise<string[]> => (await git(["-C", scratch!, "diff-tree", "-r", "--name-only", "-z", "--no-renames", a, b], env)).split("\0").filter((p) => p !== "");

      // The twin's own work: a non-private path where its tip differs from what was last synced is never overwritten.
      if ((await names(`${synced}^{tree}`, `${to.base}^{tree}`)).some((p) => !overlay.match(p))) throw new Stop("twin_fetch", "conflict", "twin_edit");
      const lsTree = async (rev: string) => parseTree(await git(["-C", scratch!, "ls-tree", "-r", "-l", "-z", "--full-tree", rev], env));
      const [pub, own] = [await lsTree(from.tip), await lsTree(to.base)];
      // What may come in: the entries that differ from the twin's, outside the private set. Only these are held to the safety rules (a symlink the twin already has is not new).
      let warn = false;
      const leftOut: string[] = [];
      for (const [p, e] of pub) {
        if (overlay.match(p)) {
          leftOut.push(p);
          warn = true;
          continue;
        }
        const there = own.get(p);
        if (there !== undefined && there.sha === e.sha && there.mode === e.mode) continue;
        if (e.type !== "blob" || (e.mode !== "100644" && e.mode !== "100755") || e.size > TWIN_SYNC_MAX_FILE_BYTES || !isTwinSyncPath(p) || INVISIBLE.test(p)) throw new Stop("twin_fetch", "sync_unsafe_path", "entry");
      }
      const keep = [...own].filter(([p]) => overlay.match(p));
      if (leftOut.length + keep.length > MAX_PRIVATE_ENTRIES) throw new Stop("twin_fetch", "bad_input", "too_big");
      // The public tree, then the private paths made the twin's own: the public entries there are removed (never written), the twin's put in.
      await git(["-C", scratch, "read-tree", from.tip + "^{tree}"], env);
      for (const p of leftOut) await git(["-C", scratch, "update-index", "--force-remove", "--", p], env);
      try {
        for (const [p, e] of keep) await git(["-C", scratch, "update-index", "--add", "--cacheinfo", `${e.mode},${e.sha},${p}`], env);
      } catch {
        // fx-swallow-ok: replaced by one closed code; git's own text names a path
        throw new Stop("twin_fetch", "sync_unsafe_path", "conflict");
      }
      const tree = (await git(["-C", scratch, "write-tree"], env)).trim();
      if (!FULL.test(tree)) throw new Stop("twin_fetch", "bad_input", "tree");
      // The finished tree against both: it differs from the public tree only at private paths, and from the twin's tip nowhere in the private set.
      if ((await names(`${from.tip}^{tree}`, tree)).some((p) => !overlay.match(p))) throw new Stop("twin_fetch", "bad_input", "outside");
      const changed = await names(`${to.base}^{tree}`, tree);
      if (changed.some((p) => overlay.match(p))) throw new Stop("twin_fetch", "private_path_change", "private");
      if (changed.length === 0) throw new Stop("twin_fetch", "no_changes", "equal");

      const when = `@${Math.floor(Date.parse(job.issued_at) / 1000)} +0000`;
      const identity = { GIT_AUTHOR_NAME: TWIN_SYNC_IDENTITY.name, GIT_AUTHOR_EMAIL: TWIN_SYNC_IDENTITY.email, GIT_AUTHOR_DATE: when, GIT_COMMITTER_NAME: TWIN_SYNC_IDENTITY.name, GIT_COMMITTER_EMAIL: TWIN_SYNC_IDENTITY.email, GIT_COMMITTER_DATE: when };
      const commit = (await git(["-C", scratch, "commit-tree", tree, "-p", to.base, "-m", `Bring in changes made on the public repository\n\nPublic commit ${from.tip}\n`], identity)).trim();
      if (!FULL.test(commit) || commit === to.base) throw new Stop("twin_fetch", "bad_input", "commit");
      await reporter.report({ sub_step: "twin_fetch", state: "ok" });

      at = "push";
      await reporter.report({ sub_step: "push", state: "started" });
      if (reporter.closed || signal.aborted) return;
      const dest = targetOf(deps, { id: String(to.gh_id), owner: to.owner, name: to.name });
      const got = await deps.client.setupPushToken(job.setup_id, job.job_id);
      if (got.kind !== "token") {
        const refused = got.kind === "refused" ? got.code : undefined;
        throw new Stop("push", refused === "pairing_changed" ? "pairing_changed" : "push_failed", refused === "pairing_changed" ? "set" : got.kind === "refused" ? "token_refused" : "token_failed");
      }
      token = got.token;
      const authed = withCredential(deps.git, token, dest.target);
      const existing = await remoteBranchTip(authed, scratch, dest.url, branch).catch(() => undefined); // fx-swallow-ok: an unreadable twin is one closed refusal below
      if (existing === undefined) throw new Stop("push", "push_failed", "ls_remote");
      // The default branch must still be the signed base (the same commit already there is a push that landed and was not reported); anything else is a twin that moved, and a plain push would not be a fast-forward of it.
      if (existing !== to.base && existing !== commit) throw new Stop("push", "private_tip_moved", "head");
      if (existing === to.base) {
        try {
          await authed.run("push_failed", ["-C", scratch, "push", "--porcelain", "--no-verify", "--no-follow-tags", "--no-recurse-submodules", "--", dest.url, `${commit}:refs/heads/${branch}`]);
        } catch {
          // fx-swallow-ok: replaced by closed codes; git's own text can hold the address
          throw new Stop("push", "push_failed", "rejected");
        }
        if ((await remoteBranchTip(authed, scratch, dest.url, branch).catch(() => undefined)) !== commit) throw new Stop("push", "push_failed", "not_landed"); // fx-swallow-ok: one closed code
      }
      await reporter.report({ sub_step: "push", state: "ok", head_sha: commit, ...(warn ? { warning: TWIN_SYNC_WARNING } : {}) });
    } catch (error) {
      // fx-swallow-ok: a job the cloud already ended has nobody to tell; any other failure is reported below as a closed code
      if (reporter.closed) return;
      const stop = error instanceof Stop ? error : new Stop(at, at === "push" ? "push_failed" : "twin_fetch_failed", "git");
      await reporter.report({ sub_step: stop.sub, state: "failed", failure_code: stop.code, failure_reason: stop.reason });
    } finally {
      if (token !== undefined) await deps.revoke(token).catch(() => false); // fx-swallow-ok: a token that cannot be revoked now lapses at GitHub's own expiry
      if (scratch !== undefined) rmSync(scratch, { recursive: true, force: true });
    }
  };
}
