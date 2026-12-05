import vm from 'node:vm';
import { describe, expect, it } from 'vitest';
import { CAPTURE_SCRIPT, CaptureError, MAX_SIDE_PX, sandboxCapture, type BrowserExec, type CaptureCommand, type UrlPolicy } from '../src/index.js';

const START = 'https://forge.fulcrumaxe.dev/';
const POLICY: UrlPolicy = { allowedHosts: ['forge.fulcrumaxe.dev', '*.fulcrumaxe.dev'], lookup: async () => [{ address: '93.184.216.34', family: 4 }] };
/** A PNG header the way a real file starts: signature, then a 13-byte IHDR chunk with the size. (The pixels are not read by the code under test.) */
function png(w: number, h: number, over: { signature?: Buffer; chunk?: string } = {}): string {
  const ihdr = Buffer.alloc(25);
  ihdr.writeUInt32BE(13, 0);
  ihdr.write(over.chunk ?? 'IHDR', 4, 'latin1');
  ihdr.writeUInt32BE(w, 8);
  ihdr.writeUInt32BE(h, 12);
  ihdr[16] = 8;
  ihdr[17] = 2;
  return Buffer.concat([over.signature ?? Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), ihdr, Buffer.from('IEND')]).toString('base64');
}

type Out = Record<string, unknown>;
const shotOut = (over: Out = {}): Out => {
  const o = { w: 390, h: 900, ...over };
  return { ok: true, mediaType: 'image/png', base64: png(o.w as number, o.h as number), title: 'Home', finalUrl: START, ...o };
};
type Scripted = Out | string | Error | { exitCode: number | null; truncated?: boolean; stdout?: string };
const KNOWN_FIELDS = ['cmd', 'url', 'width', 'viewportHeight', 'allowedHosts', 'maxSide', 'region', 'scale', 'x', 'y'];

/** A strict stand-in for the sandbox: it only accepts the fixed script and a command of the exact documented shape, and answers from a script of outputs. */
function strictExec(outputs: Scripted[]) {
  const seen: CaptureCommand[] = [];
  const exec: BrowserExec = {
    async run(script, input, opts) {
      if (script !== CAPTURE_SCRIPT) throw new Error('strict fake: only the fixed script may run');
      if (!(opts.timeoutMs > 0 && opts.timeoutMs <= 60_000)) throw new Error('strict fake: a bounded timeout is required');
      const cmd = JSON.parse(input) as CaptureCommand;
      if (!['shot', 'zoom', 'link', 'click'].includes(cmd.cmd) || ![390, 820, 1280].includes(cmd.width) || !cmd.url.startsWith('https://') || !Array.isArray(cmd.allowedHosts)) throw new Error('strict fake: malformed command');
      if (Object.keys(cmd).some((k) => !KNOWN_FIELDS.includes(k))) throw new Error('strict fake: unknown field');
      seen.push(cmd);
      const next = outputs.shift();
      if (next === undefined) throw new Error('strict fake: unscripted call');
      if (next instanceof Error) throw next;
      if (typeof next === 'string') return { exitCode: 0, stdout: next, truncated: false };
      if ('exitCode' in next) return { exitCode: next.exitCode as number | null, stdout: (next.stdout as string | undefined) ?? '', truncated: (next.truncated as boolean | undefined) ?? false };
      return { exitCode: 0, stdout: JSON.stringify(next) + '\n', truncated: false };
    },
  };
  return { exec, seen };
}
const reasonOf = async (p: Promise<unknown>): Promise<string> => {
  try {
    await p;
  } catch (e) {
    return e instanceof CaptureError ? e.reason : 'other';
  }
  return 'none';
};

