import { sanitize } from "../assistant/fence.js";
import { JOINED, UNCHECKED_MARK, VEIL, VEIL_MARK } from "./veil.js";

/**
 * D#749 V2c-2a: what the model is shown. Page text is data: it is stripped of control and invisible characters and of links (markdown and bare addresses), cut,
 * and wrapped in the untrusted-content fence (the runner's pinned copy of `@fx/trust`'s `sanitize`, the same one the verify prompt uses). Only our own status words sit
 * outside the fence. The snapshot lists visible interactive elements and a few status elements with refs e1..eN; link targets are never listed.
 */
export const MAX_RESULT_CHARS = 8_000;
export const MAX_SNAPSHOT_CHARS = 20_000;
export const MAX_ELEMENTS = 200;
/** A snapshot asked for around a text lists at most this many places that hold it. */
export const FIND_PLACES = 5;
export const FIND_MIN = 3;
export const FIND_COUNTED = 50;
/** The most characters of one place that are masked and compared for a search. A longer place is not looked at, and the page counts as too large to check. */
export const FIND_PLACE_CHARS = 200_000;
const PAGE_TEXT_CHARS = 2_000;

/** One element as the page reported it. Every string is page text and is treated as hostile. */
export interface RawElement {
  ref: string;
  tag: string;
  role: string;
  type: string;
  name: string;
  value: string;
  /** The words of its text that a person sees; what may be quoted of it, in place of `name`. */
  said?: string;
  disabled: boolean;
  download: boolean;
  /** Another layer lies over it, or it is cut off or not painted: its words are no evidence. */
  covered?: boolean;
  /** With `covered`: not looked at, because the page was too large to check. */
  unchecked?: boolean;
}

// Control, bidi and zero-width characters, line and paragraph separators, the byte-order mark.
const INVISIBLE = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]/g;

/** Page text as shown to the model and kept in the log: no control characters, no link (its label stays), one blank-line limit, cut. */
export function cleanPageText(raw: string, max: number): string {
  const noLinks = raw.replace(/!?\[([^\]\n]{0,400})\]\([^)\n]{0,2000}\)/g, "$1").replace(/\b[a-z][a-z0-9+.-]{1,12}:\/\/\S+/gi, "[link removed]");
  return noLinks.replace(INVISIBLE, " ").replace(/[ \t]+/g, " ").replace(/\n{3,}/g, "\n\n").trim().slice(0, max).trim();
}

// Characters the eye does not see (or sees as a blank or an accent); they are passed over so they cannot keep a split value from matching.
const UNSEEN = /[\p{Default_Ignorable_Code_Point}\p{Mn}\u2028\u2029\u2800]/u;
// What `maskSqueezed` reads past: white space, unseen characters and the marks between the sections of a snapshot.
const PASSED_OVER = /[\s\p{Default_Ignorable_Code_Point}\p{Mn}\u2028\u2029\u2800\uE000\uE001]/u;
/** The same for the text of a whole page, whose line breaks come from its layout: what stands on two lines is joined by what is on screen (`maskSplit`), not here. */
export const PASSED_OVER_ON_A_PAGE = /[^\S\n]|[\p{Default_Ignorable_Code_Point}\p{Mn}\u2800\uE000\uE001]/u;

/** A letter under its accent: cleaning puts a combining mark and the letter before it into one character, which would keep a value from matching. */
function plain(char: string): string {
  if (char < "\u0080") return char;
  const parts = char.normalize("NFD");
  return /^[A-Za-z][\u0300-\u036f]+$/.test(parts) ? parts[0]! : char;
}

/** `text` with every character of `hidden` taken out, each unbroken run of them shown as `[redacted]`. */
const masked = (text: string, hidden: ReadonlySet<number>): string => {
  let out = "";
  for (let i = 0; i < text.length; i += 1) out += !hidden.has(i) ? text[i] : hidden.has(i - 1) ? "" : "[redacted]";
  return out;
};

/**
 * The second look of every page string, after the patterns have run over it as it reads: the same value shapes over the text with its white space taken out, so a
 * value put on two lines, or joined apart, is still found. A match is tried only where a word starts in the text as it reads, and counts only when it reaches over
 * something that was passed over. It can only mask, and what it masks too much is page text beside an address or a token.
 */
