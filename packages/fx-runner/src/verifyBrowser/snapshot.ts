import { sanitize } from "../assistant/fence.js";

/**
 * D#749 V2c-2a: what the model is shown. Page text is data: it is stripped of control and invisible characters and of links (markdown and bare addresses), cut,
 * and wrapped in the untrusted-content fence (the runner's pinned copy of `@fx/trust`'s `sanitize`, the same one the verify prompt uses). Only our own status words sit
 * outside the fence. The snapshot lists visible interactive elements and a few status elements with refs e1..eN; link targets are never listed.
 */
export const MAX_RESULT_CHARS = 8_000;
export const MAX_SNAPSHOT_CHARS = 20_000;
export const MAX_ELEMENTS = 200;
const PAGE_TEXT_CHARS = 2_000;

/** One element as the page reported it. Every string is page text and is treated as hostile. */
export interface RawElement {
  ref: string;
  tag: string;
  role: string;
  type: string;
  name: string;
  value: string;
  disabled: boolean;
  download: boolean;
}

// Control, bidi and zero-width characters, line and paragraph separators, the byte-order mark.
const INVISIBLE = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]/g;

/** Page text as shown to the model and kept in the log: no control characters, no link (its label stays), one blank-line limit, cut. */
export function cleanPageText(raw: string, max: number): string {
  const noLinks = raw.replace(/!?\[([^\]\n]{0,400})\]\([^)\n]{0,2000}\)/g, "$1").replace(/\b[a-z][a-z0-9+.-]{1,12}:\/\/\S+/gi, "[link removed]");
  return noLinks.replace(INVISIBLE, " ").replace(/[ \t]+/g, " ").replace(/\n{3,}/g, "\n\n").trim().slice(0, max).trim();
}

// Characters the eye does not see; they are passed over so they cannot keep a split value from matching.
const UNSEEN = /[\u00ad\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]/;

/**
 * A value the page shows in separate boxes (stacked, or with a gap) is on separate lines in the text, where no pattern knows it. `glued` lists, as offsets into
 * `text`, parts that have no source whitespace between them; `shapes` are run over each list joined up. A match that needs two or more parts, none of which matches
 * alone, is masked in each. It can only mask. The offsets come from the page's own realm, so they are held to the text and to reading order.
 */
