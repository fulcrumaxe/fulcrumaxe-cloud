// D#6: the browser check counts no text the page keeps from the eye (packages/fx-runner/src/verifyBrowser/veil.ts). Our own look lays scan lines and a shade over the
// whole window, so this runs that exact script over the built workspace on every theme that ships: what a person can plainly read must not be marked covered.

import { expect, test, type Page } from "@playwright/test";
import { readFileSync } from "node:fs";
import { bootToDesktop } from "./helpers/boot";

// The script itself, read from its source: the module is plain constants with no imports, so it runs here as it is written there.
const SOURCE = readFileSync(new URL("../../../packages/fx-runner/src/verifyBrowser/veil.ts", import.meta.url), "utf8");
const [VEIL, JOINED] = new Function(`${SOURCE.replace(/^export /gm, "")}\nreturn [VEIL, JOINED];`)() as [string, string];

// Where nothing is kept from the eye, the words as the check gives them must be the words as the page renders them (white space aside): every box of the page is compared.
const WORDS = `(() => {
  const veil = ${VEIL};
  const joined = ${JOINED};
  const flat = (text) => text.replace(/\\s+/g, ' ').trim();
  const differ = [];
  let compared = 0;
  try {
    for (const el of document.querySelectorAll('body, body *')) {
      if (!el.checkVisibility() || el.closest('select,textarea,script,style,svg') || el.querySelector('select,textarea')) continue;
      // (Glyphs set in no size are rendered text to the browser and nothing to a person, so the check leaves them out.)
      if ([el, ...el.querySelectorAll('*')].some((part) => part.textContent.trim() && parseFloat(getComputedStyle(part).fontSize) < 4)) continue;
      const read = joined(veil, el);
      if (!read || !read.text || read.text.includes('[covered]')) continue;
      compared += 1;
      const shown = flat(el.innerText);
      if (flat(read.text) !== shown && differ.length < 10) differ.push({ el: el.tagName + '.' + el.className, read: flat(read.text).slice(0, 200), shown: shown.slice(0, 200) });
    }
  } finally {
    veil.done();
  }
  return { compared, differ };
})()`;

const THEMES = ["classic-crt", "cyberpunk", "modern-flat", "nord", "retro-amber", "corporate", "orchard", "crystal"];

// Every piece of text the browser itself says is on top where it lies (its own hit test passes through the see-through overlays), with what the check says of it.
const LOOK = `(() => {
  const plain = [];
  for (const el of document.querySelectorAll('body *')) {
    const words = Array.from(el.childNodes).filter((n) => n.nodeType === 3).map((n) => n.nodeValue.trim()).join(' ').trim();
    // (A glyph set in no size, as on a round window button, is not something a person reads.)
    if (!words || !el.checkVisibility({ opacityProperty: true, visibilityProperty: true }) || parseFloat(getComputedStyle(el).fontSize) < 1) continue;
    const rect = el.getBoundingClientRect();
    const y = rect.top + rect.height / 2;
    if (rect.width < 4 || rect.height < 4 || rect.left < 0 || y < 0 || rect.right > innerWidth || y >= innerHeight) continue;
    // Both ends and the middle, as a line partly under something is not plainly readable.
    if (![rect.left + 3, rect.left + rect.width / 2, rect.right - 3].every((x) => { const top = document.elementFromPoint(x, y); return !!top && el.contains(top); })) continue;
    const area = el.closest('.desktop-icon') ? 'desktop' : el.closest('.dock-icon, #dock, #orchard-dock, #crystal-taskbar, #taskbar') ? 'dock' : el.closest('.theme-card') ? 'list' : el.closest('.fulc-window') ? 'window' : 'other';
    plain.push({ el, words: words.slice(0, 40), area });
  }
  const veil = ${VEIL};
  try {
    return plain.map((p) => {
      const kept = veil.of(p.el);
      if (kept === false) return { words: p.words, area: p.area, kept };
      // What lies over it, so a failure says which layer it was.
      const at = p.el.getBoundingClientRect();
      const s = getComputedStyle(p.el);
      const under = [at.left + 3, at.left + at.width / 2, at.right - 3].map((x) => Math.round(x) + ': ' + document.elementsFromPoint(x, at.top + at.height / 2).slice(0, 4).map((e) => e.tagName + '#' + e.id + '.' + e.className).join(' > '));
      return { words: p.words, area: p.area, kept, under, style: [s.opacity, s.color, s.fontSize, s.overflow, Math.round(at.width), Math.round(at.height), p.el.tagName, p.el.className].join(' ') };
    });
  } finally {
    veil.done();
  }
})()`;

type Looked = { words: string; area: string; kept: boolean | "unchecked" };
const look = (page: Page) => page.evaluate(LOOK) as Promise<Looked[]>;
const windows = (page: Page, display: string) => page.evaluate((value) => document.querySelectorAll<HTMLElement>(".fulc-window").forEach((w) => (w.style.display = value)), display);

test.beforeEach(async ({}, testInfo) => {
  test.skip(testInfo.project.name !== "desktop", "the browser check looks at a desktop-sized window");
});

test("nothing a person can read is marked covered, on any theme that ships", async ({ page }) => {
  await bootToDesktop(page);
  await page.locator('.dock-icon[data-app-id="themes"]').click();
  await expect(page.locator(".theme-card").first()).toBeVisible();
  for (const theme of THEMES) {
    await page.locator(`.theme-card[data-experience-id="${theme}"] .theme-card-apply`).click();
    await expect(page.locator("body")).toHaveAttribute("data-experience", theme);
    await page.waitForTimeout(1_000);
    const open = await look(page);
    await windows(page, "none");
    const bare = await look(page);
    await windows(page, "");
    const all = [...open, ...bare];
    expect.soft(all.filter((found) => found.kept !== false), theme).toEqual([]);
    const words = (await page.evaluate(WORDS)) as { compared: number; differ: unknown[] };
    expect.soft(words.differ, `${theme}: words`).toEqual([]);
    expect(words.compared, `${theme}: boxes compared`).toBeGreaterThan(20);
    // Not an empty pass: the window and its list were read, and so was the desktop without it.
    expect(open.some((f) => f.area === "list"), `${theme}: the list`).toBe(true);
    expect(bare.length, `${theme}: the desktop`).toBeGreaterThan(5);
    if (theme === "classic-crt") {
      for (const area of ["desktop", "dock"]) expect(bare.some((f) => f.area === area), `${theme}: ${area}`).toBe(true);
    }
  }
});