export function maskSqueezed(text: string, shapes: readonly RegExp[], passedOver: RegExp = PASSED_OVER, anywhere: readonly RegExp[] = []): string {
  let squeezed = "";
  const at: number[] = [];
  const accented = new Set<number>();
  for (let i = 0; i < text.length; i += 1) {
    // A value with a covered word inside it is still that value, so our own mark is read past too.
    if (text.startsWith("[covered]", i)) {
      i += "[covered]".length - 1;
      continue;
    }
    const point = String.fromCodePoint(text.codePointAt(i)!);
    if (passedOver.test(point)) {
      i += point.length - 1;
      continue;
    }
    const letter = plain(text[i]!);
    if (letter !== text[i]) accented.add(at.length);
    squeezed += letter;
    at.push(i);
  }
  const starts = at.flatMap((i, k) => (i === 0 || !/[\p{L}\p{N}_]/u.test(text[i - 1]!) ? [k] : []));
  const hidden = new Set<number>();
  for (const shape of shapes) {
    const here = new RegExp(shape.source, `${shape.flags.replace(/[gy]/g, "")}y`);
    for (const k of anywhere.includes(shape) ? at.keys() : starts) {
      here.lastIndex = 0;
      const length = squeezed.slice(k).match(here)?.[0].length ?? 0;
      // Only what the pattern could not see as the text stands: something was read past, a letter was under an accent, or (tried inside a word) the pattern looks behind it.
      if (length === 0 || (at[k + length - 1]! - at[k]! < length && !(anywhere.includes(shape) && shape.source.startsWith("(?<")) &&![...accented].some((j) => j >= k && j < k + length))) continue;
      for (let j = k; j < k + length; j += 1) hidden.add(at[j]!);
    }
  }
  return masked(text, hidden);
}

/**
 * A value the page shows in separate boxes (stacked, or with a gap) is on separate lines in the text, where no pattern knows it. `glued` lists, as offsets into
 * `text`, parts that have no source whitespace between them; `shapes` are run over each list joined up. A match that needs two or more parts, none of which matches
 * alone, is masked in each. It can only mask. The offsets come from the page's own realm, so they are held to the text and to reading order.
 */
export function maskSplit(text: string, glued: unknown, shapes: readonly RegExp[]): string {
  if (!Array.isArray(glued)) return text;
  const hidden = new Set<number>();
  // The groups come from a script in the page: what they may cost is bounded, whatever they say.
  let budget = text.length * 4;
  for (const group of glued) {
    if (!Array.isArray(group)) continue;
    let joined = "";
    const from: number[] = [];
    const parts: Array<{ start: number; end: number }> = [];
    for (const pair of group) {
      const [s, e] = Array.isArray(pair) ? (pair as unknown[]) : [];
      if (!Number.isSafeInteger(s) || !Number.isSafeInteger(e) || (s as number) < 0 || (e as number) <= (s as number) || (s as number) >= text.length) continue;
      const past = Math.min(e as number, text.length);
      budget -= past - (s as number);
      // Out of budget: what was not looked at may hold anything, so no text is given at all.
      if (budget < 0) return "[redacted]";
      const start = joined.length;
      for (let i = s as number; i < past; i += 1) {
        if (UNSEEN.test(text[i]!)) continue;
        joined += text[i];
        from.push(i);
      }
      parts.push({ start, end: joined.length });
    }
    for (const shape of shapes) {
      for (const match of joined.matchAll(shape)) {
        const a = match.index;
        const b = a + match[0].length;
        const touched = parts.filter((p) => p.start < b && p.end > a);
        if (touched.length < 2 || touched.some((p) => joined.slice(p.start, p.end).match(shape) !== null)) continue;
        // In each part, from the first covered character to the last, whatever unseen ones lie between.
        for (const p of touched) for (let i = from[Math.max(a, p.start)]!; i <= from[Math.min(b, p.end) - 1]!; i += 1) hidden.add(i);
      }
    }
  }
  return masked(text, hidden);
}

/** Our status line, then the page text inside the fence. */
export function fenced(status: string, text: string): string {
  return text === "" ? status : `${status}\n${sanitize(text)}`;
}

