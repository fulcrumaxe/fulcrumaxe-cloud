/**
 * D#6: whether the page keeps something from the eye although its markup says it is there: another layer lies over it, it is cut off where no scrolling reaches it
 * (a collapsed box, a text moved off the page), or it is not painted. What is kept from the eye is never evidence. Text that only needs scrolling to (below the fold,
 * further down a pane) is shown. Run in the page: ours, never the model's.
 *
 * `VEIL` is an expression that makes `{ of(el, rects?), done() }`. `of` answers false (seen), true (kept from the eye) or 'unchecked' (the page was too large to check:
 * no evidence, and no proof of anything wrong either). `of` looks at `rects`, or at the boxes of the element's own words. `done` takes away the one
 * style sheet it adds (so that a layer that lets clicks through is still found by the hit test).
 */

/** The most hit tests one look makes, and the longest it goes on making them; after either, what is in the window is 'unchecked'. */
const MAX_HIT_TESTS = 4_000;
/** The count is the limit on our own work. This is only the backstop against a page whose tests never end, far past what the count takes on a slow sandbox. */
const MAX_HIT_MS = 20_000;
/** Layers that together hide this much of what is under them hide it. Less is see-through: a scan line, a dimming sheet, a tint. */
const HIDING = 0.899;
/** A see-through gradient this thin is a fade at the edge of a list, which hides nothing; a larger layer with a gradient counts as hiding. */
const MAX_FADE_PX = 64;