export function maskSplit(text: string, glued: unknown, shapes: readonly RegExp[]): string {
  if (!Array.isArray(glued)) return text;
  const hidden = new Set<number>();
  let past = 0;
  for (const group of glued) {
    if (!Array.isArray(group)) continue;
    let joined = "";
    const from: number[] = [];
    const parts: Array<{ start: number; end: number }> = [];
    for (const pair of group) {
      const [s, e] = Array.isArray(pair) ? (pair as unknown[]) : [];
      if (!Number.isSafeInteger(s) || !Number.isSafeInteger(e) || (s as number) < past || (e as number) <= (s as number) || (s as number) >= text.length) continue;
      past = Math.min(e as number, text.length);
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
  let out = "";
  for (let i = 0; i < text.length; i += 1) out += !hidden.has(i) ? text[i] : hidden.has(i - 1) ? "" : "[redacted]";
  return out;
}

/** Our status line, then the page text inside the fence. */
export function fenced(status: string, text: string): string {
  return text === "" ? status : `${status}\n${sanitize(text)}`;
}

/**
 * The snapshot result: one line per element, `eN role "name"` plus its state, then a slice of the page's own text, cut at `MAX_SNAPSHOT_CHARS`. `observed` is the page
 * content that made it into `text` (names, values, page text), without our refs, roles and labels: that is all an answer may quote.
 */
export function snapshotBody(elements: readonly RawElement[], pageText: string, notTagged = 0): { text: string; observed: string[]; omitted: number } {
  const lines: string[] = [];
  const observed: string[] = [];
  let size = 0;
  for (const e of elements) {
    const kind = e.role !== "" ? e.role : e.tag === "input" ? `input:${e.type === "" ? "text" : e.type}` : e.tag;
    const name = cleanPageText(e.name, 120);
    const value = e.type === "password" ? "" : cleanPageText(e.value, 80);
    const state = [e.disabled ? "disabled" : "", value === "" ? "" : `value=${JSON.stringify(value)}`].filter(Boolean).join(" ");
    const line = `${e.ref} ${kind} ${JSON.stringify(name)}${state === "" ? "" : ` ${state}`}`;
    if (size + line.length + 1 > MAX_SNAPSHOT_CHARS - PAGE_TEXT_CHARS) break;
    size += line.length + 1;
    lines.push(line);
    observed.push(name, ...(value === "" ? [] : [value]));
  }
  const page = cleanPageText(pageText, PAGE_TEXT_CHARS);
  observed.push(page);
  return { text: `${lines.join("\n")}\n--- page text ---\n${page}`, observed, omitted: elements.length - lines.length + (Number.isSafeInteger(notTagged) && notTagged > 0 ? notTagged : 0) };
}

/**
 * The script the driver runs in the page (ours, never the model's). It tags each listed element with a ref and reports its facts. Nothing is
 * returned that the page could use to make a request: no address, no attribute other than those named.
 *
 * Only `MAX_ELEMENTS` fit, so the order matters: first what a person can see (in the window and not covered, so a dialog's controls come before those behind
 * it), then the rest of the pane that holds the focus (a detail opened by the last click is focused, and part of it may need scrolling), then the rest in
 * document order. `omitted` is how many did not fit. The page text follows the same idea: the focused pane, then what is visible, then the rest.
 *
 * The page text joins parts by their boxes on screen, so an address or a number split over elements that touch stays whole for the redaction that follows;
 * a gap is a space, and another line, cell or layer a new line. `glued` names the parts with no source whitespace between them (see `maskSplit`). Refs carry on from `from`, so one from an older snapshot matches nothing.
 */
export const SNAPSHOT_SCRIPT = `((from) => {
  for (const old of document.querySelectorAll('[data-fx-ref]')) old.removeAttribute('data-fx-ref');
  const sel = 'a[href],button,summary,input,select,textarea,h1,h2,h3,h4,h5,h6,[role=button],[role=link],[role=checkbox],[role=tab],[role=menuitem],[role=status],[role=alert],[aria-live],output';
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
  const groups = [[], [], []];
  for (const el of document.querySelectorAll(sel)) {
    const box = el.getBoundingClientRect();
    const style = getComputedStyle(el);
    if (style.visibility === 'hidden' || style.display === 'none' || (box.width === 0 && box.height === 0)) continue;
    if (el.tagName === 'INPUT' && (el.getAttribute('type') || '').toLowerCase() === 'hidden') continue;
    groups[seen(el, el.getClientRects()[0]) ? 0 : pane && pane.contains(el) ? 1 : 2].push(el);
  }
  const all = groups.flat();
  const out = [];
  for (const el of all.slice(0, ${MAX_ELEMENTS})) {
    const tag = el.tagName.toLowerCase();
    const type = (el.getAttribute('type') || '').toLowerCase();
    const ref = 'e' + (from + out.length + 1);
    el.setAttribute('data-fx-ref', ref);
    const name = el.getAttribute('aria-label') || (el.labels && el.labels[0] ? el.labels[0].innerText : '') || el.getAttribute('placeholder') || el.innerText || (['button', 'submit', 'reset'].includes(type) ? el.value : '') || '';
    out.push({ ref, tag, role: el.getAttribute('role') || '', type, name: String(name).slice(0, 200), value: (tag === 'input' && type !== 'password' && type !== 'file') || tag === 'textarea' ?String(el.value || '').slice(0, 200) : '', disabled: !!el.disabled, download: el.hasAttribute('download') });
  }
  const NL = String.fromCharCode(10);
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
    let run = '', parts = [], visible = false, skipped = false, last = null, space = false, broken = false, cut = false, group = 0;
    const groups = new Map();
    const range = document.createRange();
    const flush = () => {
      if (run && (visible || !visibleOnly)) {
        if (text) text += NL;
        for (const part of parts) {
          if (!groups.has(part.group)) groups.set(part.group, []);
          groups.get(part.group).push([text.length + part.at, text.length + part.at + part.length]);
        }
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
    const add = (words, here, first, end, onScreen) => {
      let apart = true, gap = '';
      if (last && !broken && here.cell === last.cell && here.turned === last.turned) {
        const p = last.box, h = Math.min(p.height, first.height);
        if (Math.min(p.bottom, first.bottom) - Math.max(p.top, first.top) >= h / 3) {
          const code = words.charCodeAt(0);
          const across = here.rtl || (code >= 0x590 && code <= 0x8ff) ? p.left - first.right : first.left - p.right;
          apart = across < -0.5 * h;
          gap = across > 0.12 * h || space ? ' ' : '';
        } else apart = !(!space && here.line === last.line && first.top > p.top);
      }
      if (apart) flush();
      if (space || cut || !last || here.cell !== last.cell || here.box !== last.holder) group += 1;
      run += apart ? '' : gap;
      parts.push({ group, at: run.length, length: words.length });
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
      const words = style.whiteSpace.startsWith('pre') ? stripped.slice(start) : stripped.slice(start).replace(/[ \\t\\r\\n]+/g, ' ');
      range.selectNodeContents(node);
      const rects = Array.from(range.getClientRects());
      if (!rects.length) return;
      if (start > 0) space = true;
      const onScreen = visibleOnly && rects.some((rect) => seen(parent, rect));
      add(words, { ...here, rtl: style.direction === 'rtl' }, boxAt(node, start, rects[0]), boxAt(node, stripped.length - 1, rects[rects.length - 1]), onScreen);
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
        for (const option of node.options) {
          flush();
          if (text.length >= limit) break;
          run = option.label.trim();
          visible = onScreen;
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
        box: here.box && (flex || display.startsWith('inline') || display === 'contents' || display.startsWith('ruby')) ? here.box : node,
      };
      const flexes = /flex|grid/.test(display) || (display === 'contents' && flex);
      const closed = node.tagName === 'DETAILS' && !node.open;
      for (const child of closed ? node.querySelectorAll(':scope > summary:first-of-type') : node.childNodes) walk(child, next, flexes);
    };
    if (root && shown(root)) walk(root, { cell: null, turned: null, line: root, box: null }, false);
    flush();
    for (const group of groups.values()) if (group.length > 1) glued.push(group);
    return skipped;
  };
  if (pane) read(pane, false);
  if (read(document.body, true)) read(document.body, false);
  // Text that is there but not shown (a page still fading in) is said so: an empty page would read as a broken one.
  let unshown = false;
  if (!text && document.body) {
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node && !unshown; node = walker.nextNode()) unshown = !!node.nodeValue.trim() && !node.parentElement.closest('script,style,noscript,template,textarea');
  }
  return { elements: out, omitted: all.length - out.length, text: text.slice(0, ${PAGE_TEXT_CHARS * 2}), glued, unshown };
})`;
