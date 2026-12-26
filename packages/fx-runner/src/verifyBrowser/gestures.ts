/** The two calls made on the browser's page and on a found element (the library itself is the driver's alone to import). */
interface Page {
  evaluate(script: string): Promise<unknown>;
}
interface Locator {
  evaluate(run: (el: unknown) => void): Promise<void>;
  click(options: { button: "left" | "right"; clickCount: 1 | 2; position: { x: number; y: number } }): Promise<void>;
}

/**
 * The gestures beyond a left click: the keys the tester may press, and the checks that hold them to what a click may reach. The server's own rules still judge every
 * request a gesture leads to (the session is the same one a click uses); these checks are about which element gets the gesture.
 */

/** The only keys the tester can press. No Ctrl, Alt or Meta, so no browser shortcut; Shift only as Shift+F10, which opens the focused element's menu. */
export const KEY_NAMES = ["Enter", "Escape", "Tab", "Space", "Delete", "Home", "End", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Shift+F10"] as const;
/** These only leave or close, so they are pressed wherever the focus is. */
const UNCHECKED_KEYS: ReadonlySet<string> = new Set(["Escape", "Tab"]);
/** These activate the focused control, as a click does. */
const ACTIVATING: ReadonlySet<string> = new Set(["Enter", "Space"]);

/**
 * Our own page script: why `key` may not go to what has the focus now, or null. A password or file field takes no key (a click and `type` refuse them too); Enter and
 * Space never activate a download; a frame we cannot look into is not typed into; and a focused element that another layer covers gets nothing, as a click on it would
 * not get through. The focused element is scrolled into view first, as a click does.
 */
const FOCUS_PROBLEM = `((activating) => {
  let at = document.activeElement;
  for (;;) {
    if (at && at.shadowRoot && at.shadowRoot.activeElement) at = at.shadowRoot.activeElement;
    else if (at && (at.tagName === 'IFRAME' || at.tagName === 'FRAME')) {
      let inside = null;
      try { inside = at.contentDocument; } catch (e) { inside = null; }
      if (!inside) return 'refused_element';
      at = inside.activeElement;
    } else break;
  }
  if (!at || at === at.ownerDocument.body || at === at.ownerDocument.documentElement) return null;
  const type = (at.getAttribute('type') || '').toLowerCase();
  if (at.tagName === 'INPUT' && (type === 'password' || type === 'file')) return 'refused_element';
  if (activating && at.closest('a[download],area[download]')) return 'refused_element';
  at.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  const view = at.ownerDocument.defaultView, box = at.getBoundingClientRect(), root = at.getRootNode();
  const left = Math.max(box.left, 0), top = Math.max(box.top, 0), right = Math.min(box.right, view.innerWidth), bottom = Math.min(box.bottom, view.innerHeight);
  const labels = at.labels ? Array.from(at.labels) : [];
  for (const fy of [0.5, 0.15, 0.85]) for (const fx of [0.5, 0.15, 0.85]) {
    if (right <= left || bottom <= top) break;
    const hit = root.elementFromPoint(left + (right - left) * fx, top + (bottom - top) * fy);
    if (hit && (at.contains(hit) || labels.some((l) => l.contains(hit)))) return null;
  }
  return 'covered_element';
})`;

/** The closed code that says why `key` is not pressed now, or null. */
export async function keyProblem(page: Page, key: string): Promise<"refused_element" | "covered_element" | null> {
  if (UNCHECKED_KEYS.has(key)) return null;
  // The page can tamper with what the script runs on, so what comes back is compared, never passed on: anything but the two words and "no problem" is a refusal.
  const found: unknown = await page.evaluate(`${FOCUS_PROBLEM}(${ACTIVATING.has(key)})`);
  return found === null ? null : found === "covered_element" ? "covered_element" : "refused_element";
}

/**
 * A labelled region (the empty desktop, say) holds other things, so a click on it goes to a bare spot: a point where the region itself is what lies on top, never a
 * child. `BARE_SPOT` finds one; where there is none it says why: the region's own contents fill it (`full`), or something else lies over it (`covered`). `GUARD` stands between the pointer and the page for the one click: a press that lands on anything but the region stops
 * the whole click, so something that moved in after the spot was chosen gets nothing.
 */
const BARE_SPOT = `((el) => {
  el.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  const box = el.getBoundingClientRect();
  const left = Math.max(box.left, 0), top = Math.max(box.top, 0), right = Math.min(box.right, innerWidth), bottom = Math.min(box.bottom, innerHeight);
  if (right <= left || bottom <= top) return 'covered';
  let others = false;
  const steps = [0.5, 0.35, 0.65, 0.2, 0.8, 0.1, 0.9, 0.03, 0.97];
  for (const fy of steps) for (const fx of steps) {
    const x = Math.floor(left + (right - left) * fx), y = Math.floor(top + (bottom - top) * fy);
    const hit = document.elementFromPoint(x, y);
    if (hit === el) return { x: x - box.left - el.clientLeft, y: y - box.top - el.clientTop };
    if (!el.contains(hit)) others = true;
  }
  return others ? 'covered' : 'full';
})`;
const GUARD = `((el) => {
  const kinds = ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click', 'dblclick', 'auxclick', 'contextmenu'];
  const guard = { strayed: false };
  const stop = (e) => {
    // The press says what was hit. What comes after it may land on what the press opened (a menu under the pointer).
    if ((e.type === 'pointerdown' || e.type === 'mousedown') && e.target !== el) guard.strayed = true;
    if (!guard.strayed) return;
    e.preventDefault();
    e.stopImmediatePropagation();
  };
  for (const kind of kinds) window.addEventListener(kind, stop, true);
  window.fxGuard = () => {
    for (const kind of kinds) window.removeEventListener(kind, stop, true);
    return guard.strayed;
  };
})`;

/** Runs one of our own page scripts against a found element: an element handle does not call a script given as text, so the element is put where the script picks it up. */
async function onElement(page: Page, loc: Locator, script: string): Promise<unknown> {
  await loc.evaluate((el) => void ((el as unknown as { ownerDocument: { defaultView: { fxAt?: unknown } } }).ownerDocument.defaultView.fxAt = el));
  return page.evaluate(`(() => { const el = window.fxAt; delete window.fxAt; return (${script})(el); })()`);
}

/**
 * Clicks a region on a bare spot of its own, and returns null. Otherwise the closed code for why nothing was done: `no_empty_spot` when its own contents fill it,
 * `covered_element` when something else lies over it, or was under the pointer as it clicked.
 */
export async function clickBareRegion(page: Page, loc: Locator, options: { button: "left" | "right"; clickCount: 1 | 2 }): Promise<"no_empty_spot" | "covered_element" | null> {
  const spot = (await onElement(page, loc, BARE_SPOT)) as { x: number; y: number } | "full" | "covered";
  if (spot === "full") return "no_empty_spot";
  if (spot === "covered") return "covered_element";
  await onElement(page, loc, GUARD);
  let strayed = false;
  try {
    await loc.click({ ...options, position: spot });
  } finally {
    // A click that left the page takes the guard with it.
    strayed = (await page.evaluate("window.fxGuard ? window.fxGuard() : false").catch(() => false)) === true;
  }
  return strayed ? "covered_element" : null;
}

/** The menus that are showing now, in the page and in the frames and shadow trees it can look into. A menu is what says it is one by its role, or the `menu` element. */
const SHOWN_MENUS = `(() => {
  const found = [];
  const look = (root) => {
    for (const el of root.querySelectorAll('*')) {
      if (el.shadowRoot) look(el.shadowRoot);
      if (el.tagName === 'IFRAME') { try { if (el.contentDocument) look(el.contentDocument); } catch (e) {} }
      const role = el.getAttribute('role') || '';
      if (role !== 'menu' && !role.startsWith('menuitem') && el.tagName !== 'MENU') continue;
      if (el.getClientRects().length > 0 && el.ownerDocument.defaultView.getComputedStyle(el).visibility !== 'hidden') found.push(el);
    }
  };
  look(document);
  return found;
})()`;
const MENU_WAIT_MS = 100;
const MENU_LOOKS = 10;

/** Call before a right-click. The answer is asked after it: whether a menu shows that did not before (waited for, up to a second). */
export async function watchForMenu(page: Page): Promise<() => Promise<boolean>> {
  await page.evaluate(`void (window.fxMenus = new WeakSet(${SHOWN_MENUS}))`);
  return async () => {
    for (let look = 0; look < MENU_LOOKS; look += 1) {
      // A page that was left has no record of what it showed: nothing is claimed about it.
      if ((await page.evaluate(`window.fxMenus === undefined || ${SHOWN_MENUS}.some((el) => !window.fxMenus.has(el))`).catch(() => true)) === true) return true;
      await new Promise((resolve) => setTimeout(resolve, MENU_WAIT_MS));
    }
    return false;
  };
}