export const VEIL = `(() => {
  const sheet = new CSSStyleSheet();
  sheet.replaceSync('*{pointer-events:auto!important}');
  document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
  const alpha = (color) => {
    if (color === 'transparent') return 0;
    const slash = color.indexOf('/');
    if (slash >= 0) return parseFloat(color.slice(slash + 1)) / (color.slice(slash).includes('%') ? 100 : 1);
    return color.startsWith('rgba(') ? parseFloat(color.split(',')[3]) : 1;
  };
  const solid = new Map();
  const opacityOf = (el) => {
    if (!el) return 1;
    let value = solid.get(el);
    if (value === undefined) solid.set(el, (value = parseFloat(getComputedStyle(el).opacity) * opacityOf(el.parentElement)));
    return value;
  };
  // The layers of a background value: split at the commas that are not inside brackets.
  const layers = (image) => {
    const out = [];
    let depth = 0, from = 0;
    for (let i = 0; i < image.length; i++) {
      if (image[i] === '(') depth++;
      else if (image[i] === ')') depth--;
      else if (image[i] === ',' && depth === 0) { out.push(image.slice(from, i)); from = i + 1; }
    }
    out.push(image.slice(from));
    return out.map((layer) => layer.trim());
  };
  // The most a background image hides: each gradient as its strongest stop, the layers added up. Anything that is not a gradient of plain colours hides wholly.
  const imageAlpha = (image) => {
    if (image === 'none') return 0;
    let through = 1;
    for (const layer of layers(image)) {
      const stops = /^(repeating-)?(linear|radial|conic)-gradient\\(/.test(layer) ? layer.match(/(rgba?|hsla?|hwb|lab|lch|oklab|oklch|color)\\([^()]*\\)/g) : null;
      if (!stops) return 1;
      through *= 1 - Math.max(...stops.map(alpha));
    }
    return 1 - through;
  };
  // How much of what is under it one box hides, 0 to 1, by what it paints and how see-through it and the boxes holding it are. What cannot be worked out from the
  // style (a picture, a blend mode, a filter, a mask, a clip path) counts as wholly painted.
  const hides = (over, el) => {
    const style = getComputedStyle(over);
    if (style.visibility !== 'visible') return 0;
    let opacity = 1, unsure = false;
    // Up to the box that holds both: what is done to that one is done to the words and the layer alike.
    for (let a = over; a && !a.contains(el); a = a.parentElement) {
      const own = getComputedStyle(a);
      opacity *= parseFloat(own.opacity);
      if ([own.filter, own.clipPath, own.maskImage, own.webkitMaskImage].some((v) => v && v !== 'none') || own.mixBlendMode !== 'normal') unsure = true;
    }
    if (String(style.backdropFilter || 'none') !== 'none') return opacity;
    const image = style.backgroundImage;
    const box = over.getBoundingClientRect();
    const fade = layers(image).length === 1 && !image.includes('url(') &&/rgba\\([^)]*,\\s*0(\\.0\\d*)?\\)/.test(image) && Math.min(box.width, box.height) <= ${MAX_FADE_PX};
    const painted = ['IMG', 'VIDEO', 'CANVAS', 'IFRAME'].includes(over.tagName) ? 1 : 1 - (1 - alpha(style.backgroundColor)) * (1 - (fade ? 0 : imageAlpha(image)));
    return opacity * (unsure && painted > 0 ? 1 : painted);
  };
  // A sheet its host draws over itself, its frame or a shadow cast inwards: paint the box's own background does not tell of.
  const drawn = (over, x, y) => {
    const style = getComputedStyle(over);
    if (style.visibility !== 'visible') return 0;
    if (over instanceof SVGGeometryElement) return style.fill === 'none' ? 0 : (style.fill.startsWith('url(') ? 1 : alpha(style.fill) * parseFloat(style.fillOpacity)) * opacityOf(over);
    const box = over.getBoundingClientRect();
    const outside = x < box.left || x > box.right || y < box.top || y > box.bottom;
    let most = 0;
    // Outside its own box, a modal dialog is hit where its backdrop is.
    if (outside && over.tagName === 'DIALOG' && over.matches(':modal')) {
      const back = getComputedStyle(over, '::backdrop');
      most = 1 - (1 - alpha(back.backgroundColor)) * (1 - imageAlpha(back.backgroundImage));
    }
    if (!outside) {
      for (const [side, depth] of [['Left', x - box.left], ['Right', box.right - x], ['Top', y - box.top], ['Bottom', box.bottom - y]]) {
        if (depth < parseFloat(style['border' + side + 'Width'])) most = Math.max(most, alpha(style['border' + side + 'Color']));
      }
      for (const shadow of style.boxShadow === 'none' ? [] : layers(style.boxShadow)) {
        const color = shadow.match(/(rgba?|hsla?|hwb|lab|lch|oklab|oklch|color)\\([^()]*\\)/);
        if (!color || !shadow.includes('inset')) continue;
        const [dx, dy, , spread = 0] = shadow.replace(color[0], '').replace('inset', '').trim().split(/\\s+/).map(parseFloat);
        if (x - box.left < spread + dx || box.right - x < spread - dx || y - box.top < spread + dy || box.bottom - y < spread - dy) most = Math.max(most, alpha(color[0]));
      }
    }
    for (const which of ['::before', '::after']) {
      const sheet = getComputedStyle(over, which);
      if (sheet.content === 'none' || sheet.display === 'none' || sheet.visibility !== 'visible' || !/absolute|fixed/.test(sheet.position) || parseInt(sheet.zIndex, 10) < 0) continue;
      if (!outside && !(parseFloat(sheet.width) >= box.width - 2 && parseFloat(sheet.height) >= box.height - 2)) continue;
      most = Math.max(most, parseFloat(sheet.opacity) * (1 - (1 - alpha(sheet.backgroundColor)) * (1 - imageAlpha(sheet.backgroundImage))));
    }
    return most * opacityOf(over);
  };
  // Adds the layers over one point, the way the eye does: what gets through one is dimmed again by the next.
  const stack = (el, x, y) => {
    let through = 1;
    return (over) => (through *= 1 - Math.max(hides(over, el), drawn(over, x, y))) <= 1 - ${HIDING};
  };
  // What is drawn at a point inside a shadow tree, which the page's own hit test reports only as its host.
  const inShadow = (host, x, y, hidden) => !!host.shadowRoot && host.shadowRoot.elementsFromPoint(x, y).some((inner) => inner.getRootNode() === host.shadowRoot && (hidden(inner) || inShadow(inner, x, y, hidden)));
  // Whether words are not painted to be seen: 'gone' for letters too small to be letters (they are left out), true for no ink or ink the colour of what is behind.
  const ink = (el) => {
    if (el instanceof SVGElement) return false;
    const style = getComputedStyle(el);
    if (parseFloat(style.fontSize) < 4) return 'gone';
    if (style.textShadow !== 'none' || parseFloat(style.webkitTextStrokeWidth) > 0) return false;
    for (let a = el; a; a = a.parentElement) if (getComputedStyle(a).backgroundClip === 'text') return false;
    const color = style.webkitTextFillColor || style.color;
    if (alpha(color) < 0.1) return true;
    if (!color.startsWith('rgb')) return false;
    // What is behind: the backgrounds of the boxes holding the words down to the first opaque one, the see-through ones laid over it.
    const veils = [];
    let ground = null;
    for (let a = el; a && !ground; a = a.parentElement) {
      const own = getComputedStyle(a);
      if (own.backgroundImage !== 'none') return false;
      const share = alpha(own.backgroundColor);
      if (share === 0) continue;
      if (!own.backgroundColor.startsWith('rgb')) return false;
      if (share > 0.9) ground = own.backgroundColor; else veils.push(own.backgroundColor);
    }
    // With no box of its own that is opaque, a dark page has a dark canvas, whose colour is not told.
    if (!ground && style.colorScheme.includes('dark')) return false;
    const parts = (c) => c.match(/[\\d.]+/g).map(Number);
    const other = veils.reduceRight((under, veil) => under.map((v, i) => parts(veil)[i] * alpha(veil) + v * (1 - alpha(veil))), ground ? parts(ground).slice(0, 3) : [255, 255, 255]);
    const [r, g, b] = parts(color);
    if (Math.max(Math.abs(r - other[0]), Math.abs(g - other[1]), Math.abs(b - other[2])) > 6) return false;
    // A layer that is not one of its boxes may stand between the words and that colour.
    const range = document.createRange();
    range.selectNodeContents(el);
    const rect = range.getClientRects()[0];
    if (!rect) return true;
    let passed = false;
    for (const under of el.getRootNode().elementsFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2)) {
      if (under === el) passed = true;
      else if (passed && !under.contains(el)) {
        const own = getComputedStyle(under);
        if (alpha(own.backgroundColor) > 0.1 || own.backgroundImage !== 'none' || /^(IMG|VIDEO|CANVAS|svg)$/.test(under.tagName) || under instanceof SVGElement) return false;
      }
    }
    return true;
  };
  const floats = (over, el) => {
    for (let a = over; a && a !== el; a = a.parentElement) if (['absolute', 'fixed'].includes(getComputedStyle(a).position)) return true;
    return false;
  };
  const pane = (el) => {
    for (let a = el.parentElement; a && a !== document.body && a !== document.documentElement; a = a.parentElement) {
      const style = getComputedStyle(a);
      if (/auto|scroll/.test(style.overflowX + style.overflowY)) return a;
    }
    return document.scrollingElement;
  };
  // Whether a sticky layer (a page header, a table head) lies over the box only because of how far its pane is scrolled: scrolling back brings the words out.
  const scrolledUnder = (over, el, box) => {
    for (let s = over; s && !s.contains(el); s = s.parentElement) {
      const style = getComputedStyle(s);
      if (style.position !== 'sticky') continue;
      const p = pane(s);
      if (!p || !p.contains(el)) return false;
      const own = s.getBoundingClientRect();
      return (style.top !== 'auto' && p.scrollTop >= own.bottom - box.top) || (style.left !== 'auto' && p.scrollLeft >= own.right - box.left)
        || (style.bottom !== 'auto' && p.scrollHeight - p.clientHeight - p.scrollTop >= box.bottom - own.top)
        || (style.right !== 'auto' && p.scrollWidth - p.clientWidth - p.scrollLeft >= box.right - own.left);
    }
    return false;
  };
  let tests = 0;
  let until = 0;
  const covered = (el, x, y, box) => {
    if (until === 0) until = Date.now() + ${MAX_HIT_MS};
    if (++tests > ${MAX_HIT_TESTS} || Date.now() > until) return 'unchecked';
    const hidden = stack(el, x, y);
    for (const over of el.getRootNode().elementsFromPoint(x, y)) {
      if (over === el) return false;
      if (el.contains(over)) {
        if (floats(over, el) && hidden(over)) return true;
        continue;
      }
      // A box of its own, met before the words are: it is its \`::before\` or \`::after\` that lies over them.
      if (over.contains(el)) return drawn(over, x, y) >= ${HIDING};
      if (!scrolledUnder(over, el, box) && (hidden(over) || inShadow(over, x, y, hidden))) return true;
    }
    return false;
  };
  // What the clipping boxes leave of a rect: null when no scrolling brings it back, 'aside' when it is only scrolled out of a pane.
  const clipped = (el, rect) => {
    const box = { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom };
    let escaping = false;
    for (let a = el; a && a !== document.body && a !== document.documentElement; a = a.parentElement) {
      const style = getComputedStyle(a);
      // An absolutely placed box is not clipped by the unplaced boxes around it.
      if (escaping && style.position === 'static' && style.transform === 'none') continue;
      const own = a.getBoundingClientRect();
      // Scrolling reaches only what lies within the pane's content: a text moved far off stays off (a right-to-left pane scrolls the other way, and is taken as reachable).
      const reach = (lo, hi, at, size, room) => size > room && (style.direction === 'rtl' || (rect[hi] - own[lo] + at > 0 && rect[lo] - own[lo] + at < size));
      for (const [overflow, lo, hi, scrolls] of [[style.overflowX, 'left', 'right', reach('left', 'right', a.scrollLeft, a.scrollWidth, a.clientWidth)], [style.overflowY, 'top', 'bottom', reach('top', 'bottom', a.scrollTop, a.scrollHeight, a.clientHeight)]]) {
        if (overflow === 'visible') continue;
        if (Math.min(box[hi], own[hi]) - Math.max(box[lo], own[lo]) >= 2) {
          box[lo] = Math.max(box[lo], own[lo]);
          box[hi] = Math.min(box[hi], own[hi]);
        } else return (overflow === 'auto' || overflow === 'scroll') && scrolls ? { aside: a } : null;
      }
      if (style.position === 'fixed') break;
      escaping = style.position === 'absolute';
    }
    return box;
  };
  const words = (el) => {
    const range = document.createRange();
    range.selectNodeContents(el);
    const rects = Array.from(range.getClientRects());
    return rects.length ? rects : Array.from(el.getClientRects());
  };
  const of = (el, rects) => {
    if (opacityOf(el) < 0.1 || getComputedStyle(el).visibility !== 'visible') return true;
    // In a closed \`<details>\` or a box whose content is not rendered. (A \`display: contents\` element has no box of its own to ask about.)
    if (!el.checkVisibility() && getComputedStyle(el).display !== 'contents') return true;
    let reachable = false;
    for (const rect of rects || words(el)) {
      if (rect.width <= 0 || rect.height <= 0) continue;
      const box = clipped(el, rect);
      if (box === null) continue;
      // Scrolled out of a pane, even past the window's edge: scrolling the pane brings it back. Otherwise what lies before the page's start is never seen.
      if (box.aside) {
        // Scrolling brings it back only into a pane a person can see: one parked off the page, shut in a collapsed box or under a layer gives nothing back.
        const pane = of(box.aside, [box.aside.getBoundingClientRect()]);
        if (pane) return pane;
        reachable = true;
        continue;
      }
      if (rect.right + scrollX <= 0 || rect.bottom + scrollY <= 0) continue;
      reachable = true;
      const left = Math.max(box.left, 0), top = Math.max(box.top, 0), right = Math.min(box.right, innerWidth), bottom = Math.min(box.bottom, innerHeight);
      if (right - left < 1 || bottom - top < 1) continue;
      // Near both ends and in the middle: a layer over part of a line hides the line.
      const inset = Math.min(3, (right - left) / 2);
      for (const x of [left + inset, (left + right) / 2, right - inset]) {
        const hit = covered(el, x, (top + bottom) / 2, box);
        if (hit) return hit;
      }
    }
    return !reachable;
  };
  return { of, ink, done: () => { document.adoptedStyleSheets = document.adoptedStyleSheets.filter((s) => s !== sheet); } };
})()`;

