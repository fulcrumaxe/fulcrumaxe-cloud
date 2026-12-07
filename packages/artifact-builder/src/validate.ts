import { HOST_PATTERN, validateBundle, type AppManifest } from "@fx/app-manifest";

/** The size cap of one artifact file (proposal from the row; one place to change it). */
export const ARTIFACT_MAX_BYTES = 256 * 1024;
export const ARTIFACT_ENTRY = "index.html";

export type ArtifactRefusal =
  | "empty"
  | "too_large"
  | "not_html"
  | "second_file"
  | "external_request"
  | "undeclared_host"
  | "bad_declared_host"
  | "forbidden_element"
  | "bundle_invalid";
export type ArtifactCheck = { ok: true; html: string; manifest: AppManifest; bytes: Uint8Array; versionHash: string; files: { path: string; sha256: string; contentType: string }[] } | { ok: false; code: ArtifactRefusal; detail: string };

const HOST_RE = new RegExp(HOST_PATTERN);
const refuse = (code: ArtifactRefusal, detail: string): ArtifactCheck => ({ ok: false, code, detail });

/** Anything shaped like an absolute or protocol-relative URL. */
const SLASH = "[/\\\\][\\t\\r\\n]*[/\\\\]"; // `//`, `/\\`, `\\\\`, or either with a tab or newline between: a browser reads all of them as protocol-relative
const URL_RE = new RegExp(`(?:\\b(?:https?|wss?|ftp):)?${SLASH}([a-z0-9.-]+)(?::\\d+)?`, "gi");
const OUTSIDE_START_RE = new RegExp(`^(?:https?:)?${SLASH}`, "i");

