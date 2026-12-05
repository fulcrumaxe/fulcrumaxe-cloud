import { checkRedirect, checkUrl, type UrlPolicy } from './urlPolicy.js';
import { WIDTHS, type Box, type Size, type Width } from './tools.js';
import type { CapturePort, Shot } from './loop.js';

/**
 * Page capture for Visual QA, behind two small ports. `BrowserExec` runs ONE fixed script in a locked-down sandbox (production wires it to the runner's sandbox
 * port; that wiring, the sandbox image with a browser, and its egress rule are not in this file). This file builds the one `CapturePort` the loop uses on top
 * of it: it decides what is asked (only commands the tools allow, only addresses the URL policy allows) and it trusts nothing that comes back (a strict
 * parse, a size ceiling, a re-check of the address the page ended on).
 *
 * The script never has page text, a key or a cookie: its whole input is one JSON command (passed as stdin/argv by the port, never spliced into a shell
 * line or into the script), and its whole output is one JSON line.
 */
export interface BrowserExec {
  /** Runs `script` (Node, with a browser library) with `input` on stdin. A throw, a timeout or a non-zero exit all mean "no capture". */
  run(script: string, input: string, opts: { timeoutMs: number }): Promise<{ exitCode: number | null; stdout: string; truncated: boolean }>;
}

/** The longest side of any image sent to the model (the vision call budgets images on this). */
export const MAX_SIDE_PX = 1568;
export const CAPTURE_TIMEOUT_MS = 30_000;
const MAX_IMAGE_BASE64_CHARS = 6_000_000;
const MAX_STDOUT_CHARS = MAX_IMAGE_BASE64_CHARS + 4096;
const MAX_TITLE_CHARS = 200;
const MAX_HREF_CHARS = 2048;
const VIEWPORT_HEIGHT = 900;

export type CaptureCommand =
  | { cmd: 'shot'; url: string; width: Width; viewportHeight: number; maxSide: number; allowedHosts: readonly string[] }
  | { cmd: 'zoom'; url: string; width: Width; viewportHeight: number; region: Box; scale: number; allowedHosts: readonly string[] }
  | { cmd: 'link'; url: string; width: Width; viewportHeight: number; x: number; y: number; allowedHosts: readonly string[] }
  | { cmd: 'click'; url: string; width: Width; viewportHeight: number; x: number; y: number; maxSide: number; allowedHosts: readonly string[] };

/**
 * The script the sandbox runs. A constant: nothing is ever interpolated into it. Every request the page makes is checked against the allowed hosts inside
 * the browser too (https only, listed hosts only); that is a second line, the sandbox's own egress rule is the first.
 */