/** The same, before what was not checked because the page was too large. */
export const UNCHECKED_MARK = "\uE001";

/** A private-use character the snapshot puts before what is kept from the eye; it is taken out of the page's own words, so the page cannot move the line. */
export const VEIL_MARK = "\uE000";

/**
 * The text of the row a found element sits in (a label with its value): a dt brings its dd, a th or td its row, anything else its parent. Null when the element
 * itself is kept from the eye, false when that could not be checked. When anything else in the row is not seen, only the element's own words are given.
 */
/**
 * The words of one box as a person reads them, as a function of the page script: \`{ text }\`, null when none may be read, false when that could not be checked. A
 * word kept from the eye leaves \`[covered]\` in its place, so what is left never reads as if it had not been there. Nothing is given when a kept word touches a seen
 * one, since a value cut in two would read as another value.
 */
export const JOINED = `(veil, box, forName) => {
  const touches = (a, b) => Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 0 && Math.max(a.left, b.left) - Math.min(a.right, b.right) <= 2;
  const range = document.createRange();
  // The box a text stands in as the page lays it out: the nearest one that starts its own line, cell or flex item.
  const blockOf = (node) => {
    for (let a = node.parentElement; a && a !== box; a = a.parentElement) if (!/^(inline|contents|ruby)/.test(getComputedStyle(a).display)) return a;
    return box;
  };
  // Words set out for screen readers only: placed out of the flow in a box of a pixel, or off the page. They take no room among the words a person reads.
  const readOut = (node) => {
    for (let a = node.parentElement; a && a !== box; a = a.parentElement) {
      if (!/absolute|fixed/.test(getComputedStyle(a).position)) continue;
      const r = a.getBoundingClientRect();
      if (r.width <= 1 || r.height <= 1 || r.right + scrollX <= 0 || r.bottom + scrollY <= 0) return true;
    }
    return false;
  };
  // \`space\`: white space or a line break since the last piece. \`cut\`: a seen and a kept piece are one word.
  let joined = '', left = false, space = false, cut = false, prev = null, count = 0;
  const walker = document.createTreeWalker(box, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (node.nodeType !== 3) {
      if (node.tagName === 'BR') space = true;
      continue;
    }
    const holder = node.parentElement;
    // Bare words of a closed \`<details>\`, and words of a box whose content is not rendered, have boxes all the same.
    if (holder.closest('script,style,noscript,template') || (holder.tagName === 'DETAILS' && !holder.open) || getComputedStyle(holder).contentVisibility === 'hidden') continue;
    const value = node.nodeValue.replace(/\\s+/g, ' ');
    if (!value.trim()) {
      if (value && node.parentElement.checkVisibility()) space = true;
      continue;
    }
    range.selectNodeContents(node);
    const rects = Array.from(range.getClientRects());
    // Not laid out at all (display: none, the options of a closed list): no part of what the box shows.
    if (!rects.length) continue;
    // Too big to check is not the same as covered.
    if (++count > 1000) return false;
    const faint = veil.ink ? veil.ink(node.parentElement) : false;
    if (faint === 'gone') continue;
    const state = faint || veil.of(node.parentElement, rects);
    if (state === 'unchecked') return false;
    // Left out without a mark, as to the eye nothing is missing there.
    if (state && readOut(node)) continue;
    const block = blockOf(node);
    // Pieces are one word only where the page puts them against each other with nothing between, as the eye reads them.
    const apart = prev === null || space || value.startsWith(' ') || block !== prev.block || !touches(prev.rect, rects[0]);
    if (!apart && !!state !== prev.hidden) cut = true;
    space = value.endsWith(' ');
    prev = { block, rect: rects[rects.length - 1], hidden: !!state };
    if (state) {
      left = true;
      continue;
    }
    let words = value.trim();
    const cased = getComputedStyle(node.parentElement).textTransform;
    if (cased === 'uppercase') words = words.toUpperCase();
    else if (cased === 'lowercase') words = words.toLowerCase();
    else if (cased === 'capitalize') words = words.replace(/(^|\\s)(\\p{L})/gu, (_m, gap, first) => gap + first.toUpperCase());
    joined += (left ? (joined ? ' ' : '') + '[covered] ' : apart && joined ? ' ' : '') + words;
    left = false;
  }
  // (A name is only what a ref is picked by, never quoted, so there the seen words are given with their mark even beside a kept one.)
  if (!forName && (cut || (!joined && left))) return null;
  return { text: left ? joined + ' [covered]' : joined };
}`;

