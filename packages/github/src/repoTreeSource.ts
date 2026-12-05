import type { InstallationHttp } from "./installationHttp.js";

/**
 * D#600 CX-3a: the GitHub reads behind the prompt's repository map, over a `repo_map` client (installationHttp.ts): the default
 * branch's head commit, the recursive tree at a commit, and a manifest's text. Nothing here reads a commit, a pull request or a file by
 * path; the client's own exact list refuses those before a token is used.
 *
 * Answers are structured fields only. A response of the wrong shape is "nothing" (null), never a guess; an unexpected status THROWS a
 * fixed-message error (no body, no token). `truncated: true` from the trees API is passed on, not hidden: GitHub cuts a very large tree.
 */
export interface RepoTreeEntry {
  path: string;
  type: "blob" | "tree" | "commit";
  sha: string;
  /** A blob's size in bytes as the trees API reports it (D#600 CX-5a: the pins budget check). Absent for a tree or commit entry, or when GitHub sent no whole number. */
  size?: number;
  /** The git file mode as the trees API reports it (`100644` file, `100755` executable, `120000` symlink, `160000` submodule, `040000` tree). Absent when GitHub sent no six-digit octal string. */
  mode?: string;
}
export interface RepoTree {
  /** GitHub cut the listing (more than about 100,000 entries or 7 MB). */
  truncated: boolean;
  entries: RepoTreeEntry[];
}
export interface RepoTreeSource {
  /** The head commit of the default branch, or null (empty repository, odd branch name). */
  headSha(): Promise<string | null>;
  /** The whole tree at `sha` (a commit or tree id), or null when GitHub has none. */
  tree(sha: string): Promise<RepoTree | null>;
  /** `tree`, plus how many entries GitHub sent that could not be parsed and were left out (the map ignores them; a bundle read refuses on any). */
  treeChecked(sha: string): Promise<(RepoTree & { dropped: number }) | null>;
  /** A blob's text, or null when it is missing, over `maxBytes` (default `BLOB_MAX_BYTES`; D#600 CX-5b reads pinned files with a larger one) or not UTF-8. */
  blob(sha: string, maxBytes?: number): Promise<string | null>;
  /** A blob's raw bytes (png, woff and the like), or null when it is missing, malformed, over `maxBytes` or not what GitHub said it was. No text decoding. */
  blobBytes(sha: string, maxBytes: number): Promise<Uint8Array | null>;
}

export const BLOB_MAX_BYTES = 65_536;
const SHA_RE = /^[0-9a-f]{40}$/;
const BRANCH_RE = /^[A-Za-z0-9._/-]{1,200}$/;
const MODE_RE = /^[0-7]{6}$/;
const isObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);

export function createRepoTreeSource(http: InstallationHttp, repo: { owner: string; name: string }): RepoTreeSource {
  const root = `/repos/${repo.owner}/${repo.name}`;
  const get = async (path: string, query?: Record<string, string | number>) => {
    const res = await http.request({ method: "GET", path, ...(query ? { query } : {}) });
    if (res.status === 404 || res.status === 409 || res.status === 422) return null;
    if (res.status !== 200) throw new Error(`repoTreeSource: status_${res.status}`);
    return res.body;
  };

  const readTree = async (sha: string): Promise<(RepoTree & { dropped: number }) | null> => {
    if (!SHA_RE.test(sha)) return null;
    const body = await get(`${root}/git/trees/${sha}`, { recursive: 1 });
    if (!isObj(body) || !Array.isArray(body.tree)) return null;
    const entries: RepoTreeEntry[] = [];
    let dropped = 0;
    for (const e of body.tree as unknown[]) {
      if (isObj(e) && typeof e.path === "string" && (e.type === "blob" || e.type === "tree" || e.type === "commit") && typeof e.sha === "string" && SHA_RE.test(e.sha)) {
        const size = e.type === "blob" && typeof e.size === "number" && Number.isSafeInteger(e.size) && e.size >= 0 ? e.size : undefined;
        entries.push({ path: e.path, type: e.type, sha: e.sha, ...(size === undefined ? {} : { size }), ...(typeof e.mode === "string" && MODE_RE.test(e.mode) ? { mode: e.mode } : {}) });
      } else dropped++;
    }
    return { truncated: body.truncated === true, entries, dropped };
  };

  return {
    async headSha() {
      const info = await get(root);
      const branch = isObj(info) ? info.default_branch : undefined;
      if (typeof branch !== "string" || !BRANCH_RE.test(branch) || branch.includes("..")) return null;
      const ref = await get(`${root}/git/ref/heads/${branch}`);
      const sha = isObj(ref) && isObj(ref.object) ? ref.object.sha : undefined;
      return typeof sha === "string" && SHA_RE.test(sha) ? sha : null;
    },
    async tree(sha) {
      const t = await readTree(sha);
      return t && { truncated: t.truncated, entries: t.entries };
    },
    async treeChecked(sha) {
      return await readTree(sha);
    },
    async blob(sha, maxBytes = BLOB_MAX_BYTES) {
      if (!SHA_RE.test(sha)) return null;
      const body = await get(`${root}/git/blobs/${sha}`);
      if (!isObj(body) || body.encoding !== "base64" || typeof body.content !== "string" || typeof body.size !== "number" || body.size > maxBytes) return null;
      try {
        return new TextDecoder("utf-8", { fatal: true }).decode(Buffer.from(body.content, "base64"));
      } catch {
        // fx-swallow-ok: a blob that is not UTF-8 text reads as null, which the map treats as "no manifest here"
        return null;
      }
    },
    async blobBytes(sha, maxBytes) {
      if (!SHA_RE.test(sha)) return null;
      const body = await get(`${root}/git/blobs/${sha}`);
      if (!isObj(body) || body.encoding !== "base64" || typeof body.content !== "string" || typeof body.size !== "number" || !Number.isSafeInteger(body.size) || body.size < 0 || body.size > maxBytes) return null;
      // The encoded length must fit the declared size before anything is decoded (GitHub wraps the base64 with line breaks, which carry no bytes).
      const encoded = body.content.replace(/[\r\n]/g, "");
      if (encoded.length !== 4 * Math.ceil(body.size / 3)) return null;
      const bytes = Buffer.from(encoded, "base64");
      // A reply whose bytes are not the length GitHub claimed is not trusted. The copy keeps the answer off Node's shared Buffer pool.
      return bytes.byteLength === body.size ? Uint8Array.from(bytes) : null;
    },
  };
}
