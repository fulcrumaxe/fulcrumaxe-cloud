import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { redactShapes } from "@fulcrumaxe/runner-protocol";
import { findChromium, launchDriver } from "../../src/verifyBrowser/driver.js";
import { parseBase, type BasePin } from "../../src/verifyBrowser/pin.js";
import { pageRedactor, redactingDriver } from "../../src/verifyBrowser/sandbox.js";
import { snapshotBody } from "../../src/verifyBrowser/snapshot.js";
import { chromiumSandboxRefused } from "../helpers/chromiumSandbox.js";
import { tmpRoot } from "../helpers/tmpRoot.js";
import { SPLIT_SHAPES } from "./planted.js";
import { useSourcePlaywright } from "./sourceLoader.js";

/** Item 444: a snapshot of the places that hold a text, against a real Chromium. */
const EXE = findChromium(process.env);
const NO_SANDBOX = chromiumSandboxRefused(EXE);
useSourcePlaywright();

const card = (title: string): string => `<article><h3><button>${title}</button></h3><span>Triaged</span> <span>issue</span><button>Close</button></article>`;
const PAGE = `<!doctype html><body><section><h2>Board</h2>${Array.from({ length: 120 }, (_, i) => card(`Item ${i} to do`)).join("")}${card("Practice item <em>ab12</em>")}<article style="display:none">Practice item gone</article><p style="visibility:hidden">Practice item unseen</p><input type="password" value="Practice item word"></section></body>`;

const SECRET = `<!doctype html><body><ul><li>Owner row <button>someone.private@example.com</button></li><li>Owner row <span>other.private</span><span>@example.com</span></li><li>Owner row <button aria-label="label.private@example.com">x</button></li><li>A private note</li></ul></body>`;
const BARE = `<!doctype html><body>Words straight in the body <button>Go</button><p>${"long ".repeat(1_500)}the far end</p></body>`;
const HUGE = `<!doctype html><body><ul><li>${"wide ".repeat(50_000)}needle words</li></ul></body>`;

let app: Server;
let base: BasePin;
let work = "";
beforeAll(async () => {
  work = mkdtempSync(path.join(tmpRoot(), "pw-find-"));
  app = createServer((req, res) => res.writeHead(200, { "content-type": "text/html" }).end(req.url === "/secret" ? SECRET : req.url === "/bare" ? BARE : req.url === "/huge" ? HUGE : PAGE));
  await new Promise<void>((resolve) => app.listen(0, "127.0.0.1", resolve));
  base = parseBase(`http://127.0.0.1:${(app.address() as AddressInfo).port}`)!;
});
afterAll(async () => {
  app?.closeAllConnections();
  await new Promise<void>((resolve) => (app ? app.close(() => resolve()) : resolve()));
  if (work !== "") rmSync(work, { recursive: true, force: true });
});

describe.skipIf(EXE === undefined || NO_SANDBOX)("a snapshot around a text", () => {
  it("lists the card that holds it, which the whole page's list leaves out, with a ref that works", { timeout: 60_000 }, async () => {
    const d = await launchDriver({ base, executablePath: EXE!, jobDir: mkdtempSync(path.join(work, "job-")), hostEnv: { PATH: process.env.PATH }, ownApp: true, onConsole: () => undefined });
    try {
      await d.go(`${base.origin}/`);
      const whole = await d.scan();
      expect(whole.elements.some((e) => e.name.includes("Practice"))).toBe(false);
      expect(whole.found).toBeUndefined();
      // Over two elements, and in another case.
      const part = await d.scan("practice item AB12");
      expect(part.found).toBe(1);
      expect((await d.scan("item unseen")).found).toBe(0);
      expect((await d.scan("item word")).found).toBe(0);
      const part2 = await d.scan("practice item ab12");
      expect(part2.elements.map((e) => e.name)).toEqual(["Practice item ab12", "Practice item ab12", "Close"]);
      expect(snapshotBody(part2.elements, part2.text, part2.omitted).text.split("--- page text ---")[1]!.trim()).toBe("Practice item ab12\nTriaged issue Close");
      await d.click(part2.elements[2]!.ref);
      // Several that match are counted, not one picked: up to 50, which is then said as "50 or more".
      const many = await d.scan("to do");
      expect([many.found, many.elements.length]).toEqual([50, 15]);
      expect(await d.scan("nothing of the kind")).toMatchObject({ found: 0, elements: [], text: "" });
      await d.go(`${base.origin}/bare`);
      expect(await d.scan("straight in the body")).toMatchObject({ found: 1, elements: [{ name: "Go" }] });
      // Past the first thousands of characters of a place, behind the masking too.
      expect((await redactingDriver(d, pageRedactor(redactShapes), SPLIT_SHAPES).scan("the far end")).found).toBe(1);
      // A place too long to mask is not compared: it is said to be unchecked, and the page counts as too large.
      await d.go(`${base.origin}/huge`);
      const before = d.tooLarge!();
      const huge = await redactingDriver(d, pageRedactor(redactShapes), SPLIT_SHAPES).scan("needle words");
      expect(huge.found).toBe(0);
      expect(huge.text).toContain("A place too long to search is not listed.");
      expect(d.tooLarge!()).toBeGreaterThan(before);
      await d.go(`${base.origin}/`);
      // The text is the model's: it is data in the script, whatever it holds.
      expect((await d.scan("\"'`</script>\\ ${x}")).found).toBe(0);
    } finally {
      await d.close();
    }
  });
});

describe.skipIf(EXE === undefined || NO_SANDBOX)("a snapshot around a text, behind the masking", () => {
  it("counts no place for a text that is only inside a value the tester is not shown", { timeout: 60_000 }, async () => {
    const d = await launchDriver({ base, executablePath: EXE!, jobDir: mkdtempSync(path.join(work, "job-")), hostEnv: { PATH: process.env.PATH }, ownApp: true, onConsole: () => undefined });
    try {
      const masked = redactingDriver(d, pageRedactor(redactShapes), SPLIT_SHAPES);
      await masked.go(`${base.origin}/secret`);
      // Whole, split over elements, and in a label no one is shown.
      for (const sought of ["someone.private", "private@example", "other.private", "label.private"]) {
        expect(await masked.scan(sought), sought).toMatchObject({ found: 0, elements: [], text: "" });
      }
      const seen = await masked.scan("Owner row");
      expect([seen.found, seen.text.includes("private")]).toEqual([3, false]);
      // One of several places holds the text in the open: that one alone is counted.
      expect((await masked.scan("private")).found).toBe(1);
    } finally {
      await d.close();
    }
  });
});