export const CAPTURE_SCRIPT = `
const chunks = [];
for await (const c of process.stdin) chunks.push(c);
const cmd = JSON.parse(Buffer.concat(chunks).toString('utf8'));
const hostOk = (u) => {
  try {
    const x = new URL(u);
    if (x.protocol !== 'https:' && x.protocol !== 'data:') return false;
    if (x.protocol === 'data:') return true;
    return cmd.allowedHosts.some((e) => (e.startsWith('*.') ? x.hostname.endsWith(e.slice(1)) && x.hostname.length > e.length - 1 : x.hostname === e));
  } catch { return false; }
};
const { chromium } = await import('playwright');
const browser = await chromium.launch();
try {
  // One page per command: zoom loads its own page at the zoom scale, so the image, the title and the final address all come from that one page.
  const open = async (scale) => {
    const ctx = await browser.newContext({ viewport: { width: cmd.width, height: cmd.viewportHeight }, deviceScaleFactor: scale, javaScriptEnabled: true, acceptDownloads: false, serviceWorkers: 'block' });
    await ctx.route('**/*', (r) => (hostOk(r.request().url()) ? r.continue() : r.abort('blockedbyclient')));
    const page = await ctx.newPage();
    await page.goto(cmd.url, { waitUntil: 'networkidle', timeout: 20000 });
    return page;
  };
  const page = await open(cmd.cmd === 'zoom' ? cmd.scale : 1);
  const out = { ok: true };
  if (cmd.cmd === 'link') {
    out.href = await page.evaluate(([x, y]) => { const a = document.elementFromPoint(x, y)?.closest('a[href]'); return a ? a.href : null; }, [cmd.x, cmd.y]);
  } else {
    if (cmd.cmd === 'click') {
      await page.mouse.click(cmd.x, cmd.y);
      await page.waitForLoadState('networkidle', { timeout: 10000 }).catch(() => undefined);
    }
    let buf;
    if (cmd.cmd === 'zoom') {
      const r = cmd.region;
      buf = await page.screenshot({ type: 'png', fullPage: true, clip: { x: r.x, y: r.y, width: r.w, height: r.h } });
      out.w = Math.round(r.w * cmd.scale); out.h = Math.round(r.h * cmd.scale);
    } else {
      const full = await page.evaluate(() => Math.ceil(document.documentElement.scrollHeight));
      const h = Math.max(1, Math.min(full, cmd.maxSide));
      buf = await page.screenshot({ type: 'png', fullPage: true, clip: { x: 0, y: 0, width: cmd.width, height: h } });
      out.w = cmd.width; out.h = h;
    }
    out.mediaType = 'image/png';
    out.base64 = buf.toString('base64');
    out.title = (await page.title()).slice(0, 200);
    out.finalUrl = page.url();
  }
  process.stdout.write(JSON.stringify(out) + '\\n');
} finally {
  await browser.close();
}
`;

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/**
 * The size a PNG says it has, read from its own header, or null when the text is not a PNG. Strict: the base64 must decode and re-encode to the same text (no stray
 * characters, bad padding or line breaks), the 8-byte signature must match, and the first chunk must be a 13-byte IHDR. Only the header is read; the pixels are not decoded.
 */
export function pngSize(base64: string): Size | null {
  const bytes = Buffer.from(base64, 'base64');
  if (bytes.toString('base64') !== base64 || bytes.length < 33) return null;
  if (!bytes.subarray(0, 8).equals(PNG_SIGNATURE) || bytes.readUInt32BE(8) !== 13 || bytes.toString('latin1', 12, 16) !== 'IHDR') return null;
  return { w: bytes.readUInt32BE(16), h: bytes.readUInt32BE(20) };
}

/** Why a capture call produced nothing. Fixed words only; the loop turns any of them into `capture_failed`. */
export class CaptureError extends Error {
  constructor(public readonly reason: 'exec_failed' | 'bad_output' | 'url_refused' | 'bad_request') {
    super(`capture failed: ${reason}`);
    this.name = 'CaptureError';
  }
}