describe('the capture script', () => {
  it('compiles as the body of an async function, and holds no interpolation point for input', () => {
    expect(() => new vm.Script(`(async () => {${CAPTURE_SCRIPT}})`)).not.toThrow();
    expect(CAPTURE_SCRIPT).not.toContain('${');
    // The browser also refuses any request outside the allowed hosts.
    expect(CAPTURE_SCRIPT).toContain('blockedbyclient');
    // Every context refuses downloads, and a command loads exactly one page (the zoom page is the page its title and address are read from).
    expect(CAPTURE_SCRIPT.match(/newContext\(/g)).toHaveLength(1);
    expect(CAPTURE_SCRIPT.match(/goto\(/g)).toHaveLength(1);
    expect(CAPTURE_SCRIPT).toContain('acceptDownloads: false');
  });
});

describe('sandboxCapture', () => {
  it('captures a width with the fixed script, the allowed hosts and a capped title', async () => {
    const f = strictExec([shotOut({ title: 'T'.repeat(500) })]);
    const shot = await sandboxCapture(f.exec, START, POLICY).capture(390);
    expect(shot).toMatchObject({ width: 390, mediaType: 'image/png', size: { w: 390, h: 900 }, base64: png(390, 900) });
    expect(shot.title).toHaveLength(200);
    expect(f.seen).toEqual([{ cmd: 'shot', url: START, width: 390, viewportHeight: 900, maxSide: MAX_SIDE_PX, allowedHosts: POLICY.allowedHosts }]);
  });

  it('a hostile start address never reaches the sandbox, and changes no script text', async () => {
    const f = strictExec([shotOut()]);
    for (const bad of ['http://forge.fulcrumaxe.dev/', 'https://evil.example/', "https://forge.fulcrumaxe.dev/'; rm -rf /; '", 'https://169.254.169.254/', 'https://forge.fulcrumaxe.dev:8443/']) {
      const reason = await reasonOf(sandboxCapture(f.exec, bad, POLICY).capture(820));
      // The quote-laden address is a legal same-host path, so it may pass the policy; it is then only ever data inside the JSON command.
      expect(['url_refused', 'none']).toContain(reason);
    }
    expect(f.seen.every((c) => c.url.startsWith('https://forge.fulcrumaxe.dev/'))).toBe(true);
    expect(f.seen.length).toBeLessThanOrEqual(1);
  });

  it('a name that resolves to a private address is refused at every call (rebinding)', async () => {
    let rebound = false;
    const policy: UrlPolicy = { ...POLICY, lookup: async () => [{ address: rebound ? '10.0.0.5' : '93.184.216.34', family: 4 }] };
    const f = strictExec([shotOut(), shotOut()]);
    const cap = sandboxCapture(f.exec, START, policy);
    await cap.capture(390);
    rebound = true;
    expect(await reasonOf(cap.capture(820))).toBe('url_refused');
    expect(f.seen).toHaveLength(1);
  });

  it('a zoom asks for at most MAX_SIDE_PX on its long side and never moves the page', async () => {
    const f = strictExec([shotOut({ finalUrl: 'https://forge.fulcrumaxe.dev/a' }), shotOut({ w: 800, h: 600 }), shotOut({ finalUrl: 'https://forge.fulcrumaxe.dev/a' })]);
    const cap = sandboxCapture(f.exec, START, POLICY);
    await cap.click(390, 1, 1);
    const z = await cap.zoom(390, { x: 0, y: 0, w: 800, h: 600 });
    expect(z.size).toEqual({ w: 800, h: 600 });
    const zoomCmd = f.seen[1]! as Extract<CaptureCommand, { cmd: 'zoom' }>;
    expect(zoomCmd.url).toBe('https://forge.fulcrumaxe.dev/a');
    expect(Math.max(zoomCmd.region.w, zoomCmd.region.h) * zoomCmd.scale).toBeLessThanOrEqual(MAX_SIDE_PX);
    await cap.click(390, 5, 5);
    expect(f.seen[2]!.url).toBe('https://forge.fulcrumaxe.dev/a');
  });

  it('a zoom whose own page ended off the allowlist gives no image, and the page does not move', async () => {
    const f = strictExec([shotOut({ w: 800, h: 600, finalUrl: 'https://evil.example/' }), shotOut({ w: 800, h: 600 })]);
    const cap = sandboxCapture(f.exec, START, POLICY);
    expect(await reasonOf(cap.zoom(390, { x: 0, y: 0, w: 400, h: 300 }))).toBe('url_refused');
    await cap.zoom(390, { x: 0, y: 0, w: 400, h: 300 });
    expect(f.seen.map((c) => c.url)).toEqual([START, START]);
  });

  it('a click moves that width to the page it ends on; a recapture starts again from the start page', async () => {
    const f = strictExec([shotOut({ finalUrl: 'https://docs.fulcrumaxe.dev/x' }), shotOut()]);
    const cap = sandboxCapture(f.exec, START, POLICY);
    await cap.click(820, 10, 10);
    await cap.capture(820);
    expect(f.seen.map((c) => c.url)).toEqual([START, START]);
  });

  it('a page that ends somewhere the policy refuses gives no image', async () => {
    const f = strictExec([shotOut({ finalUrl: 'https://evil.example/' }), shotOut({ finalUrl: 'http://forge.fulcrumaxe.dev/' })]);
    const cap = sandboxCapture(f.exec, START, POLICY);
    expect(await reasonOf(cap.click(390, 1, 1))).toBe('url_refused');
    expect(await reasonOf(cap.capture(390))).toBe('url_refused');
  });

  it('reads a link under a point, null when there is none, and refuses a non-string answer', async () => {
    const f = strictExec([{ ok: true, href: 'https://forge.fulcrumaxe.dev/p' }, { ok: true, href: null }, { ok: true, href: 42 }]);
    const cap = sandboxCapture(f.exec, START, POLICY);
    expect(await cap.linkAt(390, 4, 4)).toBe('https://forge.fulcrumaxe.dev/p');
    expect(await cap.linkAt(390, 4, 4)).toBeNull();
    expect(await reasonOf(cap.linkAt(390, 4, 4))).toBe('bad_output');
  });

  it('refuses a request the tools would never produce, before any sandbox call', async () => {
    const f = strictExec([]);
    const cap = sandboxCapture(f.exec, START, POLICY);
    expect(await reasonOf(cap.capture(500 as 390))).toBe('bad_request');
    expect(await reasonOf(cap.zoom(390, { x: -1, y: 0, w: 10, h: 10 }))).toBe('bad_request');
    expect(await reasonOf(cap.zoom(390, { x: 0, y: 0, w: 0, h: 10 }))).toBe('bad_request');
    expect(await reasonOf(cap.click(390, 1.5, 2))).toBe('bad_request');
    expect(await reasonOf(cap.linkAt(390, 99_999, 2))).toBe('bad_request');
    expect(f.seen).toHaveLength(0);
  });

  it.each([
    ['a non-zero exit', { exitCode: 1, stdout: JSON.stringify(shotOut()) }, 'exec_failed'],
    ['a killed command', { exitCode: null }, 'exec_failed'],
    ['cut output', { exitCode: 0, truncated: true, stdout: JSON.stringify(shotOut()) }, 'exec_failed'],
    ['output that is not JSON', 'not json', 'bad_output'],
    ['ok: false', { ok: false }, 'bad_output'],
    ['a JPEG', shotOut({ mediaType: 'image/jpeg' }), 'bad_output'],
    ['bytes that are not a PNG', shotOut({ base64: 'AAAA' }), 'bad_output'],
    ['a bad PNG signature', shotOut({ base64: png(390, 900, { signature: Buffer.from('NOTAPNG\n') }) }), 'bad_output'],
    ['a first chunk that is not IHDR', shotOut({ base64: png(390, 900, { chunk: 'IDAT' }) }), 'bad_output'],
    ['a header size that differs from the reported size', shotOut({ base64: png(390, 901) }), 'bad_output'],
    ['a header size over the long-side cap (reported size within it)', shotOut({ base64: png(390, 5000) }), 'bad_output'],
    ['base64 with a stray character', shotOut({ base64: png(390, 900).slice(0, 20) + '!' + png(390, 900).slice(20) }), 'bad_output'],
    ['base64 with a line break', shotOut({ base64: png(390, 900).slice(0, 20) + '\n' + png(390, 900).slice(20) }), 'bad_output'],
    ['base64 with the padding cut off', shotOut({ base64: png(390, 900).replace(/=+$/, '').slice(0, -1) }), 'bad_output'],
    ['an image over the long-side cap', shotOut({ w: 390, h: MAX_SIDE_PX + 1 }), 'bad_output'],
    ['a fractional size', shotOut({ w: 390.5 }), 'bad_output'],
    ['a zero size', shotOut({ h: 0 }), 'bad_output'],
    ['an oversize image', shotOut({ base64: png(390, 900) + 'A'.repeat(6_000_001) }), 'bad_output'],
    ['no final address', shotOut({ finalUrl: undefined }), 'url_refused'],
  ] as Array<[string, Scripted, string]>)('%s ends in a fixed reason with nothing kept', async (_n, out, reason) => {
    const f = strictExec([out]);
    expect(await reasonOf(sandboxCapture(f.exec, START, POLICY).capture(390))).toBe(reason);
  });

  it('a throwing sandbox is exec_failed, and its message (which may hold page text or a path) never leaves', async () => {
    const f = strictExec([new Error('secret page text /home/x vck_abc')]);
    try {
      await sandboxCapture(f.exec, START, POLICY).capture(390);
      throw new Error('expected a failure');
    } catch (e) {
      expect(e).toBeInstanceOf(CaptureError);
      expect(JSON.stringify([(e as Error).message, (e as CaptureError).reason])).not.toMatch(/secret|vck_|home/);
    }
  });
});