/**
 * The snapshot result: one line per element, `eN role "name"` plus its state, then a slice of the page's own text, cut at `MAX_SNAPSHOT_CHARS`. `observed` is the page
 * content that made it into `text` (names, values, page text), without our refs, roles and labels: that is all an answer may quote.
 */
export function snapshotBody(elements: readonly RawElement[], pageText: string, notTagged = 0): { text: string; observed: string[]; omitted: number; whole: boolean } {
  const lines: string[] = [];
  const observed: string[] = [];
  let size = 0;
  for (const e of elements) {
    const kind = e.role !== "" ? e.role : e.tag === "input" ? `input:${e.type === "" ? "text" : e.type}` : e.tag;
    const name = cleanPageText(e.name, 120);
    const value = e.type === "password" ? "" : cleanPageText(e.value, 80);
    const state = [e.disabled ? "disabled" : "", value === "" ? "" : `value=${JSON.stringify(value)}`].filter(Boolean).join(" ");
    const line = `${e.ref} ${kind} ${JSON.stringify(name)}${state === "" ? "" : ` ${state}`}${e.unchecked === true ? " not-checked" : e.covered === true ? " covered" : ""}`;
    if (size + line.length + 1 > MAX_SNAPSHOT_CHARS - PAGE_TEXT_CHARS) break;
    size += line.length + 1;
    lines.push(line);
    // What may be quoted of an element is the words of it that are seen: its name can hold hidden ones.
    if (e.covered !== true) observed.push(e.said === undefined ? name : cleanPageText(e.said, 120), ...(value === "" ? [] : [value]));
  }
  const [checked = "", ...unlooked] = pageText.split(UNCHECKED_MARK);
  const [shownText = "", ...under] = checked.split(VEIL_MARK);
  const aside = (title: string, parts: string[]): string => {
    const all = cleanPageText(parts.join(" "), PAGE_TEXT_CHARS * 4);
    if (all === "") return "";
    return `\n--- ${title} ---\n${cleanPageText(all, PAGE_TEXT_CHARS / 2)}${all.length > PAGE_TEXT_CHARS / 2 ? "\n(cut: more of this text is not listed)" : ""}`;
  };
  const page = cleanPageText(shownText, PAGE_TEXT_CHARS);
  observed.push(page);
  const kept = aside("covered or not shown: not evidence", under) + aside("not checked, page too large: not evidence; do not report a point failed for it, report it blocked", unlooked);
  const text = `${lines.join("\n")}\n--- page text ---\n${page}${kept}`;
  const omitted = elements.length - lines.length + (Number.isSafeInteger(notTagged) && notTagged > 0 ? notTagged : 0);
  // Nothing left out, covered, masked or cut: only then does a line that is missing here mean it was not on the page's text.
  const whole = omitted === 0 && kept === "" && !/\[(?:covered|redacted)\]/.test(text) && elements.every((e) => e.covered !== true && e.unchecked !== true && e.value.length <= 80) && cleanPageText(shownText, PAGE_TEXT_CHARS + 1).length <= PAGE_TEXT_CHARS;
  return { text, observed, omitted, whole };
}

/**
 * The script the driver runs in the page (ours, never the model's). It tags each listed element with a ref and reports its facts. Nothing is
 * returned that the page could use to make a request: no address, no attribute other than those named.
 *
 * Only `MAX_ELEMENTS` fit, so the order matters: first what a person can see (in the window and not covered, so a dialog's controls come before those behind
 * it), then the rest of the pane that holds the focus (a detail opened by the last click is focused, and part of it may need scrolling), then the rest in
 * document order. `omitted` is how many did not fit. The page text follows the same idea: the focused pane, then what is visible, then the rest.
 * What `VEIL` finds covered, cut off or unpainted is left out of all three and listed after `VEIL_MARK`; such an element carries `covered`.
 *
 * The page text joins parts by their boxes on screen, so an address or a number split over elements that touch stays whole for the redaction that follows;
 * a gap is a space, and another line, cell or layer a new line. `glued` names the parts with no source whitespace between them (see `maskSplit`). Refs carry on from `from`, so one from an older snapshot matches nothing.
 */