/**
 * The text of the row a found element sits in (a label with its value): a dt brings its dd, a th or td its row, anything else its parent. Null when the element
 * itself is kept from the eye, false when that could not be checked. A row with something kept from the eye is given with its mark.
 */
export const SHOWN_ROW = `(el) => {
  const veil = ${VEIL};
  const joined = ${JOINED};
  try {
    const own = veil.of(el);
    if (own) return own === 'unchecked' ? false : null;
    // A wait may match words that are not there to be read (bare in a closed box, no ink): an element none of whose words can be read is not evidence.
    const words = joined(veil, el, true);
    if (words && el.firstChild && !words.text.split('[covered]').join('').trim()) return null;
    const dt = el.closest('dt');
    const boxes = dt ? [dt, ...(dt.nextElementSibling ? [dt.nextElementSibling] : [])] : [el.closest('tr, li, dd') || el.parentElement || el];
    const parts = boxes.map((box) => ({ box, read: joined(veil, box) }));
    if (parts.every((part) => part.read)) return parts.map((part) => part.read.text).join(' ');
    // Where the row cannot be given with its marks, only the element's own seen words are, marked as part of more.
    const self = joined(veil, el);
    return self ? '[covered] ' + self.text + ' [covered]' : self === false ? false : null;
  } finally {
    veil.done();
  }
}`;

/** What of one element's text a person can see (`JOINED`): built from the pieces that are seen, never the element's `innerText`, which holds hidden words too. */
export const SEEN_TEXT = `(el) => {
  const veil = ${VEIL};
  const joined = ${JOINED};
  try {
    return veil.of(el) === 'unchecked' ? false : joined(veil, el);
  } finally {
    veil.done();
  }
}`;
