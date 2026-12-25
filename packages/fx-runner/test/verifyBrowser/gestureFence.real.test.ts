import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { findChromium, launchDriver, type PageDriver } from "../../src/verifyBrowser/driver.js";
import { parseBase } from "../../src/verifyBrowser/pin.js";
import { chromiumSandboxRefused } from "../helpers/chromiumSandbox.js";
import { tempDir } from "../helpers/tempTree.js";
import { tmpRoot } from "../helpers/tmpRoot.js";
import { useSourcePlaywright } from "./sourceLoader.js";

/**
 * A right-click and a key reach no more than a click does. The page is built to tempt them: fields and controls a click refuses, a button under a layer, a region that
 * is full or that something jumps onto as the pointer arrives. Each control counts what reaches it in the page's title, which the page text then shows.
 */
const EXE = findChromium(process.env);
const PAGE = `<!doctype html><meta charset=utf-8><title>t</title>
<style>body{margin:0} div[role=region]{width:300px;height:100px;position:relative} #full b{position:absolute;inset:0} #cover{position:absolute;left:0;top:0;width:200px;height:40px;background:#000}</style>
<output id=log>log:</output>
<p><input type=password aria-label=Secret value=abc> <input type=file aria-label=Upload> <a href="/x" download aria-label=Report>Report</a></p>
<div style="position:relative;height:40px"><button id=under onclick="note('under')">Under</button><div id=cover></div></div>
<button onclick="note('plain')">Plain</button>
<div role=region aria-label=Open id=open></div>
<div role=region aria-label=Full id=full><b onclick="note('child')"></b></div>
<div role=region aria-label=Jumpy id=jumpy></div>
<div style="position:relative"><div role=region aria-label=Buried>under</div><div style="position:absolute;inset:0;background:#000"></div></div>
<iframe sandbox title=boxed srcdoc="<input aria-label=inside>" height=40></iframe>
<button id=quiet>Quiet</button>
<button id=opens>Opener</button>
<script>
const note = (w) => { log.textContent += ' ' + w; };
// A menu that shows a moment after the right-click, as one drawn by script does.
opens.addEventListener('contextmenu', (e) => { e.preventDefault(); setTimeout(() => { const m = document.createElement('div'); m.setAttribute('role', 'menu'); m.textContent = 'Rename'; document.body.append(m); }, 200); });
for (const el of [document.getElementById('open'), document.getElementById('jumpy')]) el.addEventListener('contextmenu', (e) => { e.preventDefault(); note('menu-' + el.id); });
// Something lands on the region as the pointer gets there, after the bare spot was chosen.
jumpy.addEventListener('pointerover', () => { if (jumpy.firstChild) return; const b = document.createElement('button'); b.style.cssText = 'position:absolute;inset:0'; b.onmousedown = () => note('jumped'); b.oncontextmenu = () => note('jumped'); jumpy.append(b); }, { once: true });
</script>`;

let app: Server;
let d: PageDriver;
beforeAll(async () => {
  if (EXE === undefined) return;
  useSourcePlaywright();
  app = createServer((_req, res) => res.writeHead(200, { "content-type": "text/html" }).end(PAGE));
  await new Promise<void>((resolve) => app.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(app.address() as AddressInfo).port}`;
  d = await launchDriver({ base: parseBase(base)!, executablePath: EXE, jobDir: tempDir("fence-", tmpRoot()), hostEnv: { PATH: process.env.PATH }, onConsole: () => undefined });
  await d.go(`${base}/`);
}, 60_000);
afterAll(async () => {
  await d?.close();
  app?.close();
});

const refOf = async (name: string): Promise<string> => (await d.scan()).elements.find((e) => e.name === name)!.ref;
const log = async (): Promise<string> => /log:[^\n]*/.exec((await d.scan()).text)![0];
const code = (p: Promise<unknown>): Promise<string> => p.then(() => "done", (e: Error) => e.message);
describe.skipIf(EXE === undefined || chromiumSandboxRefused(EXE))("what a right-click and a key may reach", () => {
  it("right-clicks a bare region, and nothing that fills one or jumps onto it", { timeout: 60_000 }, async () => {
    await d.click(await refOf("Open"), 1, "right");
    expect(await log()).toContain("menu-open");
    // Filled by its own contents, which is not the same as lying under something.
    expect(await code(d.click(await refOf("Full"), 1, "right"))).toBe("no_empty_spot");
    expect(await code(d.click(await refOf("Full"), 1))).toBe("no_empty_spot");
    expect(await code(d.click(await refOf("Buried"), 1))).toBe("covered_element");
    expect(await code(d.click(await refOf("Jumpy"), 1, "right"))).toBe("covered_element");
    expect(await log()).toBe("log: menu-open");
  });

  it("says whether a right-click brought a menu up", { timeout: 60_000 }, async () => {
    expect(await d.click(await refOf("Quiet"), 1, "right")).toEqual({ menu: false });
    expect(await d.click(await refOf("Opener"), 1, "right")).toEqual({ menu: true });
    // The menu that is already up does not count for the next right-click.
    expect(await d.click(await refOf("Quiet"), 1, "right")).toEqual({ menu: false });
    expect(await d.click(await refOf("Quiet"), 1)).toBeUndefined();
  });

  it("refuses a right-click where it refuses a click", { timeout: 60_000 }, async () => {
    for (const name of ["Upload", "Report"]) expect(await code(d.click(await refOf(name), 1, "right")), name).toBe("refused_element");
    expect(await code(d.click(await refOf("Under"), 1, "right"))).toBe("timeout");
  });

  it("gives a password field no key, a download no activation, and a covered or boxed control nothing", { timeout: 120_000 }, async () => {
    const seen: Record<string, string[]> = {};
    await d.click(await refOf("Plain"), 1);
    await d.reload();
    // Tab order: Secret, Upload (two stops at most), Report, Under, Plain, then the frame's field.
    for (let i = 0; i < 9; i += 1) {
      await d.press("Tab");
      for (const key of ["Enter", "Space", "Delete", "ArrowDown", "Shift+F10"]) (seen[key] ??= []).push(await code(d.press(key)));
    }
    // One row for each stop: the password field, the file field, the download link, the covered button, the plain button, the boxed frame.
    expect(seen["Delete"]!.slice(0, 6)).toEqual(["refused_element", "refused_element", "done", "covered_element", "done", "refused_element"]);
    for (const key of ["ArrowDown", "Shift+F10"]) expect(seen[key]!.slice(0, 6), key).toEqual(seen["Delete"]!.slice(0, 6));
    for (const key of ["Enter", "Space"]) expect(seen[key]!.slice(0, 6), key).toEqual(["refused_element", "refused_element", "refused_element", "covered_element", "done", "refused_element"]);
    const after = await log();
    expect(after).not.toContain("under");
    expect(await code(d.press("F5"))).toBe("refused_key");
    expect(await code(d.press("Control+a"))).toBe("refused_key");
  });
});