// Each of these runs on ONE tag (or on the first few characters of one), never across tags: see `tagRanges`.
/** Elements that can load or redirect elsewhere. Refused anywhere in the page, whatever the tag structure around them. */
const FORBIDDEN_NAMES = ["iframe", "frameset", "frame", "object", "embed", "base", "portal", "applet"] as const;
const ACTION_RE = /action\s*=/;
const XMLNS_RE = /\bxmlns(?::[\w-]+)?\s*=\s*(?:"[^"]*"|'[^']*')/gi;
const ANCHOR_RE = /^<a\b/i;
const REF_TAG_RE = /^<(script|link|img|source|video|audio|track|use|image)\b/i;
const REF_ATTR_RE = /\b(?:src|href|xlink:href|poster)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i;
const HOST_TAG_RE = /^<(script|link)\b/i;
const SRC_ATTR_RE = /\bsrc\s*=\s*["']?([^"'\s>]+)/gi;
const HREF_ATTR_RE = /\bhref\s*=\s*["']?([^"'\s>]+)/gi;
const LINK_REL_RE = /\brel\s*=\s*["']?stylesheet["']?/i;
/** Longest tag name any check above looks at, plus its `<` and a boundary character. */
const NAME_WINDOW = 16;

/**
 * Splits a page into candidate tags in ONE linear pass. It is NOT a faithful browser reader and does not try to be: the validator runs it twice and refuses
 * if either reading flags a page, and the page-wide checks in `pageWideRefusal` do not depend on it at all. A candidate starts at each `<`. Plain mode
 * (`quoteAware` false): it ends at the next `<` (excluded) or `>` (included). Quote-aware mode: a `"` or `'` that directly follows an `=` (spaces allowed) is
 * skipped up to its closing quote, so `title="<"` does not end the tag; it ends at the first unquoted `<` (excluded) or `>` (included), and a quote with no
 * closing quote anywhere ends it at the next `>`. This mode also applies the quote rule inside comments, script bodies and tag names, where a browser does not;
 * that can hide tags from this reading, which is why the plain reading and the page-wide checks exist. Tags never overlap; each range is `[start, end)`.
 * Failed quote searches are remembered, so the pass stays linear.
 */
function tagRanges(s: string, quoteAware: boolean): [number, number][] {
  const out: [number, number][] = [];
  const n = s.length;
  let noDq = false; // no `"` at or after the last search: none further on either
  let noSq = false;
  let gt = -2; // cached position of the next `>` at or after some earlier point; -1 means none left
  const nextGt = (from: number): number => {
    if (gt !== -1 && gt < from) gt = s.indexOf(">", from);
    return gt;
  };
  let i = s.indexOf("<");
  while (i !== -1) {
    let j = i + 1;
    let end = n;
    let prevEq = false; // the last non-space character was `=`
    while (j < n) {
      const c = s.charCodeAt(j);
      if (c === 62) {
        end = j + 1;
        break;
      }
      if (c === 60) {
        end = j;
        break;
      }
      if (quoteAware && prevEq && (c === 34 || c === 39)) {
        const closed = c === 34 ? (noDq ? -1 : s.indexOf('"', j + 1)) : noSq ? -1 : s.indexOf("'", j + 1);
        if (closed === -1) {
          if (c === 34) noDq = true;
          else noSq = true;
          const g = nextGt(j + 1);
          end = g === -1 ? n : g + 1;
          break;
        }
        j = closed + 1;
        prevEq = false;
        continue;
      }
      if (c !== 32 && c !== 9 && c !== 10 && c !== 12 && c !== 13) prevEq = c === 61;
      j++;
    }
    out.push([i, end]);
    i = end >= n ? -1 : s.charCodeAt(end) === 60 ? end : s.indexOf("<", end);
  }
  return out;
}
/** The first characters of a tag, enough to read its name. */
const head = (s: string, start: number, end: number): string => s.slice(start, Math.min(end, start + NAME_WINDOW));

/**
 * Checks model output before it is saved. Pure, and linear in the size of the page (page-wide checks are indexOf loops; each reader reads every tag once; no expression spans tags). Fails closed: it may refuse harmless text that looks like a forbidden element. Rules:
 *  - one file, at most `ARTIFACT_MAX_BYTES`, an HTML document;
 *  - no relative reference to a second file (script src, link href, img src, ...);
 *  - no network call in script (fetch, XMLHttpRequest, WebSocket, RTCPeerConnection, ...) and no @import;
 *  - no outside host anywhere (a URL, an import, a request in script) except a script or stylesheet host the caller DECLARED; links in `<a href>` are navigation, not requests, and are allowed;
 *  - no <base>, <meta http-equiv>, <iframe>, <object>, <embed> or <form action> that could leave the page;
 *  - the manifest is built here and asks for NO scopes.
 */
export function validateArtifact(rawHtml: string, name: string, opts: { declaredHosts?: readonly string[]; description?: string; version?: string } = {}): ArtifactCheck {
  const declared = opts.declaredHosts ?? [];
  for (const h of declared) if (!HOST_RE.test(h)) return refuse("bad_declared_host", "a declared host is not a plain host name");
  const html = rawHtml.trim();
  if (html === "") return refuse("empty", "the model returned no page");
  const bytes = new TextEncoder().encode(html);
  if (bytes.byteLength > ARTIFACT_MAX_BYTES) return refuse("too_large", `the page is over ${ARTIFACT_MAX_BYTES} bytes`);
  if (!/^(?:<!doctype html|<html)/i.test(html) || !/<\/html>\s*$/i.test(html)) return refuse("not_html", "the reply is not one complete HTML document");
  const wide = pageWideRefusal(html);
  if (wide !== null) return refuse("forbidden_element", wide);
  // The per-tag rules run over both readings of the page; either one flagging it refuses.
  for (const quoteAware of [false, true]) {
    const bad = perTagRefusal(html, declared, quoteAware);
    if (bad !== null) return bad;
  }
  return buildBundle(html, bytes, name, opts.description, opts.version ?? "1.0.0");
}

/** Checks that ignore tag structure: linear scans over the lowercased page. They may refuse harmless text (the word in a paragraph); that is the intended trade. */
function pageWideRefusal(html: string): string | null {
  const low = html.toLowerCase();
  for (let i = low.indexOf("<"); i !== -1; i = low.indexOf("<", i + 1)) {
    let j = i + 1;
    while (j < low.length && /\s/.test(low[j]!)) j++; // each run of spaces belongs to one `<`, so the total stays linear
    if (low.charCodeAt(j) === 47) j++;
    for (const n of FORBIDDEN_NAMES) {
      if (low.startsWith(n, j) && !/[a-z0-9]/.test(low[j + n.length] ?? "")) return "the page uses an element that can load or redirect elsewhere";
    }
  }
  if (low.includes("http-equiv")) return "the page uses an element that can load or redirect elsewhere";
  if (low.includes("formaction")) return "a form button posts somewhere";
  if (low.includes("<form") && ACTION_RE.test(low)) return "a form posts somewhere";
  return null;
}

/** The per-tag rules (references, second files, hosts) on one reading of the page. Null when this reading finds nothing. */
function perTagRefusal(html: string, declared: readonly string[], quoteAware: boolean): ArtifactCheck | null {
  // Namespaces are identifiers, and anchors are navigation: neither is a request.
  const noNs = html.replace(XMLNS_RE, "");
  const scanParts: string[] = [];
  let prev = 0;
  for (const [start, end] of tagRanges(noNs, quoteAware)) {
    if (!ANCHOR_RE.test(head(noNs, start, end))) continue;
    scanParts.push(noNs.slice(prev, start), "<a>");
    prev = end;
  }
  scanParts.push(noNs.slice(prev));
  const scan = scanParts.join("");
  const scanTags = tagRanges(scan, quoteAware);
  // A reference to another file: src, href (link/img/script/use), srcset, poster, CSS url() and @import that is not a data:, blob: or #fragment.
  for (const [start, end] of scanTags) {
    const tagName = REF_TAG_RE.exec(head(scan, start, end))?.[1];
    if (tagName === undefined) continue;
    const ref = REF_ATTR_RE.exec(scan.slice(start, end));
    const v = (ref?.[1] ?? ref?.[2] ?? ref?.[3] ?? "").trim();
    if (v !== "" && !/^(?:data:|blob:|#)/i.test(v) && !OUTSIDE_START_RE.test(v)) return refuse("second_file", `a ${tagName.toLowerCase()} points at another file`);
  }
  if (/@import\b/i.test(scan)) return refuse("forbidden_element", "a stylesheet imports another file");
  if (/\b(?:fetch|sendBeacon)\s*\(|\bnew\s+(?:XMLHttpRequest|WebSocket|EventSource|Worker|SharedWorker)\b|\bimport\s*\(|RTCPeerConnection/.test(scan)) return refuse("external_request", "the script makes a request");
  for (const m of scan.matchAll(/url\(\s*["']?(?!data:|blob:|#|https?:|\/\/)([^"')\s]+)/gi)) return refuse("second_file", `a style refers to another file (${m[1]!.slice(0, 20)})`);

  // Every host mentioned must be a declared script or stylesheet host, and only inside a <script src> or <link rel=stylesheet href>.
  const allowedSpans: [number, number][] = [];
  for (const [start, end] of scanTags) {
    const kind = HOST_TAG_RE.exec(head(scan, start, end))?.[1]?.toLowerCase();
    if (kind === undefined) continue;
    const tag = scan.slice(start, end);
    let from = 0;
    let attr = SRC_ATTR_RE;
    if (kind === "link") {
      // A stylesheet link: its href only counts when a rel=stylesheet comes before it.
      const rel = LINK_REL_RE.exec(tag);
      if (rel === null) continue;
      from = rel.index + rel[0].length;
      attr = HREF_ATTR_RE;
    }
    for (const m of tag.slice(from).matchAll(attr)) {
      const u = m[1] ?? "";
      const host = /^https:\/\/([a-z0-9.-]+)(?::\d+)?(?:[/?#]|$)/i.exec(u)?.[1]?.toLowerCase();
      if (!host) return refuse("external_request", "a script or stylesheet comes from somewhere other than an https host");
      if (!declared.includes(host)) return refuse("undeclared_host", `${host} was not declared`);
      const at = start + from + m.index + m[0].length - u.length;
      allowedSpans.push([at, at + u.length]);
    }
  }
  const restParts: string[] = [];
  let cut = 0;
  for (const [a, b] of allowedSpans) {
    restParts.push(scan.slice(cut, a));
    cut = b;
  }
  restParts.push(scan.slice(cut));
  if (URL_RE.test(restParts.join(""))) {
    URL_RE.lastIndex = 0;
    return refuse("external_request", "the page names an outside host");
  }
  URL_RE.lastIndex = 0;

  return null;
}

function buildBundle(html: string, bytes: Uint8Array, name: string, description: string | undefined, version: string): ArtifactCheck {
  const manifest = { manifest_version: 1 as const, name, version, ...(description ? { description } : {}), entry: ARTIFACT_ENTRY, scopes: [] as never[] };
  const bundle = validateBundle(manifest, [{ path: ARTIFACT_ENTRY, bytes }]);
  if (!bundle.ok) return refuse("bundle_invalid", "the name or the page was not accepted as an app bundle");
  return { ok: true, html, manifest: bundle.manifest, bytes, versionHash: bundle.versionHash, files: bundle.files.map((f) => ({ path: f.path, sha256: f.sha256, contentType: f.contentType })) };
}
