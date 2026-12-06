// The Team app's deep link: `#/team/console?repo=<uuid>&item=<ask|command>:<uuid>`, the link an engine email carries. A pure module (no DOM), unit-tested.
// The hash is untrusted data (anyone can send a person a link): it is read with a strict pattern, and anything else is "not available", never partly followed.
export const LINK_KEY = "fulc.team-link";
export const LINK_WORDS = {
  missing: "This item is not available",
  settled: "This item is settled. It is shown read-only.",
};
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const ITEM = /^(ask|command):([0-9a-f-]{36})$/;

/** `{ repo, item, valid }` for a Console link, or null when the hash is not one. `valid` is false when a field is not as documented; then nothing in it is used. */
export function parseLink(hash) {
  if (typeof hash !== "string" || hash.length > 300) return null;
  const m = /^#\/team\/console(?:\?([A-Za-z0-9=&:_.-]*))?$/.exec(hash);
  if (!m) return null;
  const seen = new Map();
  let valid = true;
  for (const part of (m[1] || "").split("&").filter(Boolean)) {
    const i = part.indexOf("=");
    const key = i < 0 ? part : part.slice(0, i);
    if (i < 0 || seen.has(key) || (key !== "repo" && key !== "item")) valid = false;
    else seen.set(key, part.slice(i + 1));
  }
  const repo = seen.get("repo") || "";
  if (!UUID.test(repo)) return { repo: "", item: null, valid: false };
  const raw = seen.get("item");
  const im = raw === undefined ? null : ITEM.exec(raw);
  if (raw !== undefined && (!im || !UUID.test(im[2]))) valid = false;
  return { repo, item: valid && im ? { kind: im[1], id: im[2] } : null, valid };
}

/** The canonical hash for a repo, and for one item of it. */
export const linkHash = (repo, item) => "#/team/console?repo=" + repo + (item ? "&item=" + item.kind + ":" + item.id : "");

/** Where "Sign in again" returns to: the selected repo's Console, with the linked item only while that same repo is still selected. */
export const returnHash = (selectedId, linked) => linkHash(selectedId, linked && linked.repo === selectedId ? linked.item : null);

/** Keeps the link across the GitHub sign-in (the redirect drops the fragment). Only a well-formed Console link is kept. */
export function stashLink(hash, storage) {
  const p = parseLink(hash);
  if (!p || !p.valid) return false;
  try {
    storage.setItem(LINK_KEY, linkHash(p.repo, p.item));
    return true;
  } catch {
    return false; // fx-swallow-ok: storage refused (a private window); the person signs in and finds the Console by hand
  }
}
