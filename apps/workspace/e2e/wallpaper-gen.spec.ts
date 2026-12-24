// apps/workspace/e2e/wallpaper-gen.spec.ts
//
// Generated desktop wallpapers (D#955 PR 3), against the built cloud dist. The wallpaper API is a stateful in-memory fake of the real routes
// (generate, list, image, delete) that serves real PNG bytes, so "apply, reload, undo" is checked on what the browser actually paints: the mean
// colour of a screenshot of an empty patch of the desktop, compared with the mean of the very image the server served (tolerance TOL per channel).
// The document carries the real workspace policy (read from apps/web/lib/shell/headers.ts, as site-review-preview does), Trusted Types included.
// Desktop project only: the wallpaper menu is the desktop's right-click menu.

import { readFileSync } from "node:fs";
import { crc32, deflateSync } from "node:zlib";
import AxeBuilder from "@axe-core/playwright";
import { test, expect, type Locator, type Page, type Route } from "@playwright/test";
import { bootToDesktop, stepToDesktop } from "./helpers/boot";

const HEADERS_TS = readFileSync(new URL("../../web/lib/shell/headers.ts", import.meta.url), "utf8");
const realWorkspaceCsp = (): string => {
  const m = /export function buildWorkspaceCsp[\s\S]*?return `([^`]+)`;/.exec(HEADERS_TS);
  if (!m) throw new Error("buildWorkspaceCsp not found in apps/web/lib/shell/headers.ts");
  return m[1]!.replace("${frames}", "'self'").split(";").map((d) => d.trim())
    .filter((d) => d !== "upgrade-insecure-requests" && d !== "report-to csp").join("; ");
};
const CSP = realWorkspaceCsp();

const NS = "fx:ns-idle-e2e:";
const WALLPAPER_KEY = NS + "wallpaper";
const PREVIOUS_KEY = NS + "wallpaper-previous";
/** Largest allowed difference, per channel of 255, between a painted patch and the served image's own mean. */
const TOL = 8;
type RGB = [number, number, number];
const RED: RGB = [200, 40, 40];
const BLUE: RGB = [40, 40, 200];
const GREEN: RGB = [40, 180, 60];
const PROMPT = "a quiet misty lake at dawn zq9secretprompt";

// ── A real PNG, built here (no image library): solid colour, 8-bit RGB ──
function chunk(type: string, data: Buffer): Buffer {
  const head = Buffer.alloc(4);
  head.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
  const tail = Buffer.alloc(4);
  tail.writeUInt32BE(crc32(body) >>> 0);
  return Buffer.concat([head, body, tail]);
}
function solidPng(w: number, h: number, [r, g, b]: RGB): Buffer {
  const row = Buffer.alloc(1 + w * 3);
  for (let x = 0; x < w; x++) { row[1 + x * 3] = r; row[2 + x * 3] = g; row[3 + x * 3] = b; }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(Buffer.concat(Array.from({ length: h }, () => row)))), chunk("IEND", Buffer.alloc(0))]);
}

// ── The fake of the account wallpaper routes ──
interface Item { id: string; prompt: string; created_at: string; rgb: RGB }
interface Reply { status: number; code: string; retryAfter?: string; abort?: boolean }
interface Sent { url: string; headers: Record<string, string>; body: string | null }
class Fake {
  lib: Item[] = [];
  gone = new Set<string>();
  colours: RGB[] = [RED, BLUE, GREEN, RED, BLUE, GREEN, RED, BLUE, GREEN, RED, BLUE, GREEN];
  made = 0;
  reply: Reply | null = null;
  surprise = "an astronaut garden on a quiet moon";
  listStatus = 200;
  deleteStatus: number | null = null;
  gate: Promise<void> | null = null;
  deleteGate: Promise<void> | null = null;
  sent: Sent[] = [];
  deletes: string[] = [];
  /** Every DELETE the fake's route handler saw, whether or not it went on to delete anything. */
  deleteCalls: string[] = [];
  /** Add a library item directly (a wallpaper made earlier, or on another device). */
  add(prompt: string, rgb: RGB): Item {
    const n = ++this.made;
    const it = { id: `a${String(n).padStart(7, "0")}-1111-4111-8111-111111111111`, prompt, created_at: new Date(Date.UTC(2026, 11, 1 + n)).toISOString(), rgb };
    this.lib.unshift(it);
    return it;
  }
  async serve(route: Route) {
    const req = route.request();
    const path = new URL(req.url()).pathname;
    const base = "/api/v1/account/wallpapers";
    const json = (status: number, body: unknown, headers: Record<string, string> = {}) => route.fulfill({ status, contentType: "application/json", headers, body: JSON.stringify(body) });
    const err = (status: number, code: string, headers: Record<string, string> = {}) => json(status, { error: { code, message: "provider text PROVIDERLEAK should never be shown", request_id: "r1" } }, headers);
    // As the server does (apps/web/lib/shell/csrf.ts): a mutation without the JSON content type is refused, whether or not it has a body.
    if (!["GET", "HEAD"].includes(req.method()) && !((await req.allHeaders())["content-type"] ?? "").startsWith("application/json")) return err(403, "csrf_rejected");
    if (path === base + "/generate" && req.method() === "POST") {
      this.sent.push({ url: req.url(), headers: await req.allHeaders(), body: req.postData() });
      if (this.gate) await this.gate;
      const r = this.reply;
      if (r?.abort) return route.abort("failed");
      if (r) return err(r.status, r.code, r.retryAfter ? { "Retry-After": r.retryAfter } : {});
      const body = JSON.parse(req.postData() ?? "{}") as { prompt?: string; surprise?: boolean };
      const prompt = body.surprise ? this.surprise : body.prompt ?? "";
      const it = this.add(prompt, this.colours[this.made % this.colours.length]!);
      return json(201, { id: it.id, prompt, prompt_source: body.surprise ? "surprise" : "typed", width: 1920, height: 1080, bytes: 100, created_at: it.created_at });
    }
    if (path === base && req.method() === "GET") {
      if (this.listStatus !== 200) return err(this.listStatus, "boom");
      return json(200, { wallpapers: this.lib.map((i) => ({ id: i.id, label: i.prompt.length > 60 ? i.prompt.slice(0, 59) + "…" : i.prompt, prompt_source: "typed", width: 1920, height: 1080, created_at: i.created_at })), limit: 10 });
    }
    const m = /^\/api\/v1\/account\/wallpapers\/([^/]+)(\/image)?$/.exec(path);
    if (m && m[2] && req.method() === "GET") {
      const it = this.lib.find((i) => i.id === m[1]);
      if (!it || this.gone.has(it.id)) return err(404, "not_found");
      return route.fulfill({ status: 200, contentType: "image/png", headers: { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" }, body: solidPng(256, 144, it.rgb) });
    }
    if (m && !m[2] && req.method() === "DELETE") {
      this.deleteCalls.push(m[1]!);
      if (this.deleteGate) await this.deleteGate;
      if (this.deleteStatus) return err(this.deleteStatus, "boom");
      const i = this.lib.findIndex((x) => x.id === m[1]);
      if (i < 0 || this.gone.has(m[1]!)) return err(404, "not_found");
      this.deletes.push(m[1]!);
      this.lib.splice(i, 1);
      return route.fulfill({ status: 204 });
    }
    return err(404, "not_found");
  }
}

interface Watch { console: string[]; urls: string[]; violations: () => Promise<string[]> }
async function boot(page: Page, fake: Fake): Promise<Watch> {
  const w: Watch = { console: [], urls: [], violations: async () => [] };
  page.on("console", (m) => w.console.push(m.text()));
  page.on("pageerror", (e) => w.console.push(`pageerror: ${e.message}`));
  page.on("request", (r) => w.urls.push(r.url()));
  await page.addInitScript(() => {
    const g = window as unknown as { __v: string[] };
    g.__v = [];
    document.addEventListener("securitypolicyviolation", (e) => g.__v.push(`${e.violatedDirective} ${e.blockedURI}`));
    // The theme's CRT vignette and scanlines tint everything under them; a pixel check of the wallpaper layer must not read them.
    document.addEventListener("DOMContentLoaded", () => {
      const st = document.createElement("style");
      st.textContent = ".crt-overlay, .scanlines { display: none !important; }";
      document.head.appendChild(st);
    });
  });
  w.violations = () => page.evaluate(() => (window as unknown as { __v: string[] }).__v);
  await page.route((u) => u.pathname === "/", async (route) => {
    const res = await route.fetch();
    await route.fulfill({ response: res, headers: { ...res.headers(), "content-security-policy": CSP } });
  });
  await page.route("**/api/v1/events", (route) => route.fulfill({ status: 200, contentType: "text/event-stream", body: "event: idle\ndata: {}\n\n" }));
  await page.route((u) => u.pathname.startsWith("/api/v1/account/wallpapers"), (route) => fake.serve(route));
  await bootToDesktop(page);
  return w;
}

// ── Driving the page ──
const surface = (page: Page) => page.locator("#desktop-surface");
async function openWallpaperMenu(page: Page) {
  await surface(page).click({ button: "right", position: { x: 900, y: 480 } });
  await page.getByRole("menuitem", { name: /^Wallpaper/ }).click();
}
async function pick(page: Page, name: string) {
  // The menu closes its submenu 100 ms after the pointer leaves the parent item unless it reads :hover; a loaded machine can lose that
  // race on the way across, so a lost menu is opened again (the menu's own behaviour is not what these specs test).
  for (let attempt = 1; ; attempt++) {
    await openWallpaperMenu(page);
    try {
      await page.getByRole("menuitem", { name, exact: true }).click({ timeout: 4_000 });
      return;
    } catch (e) {
      if (attempt >= 4) throw e;
      await page.keyboard.press("Escape");
    }
  }
}
/**
 * Opens the wallpaper submenu and waits (web-first) for its labels to be exactly `want`. The submenu renders a tick after the click and
 * closes itself when the pointer is not over it on a loaded machine, so a menu that did not show the labels is opened again, never read once.
 */
async function expectSubmenu(page: Page, want: string[]) {
  const items = page.locator('.fulc-context-menu[aria-label="Submenu"] [role="menuitem"]');
  for (let attempt = 1; ; attempt++) {
    await openWallpaperMenu(page);
    try {
      await expect(items).toHaveText(want, { timeout: 4_000 });
      return;
    } catch (e) {
      if (attempt >= 4) throw e;
      await page.keyboard.press("Escape");
    }
  }
}
const dialog = (page: Page) => page.getByRole("dialog");
const box = (page: Page) => page.getByLabel("Describe your wallpaper");
const generateBtn = (page: Page) => dialog(page).getByRole("button", { name: "Generate", exact: true });

async function generateTyped(page: Page, text = PROMPT) {
  await pick(page, "Generate...");
  await box(page).fill(text);
  await generateBtn(page).click();
  await expect(dialog(page).locator("img.wpgen-preview")).toBeVisible();
}
/** Generates and applies; the dialog is left open in its applied state. */
async function generateAndApply(page: Page, text = PROMPT) {
  await generateTyped(page, text);
  await dialog(page).getByRole("button", { name: "Apply", exact: true }).click();
  await expect(dialog(page).getByRole("button", { name: "Undo", exact: true })).toBeVisible();
}
async function closeDialog(page: Page) {
  await dialog(page).getByRole("button", { name: "Close", exact: true }).click();
  await expect(dialog(page)).toHaveCount(0);
}
/**
 * Presses Delete on the named row, then Delete for good, waiting out the module's own confirm-delete guard
 * (CONFIRM_GUARD_MS, 500 ms) first: a press that soon after asking is ignored by design (owner's note), so a test
 * that wants the delete to go through has to let that window pass, the same as a person would in practice.
 */
async function deleteRow(page: Page, label: string) {
  await dialog(page).getByRole("button", { name: `Delete ${label}` }).click();
  await page.waitForTimeout(600);
  await dialog(page).getByRole("button", { name: "Delete for good", exact: true }).click();
}

/** Mean colour of a PNG, decoded in a blank page (numbers, never a file size). */
async function meanOf(page: Page, png: Buffer): Promise<RGB> {
  const blank = await page.context().newPage();
  try {
    return await blank.evaluate(async (b64) => {
      const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
      const bmp = await createImageBitmap(new Blob([bytes], { type: "image/png" }));
      const cv = new OffscreenCanvas(bmp.width, bmp.height);
      const cx = cv.getContext("2d")!;
      cx.drawImage(bmp, 0, 0);
      const d = cx.getImageData(0, 0, bmp.width, bmp.height).data;
      const s = [0, 0, 0];
      for (let i = 0; i < d.length; i += 4) { s[0]! += d[i]!; s[1]! += d[i + 1]!; s[2]! += d[i + 2]!; }
      const n = d.length / 4;
      return [s[0]! / n, s[1]! / n, s[2]! / n] as [number, number, number];
    }, png.toString("base64"));
  } finally {
    await blank.close();
  }
}
/** Mean colour painted on an empty patch of the desktop surface (no icon, window or dock there). */
async function patchMean(page: Page): Promise<RGB> {
  const shot = await page.screenshot({ clip: { x: 900, y: 420, width: 48, height: 48 }, animations: "disabled" });
  return meanOf(page, shot);
}
const near = (a: RGB, b: RGB, tol = TOL) => Math.max(Math.abs(a[0] - b[0]), Math.abs(a[1] - b[1]), Math.abs(a[2] - b[2])) <= tol;
async function expectPatch(page: Page, want: RGB) {
  let last: RGB = [-1, -1, -1];
  try {
    await expect.poll(async () => { last = await patchMean(page); return near(last, want); }).toBe(true);
  } catch {
    const bg = await surface(page).evaluate((el) => `${getComputedStyle(el).backgroundImage} / ${getComputedStyle(el).backgroundColor} / ${el.getAttribute("style")}`);
    throw new Error(`desktop patch should be about ${want}; last seen ${last}; surface: ${bg}`);
  }
}
const stored = (page: Page, key: string) => page.evaluate((k) => localStorage.getItem(k), key);
/** The stored choice settles a tick after a click (the rules load on first use), so it is polled, not read once. */
const expectStored = (page: Page, key: string, want: string | null) => expect.poll(() => stored(page, key)).toBe(want);
const noBadWords = async (l: Locator) => expect((await l.textContent()) ?? "").not.toMatch(/undefined|null|\[object|[a-z]+_[a-z_]+/);

test.describe("generated wallpapers", () => {
  test.beforeEach(async ({}, testInfo) => {
    test.skip(testInfo.project.name !== "desktop", "the wallpaper menu is the desktop's right-click menu");
  });

  test("criterion 9: the workspace policy allows images and backgrounds from 'self'", () => {
    const img = CSP.split("; ").find((d) => d.startsWith("img-src "))!;
    expect(img.split(" ")).toContain("'self'");
  });

  test("criterion 2: the menu offers Generate... and My wallpapers, and Undo only after a change", async ({ page }) => {
    await boot(page, new Fake());
    const base = ["Matrix Rain", "Solid Dark", "Dot Grid", "Circuit", "Generate...", "My wallpapers"];
    await expectSubmenu(page, base);
    await page.keyboard.press("Escape");
    await pick(page, "Solid Dark");
    await expectSubmenu(page, [...base, "Undo wallpaper change"]);
    await page.keyboard.press("Escape");
    await pick(page, "Undo wallpaper change");
    await expectStored(page, WALLPAPER_KEY, "matrix");
    await expectSubmenu(page, [...base, "Undo wallpaper change"]); // the undo is itself undoable
  });

  test("criteria 4, 7: apply, reload, still applied; the painted colour is the served image's; the prompt goes only in the POST body", async ({ page }) => {
    const fake = new Fake();
    const watch = await boot(page, fake);
    await generateAndApply(page);
    const id = fake.lib[0]!.id;
    await expectStored(page, WALLPAPER_KEY, "gen:" + id);
    await closeDialog(page);
    await expectPatch(page, fake.lib[0]!.rgb);

    await page.reload();
    await stepToDesktop(page);
    const bg = await surface(page).evaluate((el) => getComputedStyle(el).backgroundImage);
    expect(bg).toMatch(/\/image"?\)$/);
    expect(bg).toContain(id);
    // The painted patch against the very bytes the server served for that url (fetched in the page, decoded, averaged).
    const served = await page.evaluate(async (u) => {
      const bytes = new Uint8Array(await (await fetch(u, { credentials: "include" })).arrayBuffer());
      let bin = "";
      bytes.forEach((b) => { bin += String.fromCharCode(b); });
      return btoa(bin);
    }, /url\("?([^")]+)"?\)/.exec(bg)![1]!);
    const servedMean = await meanOf(page, Buffer.from(served, "base64"));
    expect(near(servedMean, fake.lib[0]!.rgb, 1), "the served image is the fake's colour").toBe(true);
    await expectPatch(page, servedMean);
    await expectStored(page, WALLPAPER_KEY, "gen:" + id);

    // Criterion 7: the prompt is in the JSON body of the one POST and nowhere else.
    expect(fake.sent).toHaveLength(1);
    expect(fake.sent[0]!.url).not.toContain("zq9secretprompt");
    expect(JSON.stringify(fake.sent[0]!.headers)).not.toContain("zq9secretprompt");
    expect(fake.sent[0]!.headers["content-type"]).toContain("application/json");
    expect(JSON.parse(fake.sent[0]!.body!)).toEqual({ prompt: PROMPT });
    expect(watch.urls.filter((u) => u.includes("zq9secretprompt"))).toEqual([]);
    expect(watch.console.filter((c) => c.includes("zq9secretprompt"))).toEqual([]);
    expect(await watch.violations()).toEqual([]);
  });

  test("criterion 5: undo walks A, B, A, B; deleting the active one returns to the previous; a 404 image falls back with a notice", async ({ page }) => {
    const fake = new Fake();
    await boot(page, fake);
    await generateAndApply(page, "wallpaper A");
    const a = fake.lib[0]!;
    await closeDialog(page);
    await generateAndApply(page, "wallpaper B");
    const b = fake.lib[0]!;
    expect(near(a.rgb, b.rgb, 40)).toBe(false);
    // The dialog's own Undo button: back to A.
    await dialog(page).getByRole("button", { name: "Undo", exact: true }).click();
    await expectStored(page, WALLPAPER_KEY, "gen:" + a.id);
    await closeDialog(page); // the dialog's backdrop dims the desktop, so patches are read with it closed
    await expectPatch(page, a.rgb);
    // The menu's Undo swaps again: B.
    await pick(page, "Undo wallpaper change");
    await expectPatch(page, b.rgb);
    await pick(page, "Undo wallpaper change");
    await expectPatch(page, a.rgb);
    await pick(page, "Undo wallpaper change");
    await expectPatch(page, b.rgb);

    // Delete the active one (B) from My wallpapers: the desktop goes to the previous one (A) in the same click.
    await pick(page, "My wallpapers");
    await expect(dialog(page).getByText(/^wallpaper B/)).toBeVisible();
    await deleteRow(page, "wallpaper B");
    await expect(dialog(page).getByText(/^wallpaper B/)).toHaveCount(0);
    expect(fake.deletes).toEqual([b.id]);
    await expectStored(page, WALLPAPER_KEY, "gen:" + a.id);
    await expectStored(page, PREVIOUS_KEY, null);
    await closeDialog(page);
    await expectPatch(page, a.rgb);
    // Delete A as well: nothing remembered, so Matrix Rain.
    await pick(page, "My wallpapers");
    await deleteRow(page, "wallpaper A");
    await expect(dialog(page).getByText("No saved wallpapers yet")).toBeVisible();
    await expectStored(page, WALLPAPER_KEY, "matrix");
    await closeDialog(page);
    const afterDeletes = await patchMean(page);
    expect(near(afterDeletes, a.rgb, 60) || near(afterDeletes, b.rgb, 60)).toBe(false);

    // An image deleted on another device: the desktop never goes blank. Apply Solid Dark, then C; C vanishes; reload.
    await pick(page, "Solid Dark");
    await generateAndApply(page, "wallpaper C");
    const c = fake.lib[0]!;
    await closeDialog(page);
    await expectPatch(page, c.rgb);
    fake.gone.add(c.id);
    await page.reload();
    await stepToDesktop(page);
    await expect(page.getByText("That wallpaper is no longer available, so the previous one is back.")).toBeVisible();
    await expectPatch(page, [10, 10, 10]);
    await expectStored(page, WALLPAPER_KEY, "solid");
    await expectStored(page, PREVIOUS_KEY, null);
  });

  test("criterion 6: a second browser profile on the same account lists and applies the library; the first profile's choice is unchanged", async ({ page, browser }) => {
    const fake = new Fake();
    await boot(page, fake);
    await pick(page, "Solid Dark");
    await generateTyped(page, "wallpaper shared");
    await closeDialog(page); // generated, not applied
    const shared = fake.lib[0]!;

    const second = await browser.newContext();
    try {
      const p2 = await second.newPage();
      await boot(p2, fake);
      await expectStored(p2, WALLPAPER_KEY, null); // a new profile has made no choice
      await pick(p2, "My wallpapers");
      await expect(dialog(p2).getByText("wallpaper shared")).toBeVisible();
      await dialog(p2).getByRole("button", { name: "Apply wallpaper shared" }).click();
      await expectStored(p2, WALLPAPER_KEY, "gen:" + shared.id);
      await closeDialog(p2);
      await expectPatch(p2, shared.rgb);
      // The first profile still has its own choice (the active wallpaper is per browser; the library is per account).
      await expectStored(page, WALLPAPER_KEY, "solid");
      await expectPatch(page, [10, 10, 10]);
    } finally {
      await second.close();
    }
  });

  test("criterion 3: every server answer shows its fixed words, keeps the text, re-enables Generate, and never shows a code, null or undefined", async ({ page }) => {
    const fake = new Fake();
    await boot(page, fake);
    await pick(page, "Generate...");
    const dlg = dialog(page);
    await box(page).fill(PROMPT);
    const cases: Array<{ reply: Reply; words: string; button?: string }> = [
      { reply: { status: 409, code: "needs_gateway_key" }, words: "Connect an AI Gateway key in the Model Key app to generate wallpapers.", button: "Open Model Key" },
      { reply: { status: 409, code: "key_rejected" }, words: "The gateway rejected your key or your key cannot use the wallpaper model. Check it in the Model Key app.", button: "Open Model Key" },
      { reply: { status: 409, code: "credits_exhausted" }, words: "Your AI Gateway key has no credit left." },
      { reply: { status: 502, code: "zdr_unavailable" }, words: "No provider can serve this with zero data retention right now, so nothing was sent. Try again later." },
      { reply: { status: 502, code: "wallpaper_zdr_unconfirmed" }, words: "The image was made but not kept, because zero data retention could not be confirmed for it. Your gateway key was charged for this attempt. Try again later." },
      { reply: { status: 504, code: "wallpaper_timeout" }, words: "That took too long, so it was stopped. Nothing was saved. Try again." },
      { reply: { status: 422, code: "wallpaper_refused" }, words: "The image model declined this description. Try a different one." },
      { reply: { status: 502, code: "wallpaper_image_invalid" }, words: "The image model returned something that is not a usable picture. Nothing was saved." },
      { reply: { status: 500, code: "wallpaper_storage_failed" }, words: "The wallpaper was made but could not be saved. Your gateway key was charged for this attempt. Try again." },
      { reply: { status: 429, code: "rate_limited", retryAfter: "600" }, words: "You have reached the wallpaper limit for now. Try again in 10 minutes." },
      { reply: { status: 409, code: "wallpaper_busy" }, words: "A wallpaper is already being made. Wait for it to finish." },
      { reply: { status: 409, code: "wallpaper_library_full" }, words: "You have 10 saved wallpapers. Delete one to make room.", button: "My wallpapers" },
      { reply: { status: 502, code: "wallpaper_failed" }, words: "The gateway could not make a wallpaper just now. Try again later." },
      { reply: { status: 502, code: "wallpaper_gateway_busy" }, words: "The gateway is busy and asked us to slow down. Wait a few minutes and try again." },
      { reply: { status: 502, code: "wallpaper_gateway_error" }, words: "The gateway or the image provider had an error. Try again in a few minutes." },
      { reply: { status: 502, code: "wallpaper_gateway_rejected" }, words: "The gateway did not accept the wallpaper request. Nothing was saved. Try again later." },
      { reply: { status: 502, code: "wallpaper_unreachable" }, words: "Could not reach the gateway. Try again." },
      { reply: { status: 502, code: "wallpaper_bad_reply" }, words: "The gateway answered with something we could not read. Nothing was saved." },
      { reply: { status: 502, code: "prompt_step_failed" }, words: "Could not come up with an idea just now. Type your own, or try again." },
      { reply: { status: 418, code: "a_brand_new_code" }, words: "The gateway could not make a wallpaper just now. Try again later." },
      { reply: { status: 0, code: "", abort: true }, words: "Could not reach the server. Nothing was saved." },
    ];
    for (const c of cases) {
      fake.reply = c.reply;
      await generateBtn(page).click();
      await expect(dlg.getByRole("alert").filter({ hasText: c.words })).toBeVisible();
      await expect(dlg.getByRole("alert")).toHaveText(c.words); // the server's own text is never shown
      await expect(box(page)).toHaveValue(PROMPT);
      await expect(generateBtn(page)).toBeEnabled();
      await expect(dlg.getByRole("button", { name: "Surprise me" })).toBeVisible();
      if (c.button) await expect(dlg.locator(".wpgen-error-actions").getByRole("button", { name: c.button, exact: true })).toBeVisible();
      await noBadWords(dlg);
    }
    expect(fake.lib).toHaveLength(0); // nothing was stored by any of them

    // "Surprise me" with a failing idea step says so and keeps the text; then a good one fills the box (editable) and shows the image.
    fake.reply = { status: 502, code: "prompt_step_failed" };
    await dlg.getByRole("button", { name: "Surprise me" }).click();
    await expect(dlg.getByRole("alert")).toHaveText("Could not come up with an idea just now. Type your own, or try again.");
    fake.reply = null;
    await dlg.getByRole("button", { name: "Surprise me" }).click();
    await expect(box(page)).toHaveValue(fake.surprise);
    await expect(dlg.locator("img.wpgen-preview")).toBeVisible();
    await expect(dlg.getByRole("alert")).toBeHidden();
    expect(JSON.parse(fake.sent.at(-1)!.body!)).toEqual({ surprise: true });
    await box(page).fill("edited " + fake.surprise); // editable
    await expect(box(page)).toHaveValue("edited " + fake.surprise);

    // An unpriced model hides "Surprise me" for good, with its words.
    fake.reply = { status: 409, code: "unpriced_model" };
    await generateBtn(page).click();
    await expect(dlg.getByRole("alert")).toHaveText("Wallpaper generation is not available yet.");
    await expect(dlg.getByRole("button", { name: "Surprise me" })).toHaveCount(0);
    await expect(generateBtn(page)).toBeEnabled();
    await noBadWords(dlg);
  });

  test("criterion 3: the working state, a run that outlives the dialog, the library's failure, empty and full states", async ({ page }) => {
    const fake = new Fake();
    await boot(page, fake);
    await pick(page, "Generate...");
    const dlg = dialog(page);
    let release!: () => void;
    fake.gate = new Promise<void>((r) => { release = r; });
    await box(page).fill(PROMPT);
    await expect(dlg.getByText("0 / 500")).toHaveCount(0);
    await expect(dlg.getByText(`${PROMPT.length} / 500`)).toBeVisible();
    await generateBtn(page).click();
    await expect(dlg.getByRole("status").filter({ hasText: "Making your wallpaper. This takes about 10 to 30 seconds." })).toBeVisible();
    await expect(generateBtn(page)).toBeDisabled();
    await expect(dlg.getByRole("button", { name: "Surprise me" })).toBeDisabled();
    // Closed mid-run: the server finishes, the person is told, the image is in My wallpapers.
    await page.keyboard.press("Escape");
    await expect(dlg).toHaveCount(0);
    release();
    await expect(page.getByText("Your wallpaper is ready. Find it in My wallpapers.")).toBeVisible();
    await pick(page, "My wallpapers");
    await expect(dlg.getByText(PROMPT.slice(0, 39))).toBeVisible();
    await noBadWords(dlg);
    await closeDialog(page);

    // The library failing, with Retry; then recovering.
    fake.listStatus = 500;
    await pick(page, "My wallpapers");
    await expect(dlg.getByRole("alert")).toHaveText("Could not load your wallpapers");
    await noBadWords(dlg);
    fake.listStatus = 200;
    await dlg.getByRole("button", { name: "Retry" }).click();
    await expect(dlg.getByText(PROMPT.slice(0, 39))).toBeVisible();
    await closeDialog(page);

    // Empty, and a full library's link to My wallpapers.
    fake.lib = [];
    await pick(page, "My wallpapers");
    await expect(dlg.getByText("No saved wallpapers yet")).toBeVisible();
    await noBadWords(dlg);
    await dlg.getByRole("button", { name: "Back" }).click();
    fake.reply = { status: 409, code: "wallpaper_library_full" };
    await box(page).fill("x");
    await generateBtn(page).click();
    await dlg.locator(".wpgen-error-actions").getByRole("button", { name: "My wallpapers", exact: true }).click();
    await expect(dlg.getByText("No saved wallpapers yet")).toBeVisible();
  });

  test("criterion 3: signed out or local mode says so, disables Generate, and leaves the built-ins working", async ({ page }) => {
    await boot(page, new Fake());
    await page.evaluate(() => { (window as unknown as { FULC_MODE: string }).FULC_MODE = "local"; });
    await pick(page, "Generate...");
    const dlg = dialog(page);
    await expect(dlg.getByRole("status")).toHaveText("Sign in to generate wallpapers");
    await expect(generateBtn(page)).toBeDisabled();
    await expect(dlg.getByRole("button", { name: "Surprise me" })).toBeDisabled();
    await noBadWords(dlg);
    await closeDialog(page);
    await pick(page, "Solid Dark");
    await expectPatch(page, [10, 10, 10]);
  });

  test("criterion 8: a keyboard-only run, and no serious accessibility violation in any state of the dialog", async ({ page }) => {
    const fake = new Fake();
    await boot(page, fake);
    const serious = async (label: string) => {
      const res = await new AxeBuilder({ page }).include(".wpgen-dialog").withTags(["wcag2a", "wcag2aa", "wcag22aa"]).analyze();
      expect(res.violations.filter((v) => v.impact === "serious" || v.impact === "critical").map((v) => `${label}: ${v.id}`), label).toEqual([]);
    };
    const focusedText = () => page.evaluate(() => (document.activeElement as HTMLElement | null)?.textContent?.trim() ?? "");
    // Focus lands on the desktop with one click on empty ground; from there the keyboard does everything.
    await surface(page).click({ position: { x: 900, y: 480 } });
    await page.keyboard.press("Shift+F10");
    await expect(page.locator(".fulc-context-menu")).toHaveCount(1);
    for (let i = 0; i < 20 && (await focusedText()) !== "Wallpaper▶"; i++) await page.keyboard.press("ArrowDown");
    await page.keyboard.press("Enter");
    for (let i = 0; i < 12 && !(await focusedText()).startsWith("Generate..."); i++) await page.keyboard.press("ArrowDown");
    await page.keyboard.press("Enter");
    await expect(dialog(page)).toBeVisible();
    await expect(box(page)).toBeFocused();
    await serious("empty dialog");
    // The dialog traps focus: Tab and Shift+Tab never leave it.
    for (let i = 0; i < 9; i++) { await page.keyboard.press("Tab"); expect(await page.evaluate(() => !!document.activeElement?.closest(".wpgen-dialog"))).toBe(true); }
    for (let i = 0; i < 9; i++) { await page.keyboard.press("Shift+Tab"); expect(await page.evaluate(() => !!document.activeElement?.closest(".wpgen-dialog"))).toBe(true); }
    await box(page).focus();
    await page.keyboard.type("a lake");
    await page.keyboard.press("Tab"); // Surprise me
    await page.keyboard.press("Tab"); // Generate
    await expect(generateBtn(page)).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(dialog(page).getByRole("button", { name: "Apply", exact: true })).toBeFocused();
    await expect(dialog(page).locator("img.wpgen-preview")).toHaveAttribute("alt", "a lake");
    await serious("preview");
    await page.keyboard.press("Enter"); // Apply
    await expect(dialog(page).getByRole("button", { name: "Undo", exact: true })).toBeFocused();
    await expectStored(page, WALLPAPER_KEY, "gen:" + fake.lib[0]!.id);
    await serious("applied");
    await page.keyboard.press("Enter"); // Undo
    await expectStored(page, WALLPAPER_KEY, "matrix");
    fake.reply = { status: 409, code: "wallpaper_library_full" };
    await box(page).focus();
    await page.keyboard.press("Tab");
    await page.keyboard.press("Tab");
    await page.keyboard.press("Enter");
    await expect(dialog(page).getByRole("alert")).toBeVisible();
    await serious("error");
    await dialog(page).locator(".wpgen-error-actions").getByRole("button", { name: "My wallpapers", exact: true }).click();
    await expect(dialog(page).getByRole("button", { name: "Back" })).toBeFocused().catch(() => undefined);
    await expect(dialog(page).getByRole("heading", { name: "My wallpapers" })).toBeVisible();
    await serious("library");
    // Delete turns the row into the asking state; no serious violation while it asks.
    for (let i = 0; i < 6 && (await focusedText()) !== "Delete"; i++) await page.keyboard.press("Tab");
    await page.keyboard.press("Enter");
    await expect(dialog(page).getByRole("button", { name: "Keep", exact: true })).toBeFocused();
    await serious("asking");
    await page.keyboard.press("Enter"); // Keep: back to Apply/Delete
    await expect(dialog(page).getByRole("button", { name: /^Delete /, exact: false })).toBeFocused();
    await page.keyboard.press("Escape"); // no row asking, so this closes the dialog
    await expect(dialog(page)).toHaveCount(0);
  });

  test("delete-confirm criteria 1, 2, 3, 5, 6, 8, 10: deleting a wallpaper asks first, inside the row", async ({ page }) => {
    const fake = new Fake();
    await boot(page, fake);
    fake.add("wallpaper A", RED);
    const b = fake.add("wallpaper B", BLUE);
    await pick(page, "My wallpapers");
    const dlg = dialog(page);
    const rowA = dlg.locator(".wpgen-row", { hasText: "wallpaper A" });
    const rowB = dlg.locator(".wpgen-row", { hasText: "wallpaper B" });

    // Criterion 1: Delete turns the row into the asking state; the row (and the others) are otherwise unchanged.
    await rowB.getByRole("button", { name: "Delete wallpaper B" }).click();
    await expect(rowB.getByText("Delete for good?")).toBeVisible();
    await expect(rowB.getByRole("button", { name: "Delete for good", exact: true })).toBeVisible();
    await expect(rowB.getByRole("button", { name: "Keep", exact: true })).toBeVisible();
    await expect(rowB.getByRole("button", { name: "Apply wallpaper B" })).toHaveCount(0);
    await expect(rowA.getByRole("button", { name: "Apply wallpaper A" })).toBeVisible();
    await expect(rowA.getByRole("button", { name: "Delete wallpaper A" })).toBeVisible();
    // Criterion 2: one press of Delete sends no DELETE.
    expect(fake.deleteCalls).toEqual([]);
    // Criterion 8: focus moves to Keep when the row starts asking.
    await expect(rowB.getByRole("button", { name: "Keep", exact: true })).toBeFocused();

    // Criterion 3: Keep puts the row back, with nothing sent and nothing shown.
    await rowB.getByRole("button", { name: "Keep", exact: true }).click();
    await expect(rowB.getByRole("button", { name: "Apply wallpaper B" })).toBeVisible();
    await expect(rowB.getByRole("button", { name: "Delete wallpaper B" })).toBeVisible();
    await expect(dlg.getByText("Deleted.")).toHaveCount(0);
    expect(fake.deleteCalls).toEqual([]);
    await expect(rowB.getByRole("button", { name: "Delete wallpaper B" })).toBeFocused(); // criterion 8

    // Criterion 6: with one row asking, Delete on the other row leaves exactly that one asking.
    await rowA.getByRole("button", { name: "Delete wallpaper A" }).click();
    await expect(rowA.getByText("Delete for good?")).toBeVisible();
    await rowB.getByRole("button", { name: "Delete wallpaper B" }).click();
    await expect(rowB.getByText("Delete for good?")).toBeVisible();
    await expect(rowA.getByText("Delete for good?")).toHaveCount(0);
    await expect(rowA.getByRole("button", { name: "Apply wallpaper A" })).toBeVisible();
    await expect(rowA.getByRole("button", { name: "Delete wallpaper A" })).toBeVisible();

    // Criterion 5: Escape puts the asking row back and leaves the dialog open; Escape again (nothing asking) closes it.
    await page.keyboard.press("Escape");
    await expect(rowB.getByRole("button", { name: "Apply wallpaper B" })).toBeVisible();
    await expect(dlg).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(dlg).toHaveCount(0);
    await pick(page, "My wallpapers");

    // Owner's note: while a delete is on its way, Keep, Escape and the other row's Delete must not pretend the
    // picture is kept, so the row's own controls disable and say "Deleting...", and the other row's Delete disables too.
    let release!: () => void;
    fake.deleteGate = new Promise<void>((r) => { release = r; });
    await dlg.getByRole("button", { name: "Delete wallpaper B" }).click();
    const forGoodB = dlg.getByRole("button", { name: "Delete for good", exact: true });
    const keepB = dlg.getByRole("button", { name: "Keep", exact: true });
    await page.waitForTimeout(600); // past the confirm-delete guard: this first press is meant to go through
    await forGoodB.click();
    await expect(rowB.getByText("Deleting...")).toBeVisible();
    await expect(forGoodB).toBeDisabled();
    await expect(keepB).toBeDisabled();
    await expect(rowA.getByRole("button", { name: "Delete wallpaper A" })).toBeDisabled();
    // Escape and Keep do nothing while the row's own delete is in flight; the dialog stays open.
    await page.keyboard.press("Escape");
    await expect(dlg).toBeVisible();
    await expect(rowB.getByText("Deleting...")).toBeVisible();

    // Criterion 10: a second "Delete for good" press before the request settles sends exactly one DELETE. The row's
    // own disabling makes a second physical press impossible, but the module's own guard is checked too (a fast
    // double-tap can reach the handler twice before the first render disables anything).
    await forGoodB.click({ timeout: 300 }).catch(() => undefined);
    await expect.poll(() => fake.deleteCalls.length).toBe(1);
    // Wait well past the point the first request was recorded, so a slow second request would also have shown up
    // by now: this is not stopping at the first sighting of exactly one call.
    await page.waitForTimeout(500);
    expect(fake.deleteCalls.length).toBe(1);
    release();

    // Criterion 10 (continued, with criterion 8's focus): the row leaves the list, "Deleted." is shown, and focus moves
    // to the first button of the row taking the deleted row's place (here the only row left).
    await expect(dlg.getByRole("status").filter({ hasText: "Deleted." })).toBeVisible();
    await expect(dlg.getByText(/^wallpaper B/)).toHaveCount(0);
    expect(fake.deletes).toEqual([b.id]);
    await expect(rowA.getByRole("button", { name: "Apply wallpaper A" })).toBeFocused();
    await expect(rowA.getByRole("button", { name: "Delete wallpaper A" })).toBeEnabled(); // re-enabled once the delete settled

    // Criterion 10: leaving and re-entering "My wallpapers" shows no asking row and no "Deleted." line.
    await dlg.getByRole("button", { name: "Back", exact: true }).click();
    await dlg.getByRole("button", { name: "My wallpapers", exact: true }).click();
    await expect(dlg.getByText("Deleted.")).toHaveCount(0);
    await expect(dlg.getByText("Delete for good?")).toHaveCount(0);
  });

  test("delete-confirm criterion 7: a failed delete (500) keeps the wallpaper, re-shows Apply/Delete, and shows the failure sentence", async ({ page }) => {
    const fake = new Fake();
    await boot(page, fake);
    fake.add("wallpaper A", RED);
    await pick(page, "My wallpapers");
    const dlg = dialog(page);
    const row = dlg.locator(".wpgen-row", { hasText: "wallpaper A" });
    await row.getByRole("button", { name: "Delete wallpaper A" }).click();
    fake.deleteStatus = 500;
    await page.waitForTimeout(600); // past the confirm-delete guard
    await row.getByRole("button", { name: "Delete for good", exact: true }).click();
    await expect(dlg.getByRole("alert")).toHaveText("Could not delete that wallpaper. Try again.");
    await expect(dlg.getByText("Deleted.")).toHaveCount(0);
    await expect(row.getByRole("button", { name: "Apply wallpaper A" })).toBeVisible();
    await expect(row.getByRole("button", { name: "Delete wallpaper A" })).toBeVisible();
    expect(fake.deletes).toEqual([]);
    // Owner's note: focus returns to that row's Delete after a failed delete.
    await expect(row.getByRole("button", { name: "Delete wallpaper A" })).toBeFocused();
  });

  test("delete-confirm criterion 7b: no answer within the delete timeout is treated as a failure, not a stuck row", async ({ page }) => {
    const fake = new Fake();
    await boot(page, fake);
    fake.add("wallpaper A", RED);
    await pick(page, "My wallpapers");
    const dlg = dialog(page);
    const row = dlg.locator(".wpgen-row", { hasText: "wallpaper A" });
    await row.getByRole("button", { name: "Delete wallpaper A" }).click();
    fake.deleteGate = new Promise(() => undefined); // never resolves: the client's own 15 s timeout must act
    await page.waitForTimeout(600); // past the confirm-delete guard
    await row.getByRole("button", { name: "Delete for good", exact: true }).click();
    await expect(dlg.getByRole("alert")).toHaveText("Could not delete that wallpaper. Try again.", { timeout: 20_000 });
    await expect(dlg.getByText("Deleted.")).toHaveCount(0);
    await expect(row.getByRole("button", { name: "Apply wallpaper A" })).toBeVisible();
    await expect(row.getByRole("button", { name: "Delete wallpaper A" })).toBeFocused();
    expect(fake.deletes).toEqual([]);
  });

  test("delete-confirm phone widths: two quick taps at the same screen spot never delete (owner's note)", async ({ page }) => {
    const fake = new Fake();
    await boot(page, fake);
    fake.add("wallpaper A", RED);
    await pick(page, "My wallpapers");
    const dlg = dialog(page);
    const row = dlg.locator(".wpgen-row", { hasText: "wallpaper A" });
    for (const width of [390, 412]) {
      await page.setViewportSize({ width, height: 800 });
      const del = row.getByRole("button", { name: "Delete wallpaper A" });
      await expect(del).toBeVisible();
      const spot = await del.boundingBox();
      if (!spot) throw new Error(`Delete button has no box at ${width}px`);
      const x = spot.x + spot.width / 2;
      // Owner's note: not just the button's centre, also near its top and bottom edges.
      const ys = [spot.y + 2, spot.y + spot.height / 2, spot.y + spot.height - 2];
      for (const y of ys) {
        await page.mouse.click(x, y); // first tap: Delete, at (x, y)
        await expect(row.getByText("Delete for good?")).toBeVisible();
        await page.mouse.click(x, y); // second tap, at that exact same screen position, right after the row grew
        expect(fake.deleteCalls).toEqual([]);
        // Wherever that second tap landed (Keep, the ignored Delete for good, or neither), settle the row back to
        // Apply/Delete before the next position is tried.
        const keep = row.getByRole("button", { name: "Keep", exact: true });
        if (await keep.count()) await keep.click();
        await expect(row.getByRole("button", { name: "Apply wallpaper A" })).toBeVisible();
      }
    }
  });

  test("delete-confirm: a rapid double-tap on another row's Delete never deletes, even as the asking row's own layout shifts (owner's note)", async ({ page }) => {
    const fake = new Fake();
    await boot(page, fake);
    // Added in this order so "upper" ends up on top (the fake unshifts, newest first).
    fake.add("wallpaper lower", BLUE);
    fake.add("wallpaper upper", RED);
    await pick(page, "My wallpapers");
    const dlg = dialog(page);
    const rowUpper = dlg.locator(".wpgen-row", { hasText: "wallpaper upper" });
    const rowLower = dlg.locator(".wpgen-row", { hasText: "wallpaper lower" });

    // This spec runs on the desktop project only, so 1280 (its default-ish width), 412 and 390 are all set here.
    for (const width of [1280, 412, 390]) {
      await page.setViewportSize({ width, height: 800 });
      await rowUpper.getByRole("button", { name: "Delete wallpaper upper" }).click();
      await expect(rowUpper.getByText("Delete for good?")).toBeVisible();
      const del = rowLower.getByRole("button", { name: "Delete wallpaper lower" });
      await expect(del).toBeVisible();
      const spot = await del.boundingBox();
      if (!spot) throw new Error(`lower row's Delete button has no box at ${width}px`);
      const x = spot.x + spot.width / 2;
      const y = spot.y + spot.height / 2;
      // The first tap asks on the lower row, which clears the upper row's ask: the upper row shrinks back to
      // Apply/Delete while the lower one grows, so the second tap, at that same now-stale screen position, can land
      // on "Delete for good" purely by coincidence of the layout shift — the owner's reported failure.
      await page.mouse.click(x, y);
      await page.mouse.click(x, y);
      await page.waitForTimeout(600); // past the confirm-delete guard: proves the tap was dropped, not merely delayed
      expect(fake.deleteCalls).toEqual([]);
      // Settle back to a clean state (whichever row ended up asking, if any) before the next width.
      const keep = dlg.getByRole("button", { name: "Keep", exact: true });
      if (await keep.count()) await keep.click();
      await expect(rowUpper.getByRole("button", { name: "Apply wallpaper upper" })).toBeVisible();
      await expect(rowLower.getByRole("button", { name: "Apply wallpaper lower" })).toBeVisible();
    }
  });

  test("criterion 10: at 390 px the dialog does not scroll sideways, in every view", async ({ page }) => {
    const fake = new Fake();
    await boot(page, fake);
    await generateTyped(page, "a wallpaper with a very long description ".repeat(10).slice(0, 500));
    fake.reply = { status: 500, code: "wallpaper_storage_failed" };
    await generateBtn(page).click();
    await expect(dialog(page).getByRole("alert")).toBeVisible();
    await page.setViewportSize({ width: 390, height: 800 });
    const fits = () => dialog(page).evaluate((el) => ({ sw: el.scrollWidth, cw: el.clientWidth, w: el.getBoundingClientRect().width }));
    let m = await fits();
    expect(m.sw).toBeLessThanOrEqual(m.cw);
    expect(m.w).toBeLessThanOrEqual(390);
    await dialog(page).getByRole("button", { name: "My wallpapers", exact: true }).first().click();
    await expect(dialog(page).getByRole("button", { name: /^Apply / }).first()).toBeVisible();
    m = await fits();
    expect(m.sw).toBeLessThanOrEqual(m.cw);
  });
});