export function sandboxCapture(exec: BrowserExec, startUrl: string, policy: UrlPolicy): CapturePort {
  // The address each width is currently on: the start page until a click moves it. Every move is re-checked by the URL policy.
  const current = new Map<Width, string>();
  const allowedHosts = policy.allowedHosts;

  async function call(cmd: CaptureCommand): Promise<Record<string, unknown>> {
    // A first filter, in our process, on every call: shape, allowlist and what our own DNS lookup says now. It is NOT the defence against DNS rebinding or
    // redirects: the browser in the sandbox does its own lookups and follows redirects. That defence is the sandbox egress rule (public addresses only, at the
    // network layer; FU-540). The address the page ended on is re-checked below for the same reason: a filter, not a guarantee.
    if (!(await checkUrl(cmd.url, policy)).ok) throw new CaptureError('url_refused');
    let res;
    try {
      res = await exec.run(CAPTURE_SCRIPT, JSON.stringify(cmd), { timeoutMs: CAPTURE_TIMEOUT_MS });
    } catch {
      // fx-swallow-ok: the port's error text may hold page or path text; only a fixed reason leaves
      throw new CaptureError('exec_failed');
    }
    if (res.exitCode !== 0 || res.truncated || res.stdout.length > MAX_STDOUT_CHARS) throw new CaptureError('exec_failed');
    let parsed: unknown;
    try {
      parsed = JSON.parse(res.stdout.trim());
    } catch {
      // fx-swallow-ok: unreadable output is a fixed-reason failure
      throw new CaptureError('bad_output');
    }
    if (!isObj(parsed) || parsed.ok !== true) throw new CaptureError('bad_output');
    return parsed;
  }

  const urlFor = (w: Width): string => current.get(w) ?? startUrl;
  const base = (w: Width) => ({ url: urlFor(w), width: w, viewportHeight: VIEWPORT_HEIGHT, allowedHosts });
  const checkWidth = (w: unknown): Width => {
    if (!WIDTHS.includes(w as Width)) throw new CaptureError('bad_request');
    return w as Width;
  };
  const checkInts = (...n: number[]): void => {
    for (const v of n) if (!Number.isInteger(v) || v < 0 || v > 20_000) throw new CaptureError('bad_request');
  };

  async function toShot(w: Width, out: Record<string, unknown>): Promise<Shot> {
    const { base64, mediaType, w: iw, h: ih, title, finalUrl } = out;
    if (mediaType !== 'image/png' || typeof base64 !== 'string' || base64.length === 0 || base64.length > MAX_IMAGE_BASE64_CHARS) throw new CaptureError('bad_output');
    if (!Number.isInteger(iw) || !Number.isInteger(ih) || (iw as number) < 1 || (ih as number) < 1 || Math.max(iw as number, ih as number) > MAX_SIDE_PX) throw new CaptureError('bad_output');
    // The size the script reports drives the coordinate checks and the image token allowance, so it must be the size the image itself says it has.
    const real = pngSize(base64);
    if (real === null || real.w !== iw || real.h !== ih) throw new CaptureError('bad_output');
    // Where the page ended up must still be an address the policy allows (a redirect or a script may have moved it).
    if (typeof finalUrl !== 'string' || !(await checkRedirect(finalUrl, new URL(urlFor(w)), policy)).ok) throw new CaptureError('url_refused');
    current.set(w, finalUrl);
    const size: Size = { w: iw as number, h: ih as number };
    return { width: w, mediaType: 'image/png', base64, size, ...(typeof title === 'string' ? { title: title.slice(0, MAX_TITLE_CHARS) } : {}) };
  }

  return {
    async capture(width) {
      const w = checkWidth(width);
      // A plain recapture restarts from the start page of this run, so a recapture after a click shows the page the person asked about.
      current.delete(w);
      return toShot(w, await call({ cmd: 'shot', ...base(w), maxSide: MAX_SIDE_PX }));
    },
    async zoom(width, region) {
      const w = checkWidth(width);
      checkInts(region.x, region.y, region.w, region.h);
      if (region.w < 1 || region.h < 1) throw new CaptureError('bad_request');
      const scale = Math.min(2, MAX_SIDE_PX / Math.max(region.w, region.h));
      const before = urlFor(w);
      const shot = await toShot(w, await call({ cmd: 'zoom', ...base(w), region, scale }));
      current.set(w, before); // a zoom never moves the page
      return shot;
    },
    async linkAt(width, x, y) {
      const w = checkWidth(width);
      checkInts(x, y);
      const out = await call({ cmd: 'link', ...base(w), x, y });
      const href = out.href;
      if (href === null || href === undefined) return null;
      if (typeof href !== 'string' || href.length > MAX_HREF_CHARS) throw new CaptureError('bad_output');
      return href;
    },
    async click(width, x, y) {
      const w = checkWidth(width);
      checkInts(x, y);
      return toShot(w, await call({ cmd: 'click', ...base(w), x, y, maxSide: MAX_SIDE_PX }));
    },
  };
}