export const SNAPSHOT_SCRIPT = `((from, find, keep) => {
  for (const old of document.querySelectorAll('[data-fx-ref]')) old.removeAttribute('data-fx-ref');
  const sel = 'a[href],button,summary,input,select,textarea,h1,h2,h3,h4,h5,h6,[role=button],[role=link],[role=checkbox],[role=tab],[role=menuitem],[role=region][aria-label],[role=status],[role=alert],[aria-live],output';
  const limit = ${PAGE_TEXT_CHARS * 2};
  const opacity = new Map();
  const shown = (el) => {
    const chain = [];
    for (; el && !opacity.has(el); el = el.parentElement) chain.push(el);
    let yes = el ? opacity.get(el) : true;
    while (chain.length) {
      const next = chain.pop();
      yes = yes && getComputedStyle(next).opacity !== '0';
      opacity.set(next, yes);
    }
    return yes;
  };
  const inWindow = (rect) => rect.right > 0 && rect.bottom > 0 && rect.left < innerWidth && rect.top < innerHeight;
  const focus = document.activeElement;
  let pane = focus && focus.closest('dialog,[role=dialog],[role=alertdialog],[aria-modal="true"],aside,[role=complementary]');
  // A closed drawer can keep the focus off screen: it is not what was opened.
  if (pane && !(shown(pane) && getComputedStyle(pane).visibility === 'visible' && inWindow(pane.getBoundingClientRect()))) pane = null;
  const seen = (el, rect) => {
    if (!rect || !inWindow(rect) || !shown(el)) return false;
    const left = Math.max(rect.left, 0), top = Math.max(rect.top, 0), right = Math.min(rect.right, innerWidth), bottom = Math.min(rect.bottom, innerHeight);
    const at = document.elementFromPoint((left + right) / 2, (top + bottom) / 2);
    return !!at && el.contains(at);
  };
  // With find: only the places that hold the text, each the card or row around it, so a busy page is read a part at a time.
  let near = null, found = 0, matched = [], tooLong = false;
  if (find && document.body) {
    const flat = (words) => String(words || '').toLowerCase().replace(/\\s+/g, ' ').trim();
    const needle = flat(find);
    const has = (words) => flat(words).includes(needle);
    const hits = [];
    // Read node by node, never by the element's own text: that holds words no one can see. A password's value is never asked.
    const words = new Map();
    const look = (el) => {
      if (el.matches('script,style,noscript,template')) return false;
      let inner = false, said = '';
      const style = getComputedStyle(el);
      for (const node of el.childNodes) {
        if (node.nodeType === 3 && style.visibility === 'visible') said += node.nodeValue;
        else if (node.nodeType === 1) {
          inner = look(node) || inner;
          said += words.get(node) || '';
        }
      }
      if (style.display === 'none') said = '';
      words.set(el, said);
      if (inner) return true;
      const typed = el.tagName === 'TEXTAREA' || (el.tagName === 'INPUT' && !['password', 'file', 'hidden'].includes((el.getAttribute('type') || '').toLowerCase())) ? el.value : '';
      const marks = [el.getAttribute('aria-label'), el.getAttribute('placeholder'), typed].filter(has);
      if (!marks.length && !has(said)) return false;
      if (!el.getClientRects().length || style.visibility !== 'visible') return false;
      hits.push([el, marks]);
      return true;
    };
    look(document.body);
    const places = [];
    for (const [hit] of hits) {
      let place = hit.closest('article,li,tr,[role=row],[role=listitem]');
      if (!place || words.get(place).length > 1500) {
        place = hit;
        while (place !== document.body && place.parentElement && place.parentElement !== document.body && place.querySelectorAll(sel).length < 2 && words.get(place.parentElement).length <= 800) place = place.parentElement;
      }
      if (!places.some((other) => other.contains(place))) places.push(place);
    }
    // What each place matched by, for the server to mask before it counts the place (sandbox.ts): keep then names the places that still hold the text.
    places.length = Math.min(places.length, ${FIND_COUNTED});
    matched = places.map((place) => {
      const all = [String(words.get(place)), ...hits.filter(([hit]) => place.contains(hit)).flatMap(([, marks]) => marks).slice(0, 10)];
      if (all.reduce((sum, one) => sum + String(one).length, 0) <= ${FIND_PLACE_CHARS}) return all;
      tooLong = true;
      return [];
    });
    const picked = keep ? places.filter((_, i) => keep.includes(i)) : places;
    found = picked.length;
    near = picked.slice(0, ${FIND_PLACES});
  }
  const groups = [[], [], []];
  const listed = near ? [...new Set(near.flatMap((place) => [...(place.matches(sel) ? [place] : []), ...place.querySelectorAll(sel)]))] : document.querySelectorAll(sel);
  for (const el of listed) {
    const box = el.getBoundingClientRect();
    const style = getComputedStyle(el);
    if (style.visibility === 'hidden' || style.display === 'none' || (box.width === 0 && box.height === 0)) continue;
    if (el.tagName === 'INPUT' && (el.getAttribute('type') || '').toLowerCase() === 'hidden') continue;
    groups[seen(el, el.getClientRects()[0]) ? 0 : pane && pane.contains(el) ? 1 : 2].push(el);
  }
  const all = groups.flat();
  const out = [];
  const veil = ${VEIL};
  const joined = ${JOINED};
  const all_seen = { of: () => false };
  try {
  for (const el of all.slice(0, ${MAX_ELEMENTS})) {
    const tag = el.tagName.toLowerCase();
    const type = (el.getAttribute('type') || '').toLowerCase();
    const ref = 'e' + (from + out.length + 1);
    el.setAttribute('data-fx-ref', ref);
    const state = veil.of(el);
    // An empty field shows its placeholder, so that too is something a person reads.
    let hint = '';
    if (!el.value && (tag === 'textarea' || (tag === 'input' && ['', 'text', 'search', 'email', 'url', 'tel', 'password', 'number'].includes(type)))) {
      const drawn = getComputedStyle(el, '::placeholder');
      const clear = drawn.color === 'transparent' || /^rgba\\(.*, 0\\)$/.test(drawn.color);
      if (!clear && drawn.visibility === 'visible' && drawn.opacity !== '0' && parseFloat(drawn.fontSize) >= 4) hint = el.getAttribute('placeholder') || '';
    }
    const said = state ? '' : String((joined(veil, el) || {}).text || '') || hint;
    // The name is what a ref is picked by, never what is quoted: where no word of it is seen, or the element has another one, it is named all the same.
    const named = (box) => String((joined(all_seen, box) || {}).text || '');
    const some = state ? '' : String((joined(veil, el, true) || {}).text || '');
    const name = el.getAttribute('aria-label') || (el.labels && el.labels[0] ? named(el.labels[0]) : '') || el.getAttribute('placeholder') || (some.split('[covered]').join('').trim() ? some : named(el)) || (['button', 'submit', 'reset'].includes(type) ? el.value : '') || '';
    out.push({ ref, tag, role: el.getAttribute('role') || '', type, name: String(name).slice(0, 200), value: (tag === 'input' && type !== 'password' && type !== 'file') || tag === 'textarea' ?String(el.value || '').slice(0, 200) : '', disabled: !!el.disabled, download: el.hasAttribute('download'), ...(state ? { covered: true, ...(state === 'unchecked' ? { unchecked: true } : {}) } : { said: said.slice(0, 200) }) });
  }
  const NL = String.fromCharCode(10);
  const MARK = String.fromCharCode(${VEIL_MARK.charCodeAt(0)});
  const UNLOOKED = String.fromCharCode(${UNCHECKED_MARK.charCodeAt(0)});
  const unmarked = (words) => words.split(MARK).join(' ').split(UNLOOKED).join(' ');
  // What the page holds but keeps from the eye, and what could not be checked: gathered apart and listed last.
  const veiled = [], unlooked = [];
  let veiledSize = 0, unlookedSize = 0;
  // The text nodes of one unbroken run of source text, wherever each ended up (on screen, covered, a second read): the redactor joins them again.
  const together = new Map();
  const order = new Map();
  const place = (part, offset) => {
    if (!together.has(part.head)) together.set(part.head, new Map());
    const nodes = together.get(part.head);
    if (!nodes.has(part.node)) nodes.set(part.node, []);
    nodes.get(part.node).push([offset, offset + part.length]);
  };
  // The page text is joined by what is on screen: parts that touch are one word, whatever boxes they are in.
  let text = '';
  // Offsets into the text of parts with no source whitespace between them, for the redactor: a value stacked or spaced apart must not get past it.
  const glued = [];
  const turns = (style) => {
    if (style.rotate !== 'none' && style.rotate !== '0deg') return true;
    if (style.transform === 'none') return false;
    const m = new DOMMatrix(style.transform);
    return m.b !== 0 || m.c !== 0 || m.a < 0 || m.d < 0;
  };
  const read = (root, visibleOnly) => {
    let run = '', parts = [], visible = false, hidden = false, skipped = false, last = null, space = false, broken = false, cut = false, group = 0;
    let head = null, group_of = -1;
    const range = document.createRange();
    let left = false;
    const flush = () => {
      if (run && hidden) {
        left = true;
        if (visibleOnly) skipped = true;
        else if (hidden === 'unchecked') {
          if (unlookedSize < limit) unlooked.push([run, parts]);
          unlookedSize += run.length;
        } else {
          if (veiledSize < limit) veiled.push([run, parts]);
          veiledSize += run.length;
        }
      } else if (run && (visible || !visibleOnly)) {
        // Where words were left out, a mark stands, so what is around it cannot be read as if they had not been there.
        if (text) text += NL;
        if (left) text += '[covered]' + NL;
        left = false;
        for (const part of parts) place(part, text.length + part.at);
        text += run;
      } else if (run) skipped = true;
      run = '';
      parts = [];
      visible = false;
    };
    const stop = () => {
      broken = true;
      cut = true;
    };
    const add = (node, words, here, first, end, onScreen, under) => {
      let apart = true, gap = '';
      if (last && !broken && under === hidden && here.cell === last.cell && here.turned === last.turned) {
        const p = last.box, h = Math.min(p.height, first.height);
        if (Math.min(p.bottom, first.bottom) - Math.max(p.top, first.top) >= h / 3) {
          const code = words.charCodeAt(0);
          const across = here.rtl || (code >= 0x590 && code <= 0x8ff) ? p.left - first.right : first.left - p.right;
          apart = across < -0.5 * h;
          gap = across > 0.12 * h || space ? ' ' : '';
        } else apart = !(!space && here.line === last.line && first.top > p.top);
      }
      if (apart) flush();
      hidden = under;
      if (space || cut || !last || here.cell !== last.cell || here.box !== last.holder) group += 1;
      run += apart ? '' : gap;
      if (group !== group_of) {
        group_of = group;
        head = node;
      }
      if (!order.has(node)) order.set(node, order.size);
      parts.push({ head, node, at: run.length, length: words.length });
      run += words;
      visible = visible || onScreen;
      last = { box: end, cell: here.cell, turned: here.turned, line: here.line, holder: here.box };
      space = false;
      broken = false;
      cut = false;
    };
    const boxAt = (node, at, rects) => {
      range.setStart(node, at);
      range.setEnd(node, at + 1);
      return range.getClientRects()[0] || rects;
    };
    const piece = (node, here) => {
      const parent = node.parentElement;
      const style = getComputedStyle(parent);
      if (style.visibility !== 'visible') return;
      const raw = node.nodeValue;
      const start = raw.search(/[^ \\t\\r\\n]/);
      if (start < 0) {
        space = true;
        return;
      }
      const stripped = raw.replace(/[ \\t\\r\\n]+$/, '');
      const words = unmarked(style.whiteSpace.startsWith('pre') ? stripped.slice(start) : stripped.slice(start).replace(/[ \\t\\r\\n]+/g, ' '));
      range.selectNodeContents(node);
      const rects = Array.from(range.getClientRects());
      if (!rects.length) return;
      if (start > 0) space = true;
      const onScreen = visibleOnly && rects.some((rect) => seen(parent, rect));
      const faint = veil.ink(parent);
      if (faint === 'gone') return;
      add(node, words, { ...here, rtl: style.direction === 'rtl' }, boxAt(node, start, rects[0]), boxAt(node, stripped.length - 1, rects[rects.length - 1]), onScreen, faint || veil.of(parent, rects));
      space = stripped.length < raw.length;
    };
    // What an element's text inherits, worked out on the way down.
    const walk = (node, here, flex) => {
      if (text.length + run.length >= limit) return;
      if (node.nodeType === 3) return piece(node, here);
      if (node.nodeType !== 1 || node.matches('script,style,noscript,template,textarea')) return;
      if (visibleOnly && node === pane) return stop();
      const style = getComputedStyle(node);
      const display = style.display;
      if (display === 'none' || (display !== 'contents' && style.opacity === '0') || style.contentVisibility === 'hidden') return;
      if (node.tagName === 'BR') {
        broken = true;
        return;
      }
      if (node.tagName === 'SELECT') {
        if (style.visibility !== 'visible') return;
        const onScreen = visibleOnly && seen(node, node.getClientRects()[0]);
        const under = veil.of(node, Array.from(node.getClientRects()));
        for (const option of node.options) {
          flush();
          if (text.length >= limit) break;
          run = unmarked(option.label.trim());
          visible = onScreen;
          hidden = under;
        }
        flush();
        stop();
        return;
      }
      const inline = display === 'inline' || display === 'contents';
      const structural = display === 'table-cell' || display === 'table-row' || display === 'list-item' || node.tagName === 'DT' || node.tagName === 'DD';
      const next = {
        cell: structural ? node : here.cell,
        turned: turns(style) ? node : here.turned,
        line: inline ? here.line : node,
        // A span is a run of words whatever it is styled as: put on two lines by the page, it still belongs to what holds it.
        box: here.box && (flex || node.tagName === 'SPAN' || display.startsWith('inline') || display === 'contents' || display.startsWith('ruby')) ? here.box : node,
      };
      const flexes = /flex|grid/.test(display) || (display === 'contents' && flex);
      const closed = node.tagName === 'DETAILS' && !node.open;
      for (const child of closed ? node.querySelectorAll(':scope > summary:first-of-type') : node.childNodes) walk(child, next, flexes);
    };
    if (root && shown(root)) walk(root, { cell: null, turned: null, line: root, box: null }, false);
    flush();
    if (left && text) text += NL + '[covered]';
    return skipped;
  };
  if (near) for (const place of near) read(place, false);
  else {
    if (pane) read(pane, false);
    if (read(document.body, true)) read(document.body, false);
  }
  // Text that is there but not shown (a page still fading in) is said so: an empty page would read as a broken one.
  let unshown = false;
  if (!near && !text && document.body) {
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node && !unshown; node = walker.nextNode()) unshown = !!node.nodeValue.trim() && !node.parentElement.closest('script,style,noscript,template,textarea');
  }
  // Each of the three sections is cut on its own, before the next one's offsets are taken; what lay past a cut is no longer joined to anything.
  const cutAt = (from) => {
    text = text.slice(0, from) + text.slice(from).slice(0, ${PAGE_TEXT_CHARS * 2});
    for (const nodes of together.values()) {
      for (const [node, copies] of nodes) {
        const kept = copies.filter(([start]) => start < text.length);
        if (kept.length) nodes.set(node, kept);
        else nodes.delete(node);
      }
    }
  };
  cutAt(0);
  for (const [mark, list] of [[MARK, veiled], [UNLOOKED, unlooked]]) {
    if (!list.length) continue;
    const from = text.length;
    text += NL + mark;
    for (const [run, parts] of list) {
      text += NL;
      for (const part of parts) place(part, text.length + part.at);
      text += run;
    }
    cutAt(from);
  }
  // Once with each node's first copy and once with its last, so a value is joined up both where it was first printed and in the full read.
  for (const nodes of together.values()) {
    if (nodes.size < 2) continue;
    const list = Array.from(nodes).sort((a, b) => order.get(a[0]) - order.get(b[0]));
    glued.push(list.map(([, copies]) => copies[0]));
    if (list.some(([, copies]) => copies.length > 1)) glued.push(list.map(([, copies]) => copies[copies.length - 1]));
  }
  if (tooLong) text += NL + UNLOOKED + NL + 'A place too long to search is not listed.';
  return { elements: out, omitted: all.length - out.length, text, glued, unshown, ...(near ? { found, matched } : {}) };
  } finally {
    veil.done();
  }
})`;
