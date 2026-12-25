import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { findChromium, launchDriver } from "../../src/verifyBrowser/driver.js";
import { chromiumSandboxRefused } from "../helpers/chromiumSandbox.js";
import { tempDir } from "../helpers/tempTree.js";
import { tmpRoot } from "../helpers/tmpRoot.js";
import { rig, type Rig } from "./harness.js";
import { useSourcePlaywright } from "./sourceLoader.js";

/**
 * The workspace's own page and desktop code, built as it ships, driven ONLY through the tester's tool server: a saved wallpaper is deleted the way a person does it,
 * starting with a right-click on the empty desktop (the only way to "My wallpapers"). The server side is the fixture server plus a small wallpaper collection of the
 * shapes the real routes answer with.
 */
const EXE = findChromium(process.env);
const SKIP = EXE === undefined || chromiumSandboxRefused(EXE);
const WORKSPACE = fileURLToPath(new URL("../../../../apps/workspace", import.meta.url));
const PICTURE = "Practice picture for this check";
const ID = "a0000001-1111-4111-8111-111111111111";
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGOQ0zcBAAETAKPaR4ZBAAAAAElFTkSuQmCC", "base64");
const ROW = { id: ID, label: PICTURE, prompt_source: "typed", width: 256, height: 256, created_at: "2026-12-24T00:00:00.000Z" };

let app: { server: Server; url: string; stop(): Promise<void> } | undefined;
let saved: Array<typeof ROW> = [ROW];
const deletes: string[] = [];

function wallpapers(req: IncomingMessage, res: ServerResponse): boolean {
  const { pathname } = new URL(req.url ?? "/", "http://x");
  const list = "/api/v1/account/wallpapers";
  if (!pathname.startsWith(list)) return false;
  const json = (status: number, body: unknown): void => void res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
  if (pathname === list && req.method === "GET") json(200, { wallpapers: saved, limit: 10 });
  else if (pathname === `${list}/${ID}/image` && saved.length > 0) res.writeHead(200, { "content-type": "image/png" }).end(PNG);
  else if (pathname === `${list}/${ID}` && req.method === "DELETE" && req.headers["content-type"]?.startsWith("application/json")) {
    deletes.push(ID);
    saved = [];
    res.writeHead(204).end();
  } else json(404, { error: { code: "not_found" } });
  return true;
}

beforeAll(async () => {
  if (SKIP) return;
  useSourcePlaywright();
  const dist = path.join(tempDir("ws-dist-", tmpRoot()), "dist");
  execFileSync(process.execPath, [path.join(WORKSPACE, "build/build.mjs"), "--out", dist], { stdio: "pipe" });
  const fixture = (await import(pathToFileURL(path.join(WORKSPACE, "e2e/fixture-server.mjs")).href)) as { startFixtureServer(o: { distDir: string }): Promise<NonNullable<typeof app>> };
  app = await fixture.startFixtureServer({ distDir: dist });
  const [serve] = app.server.listeners("request") as Array<(req: IncomingMessage, res: ServerResponse) => void>;
  app.server.removeAllListeners("request");
  app.server.on("request", (req, res) => void (wallpapers(req, res) || serve!(req, res)));
}, 180_000);
afterAll(async () => {
  app?.server.closeAllConnections();
  await app?.stop();
});

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** The tester's side only: tool calls, and refs read out of the latest snapshot's lines. */
function tester(r: Rig) {
  const call = async (name: string, args: Record<string, unknown> = {}): Promise<string> => {
    const out = await r.call(name, args);
    expect(out.isError, `${name} ${JSON.stringify(args)}\n${out.text}`).toBe(false);
    return out.text;
  };
  /** Snapshots until a line matches, as a tester that waits and looks again would. */
  const find = async (line: RegExp): Promise<{ ref: string; snapshot: string }> => {
    let snapshot = "";
    for (let i = 0; i < 100; i += 1) {
      snapshot = await call("snapshot");
      const hit = snapshot.split("\n").find((l) => line.test(l));
      if (hit !== undefined) return { ref: hit.split(" ")[0]!, snapshot };
      await pause(200);
    }
    throw new Error(`nothing matched ${line}\n${snapshot}`);
  };
  const click = async (line: RegExp, args: Record<string, unknown> = {}): Promise<void> => void (await call("click", { ref: (await find(line)).ref, ...args }));
  const DESKTOP = /^e\d+ region "Desktop"/;
  const openLibrary = async (): Promise<void> => {
    // The desktop is up once its icons are there; the boot screen covers it before that.
    await find(/button "Pipeline"/);
    await click(DESKTOP, { button: "right" });
    await click(/menuitem "Wallpaper\b/i);
    await click(/menuitem "My wallpapers"/i);
  };
  return { call, find, click, openLibrary, DESKTOP };
}

async function withTester(run: (t: ReturnType<typeof tester>, r: Rig) => Promise<void>): Promise<void> {
  const r = rig({}, { baseUrl: app!.url, executablePath: EXE!, hostEnv: { PATH: process.env.PATH }, openDriver: launchDriver, quietMaxMs: 3000 });
  try {
    const t = tester(r);
    await t.call("begin_journey", { id: "c1" });
    await t.call("open", { path: "/" });
    await run(t, r);
  } finally {
    await r.server.stop();
  }
}

describe.skipIf(SKIP)("the tester on the workspace as it ships", () => {
  it("right-clicks the empty desktop, deletes a saved wallpaper after confirming, and sees it stay gone", { timeout: 180_000 }, async () => {
    await withTester(async ({ call, find, click, openLibrary, DESKTOP }, r) => {
      const remove = new RegExp(`button "Delete ${PICTURE}"`);
      // With nothing over it the desktop is listed as it is, although the theme's see-through layers lie on it.
      await find(/button "Pipeline"/);
      expect((await find(DESKTOP)).snapshot).toMatch(/region "Desktop"$/m);
      await openLibrary();
      // The dialog now lies over the whole desktop: the desktop is listed as covered and takes no right-click.
      // Its script is loaded on demand, so wait for the list itself before looking at what lies under it.
      await find(remove);
      const under = await find(DESKTOP);
      expect(under.snapshot).toMatch(/region "Desktop" covered$/m);
      expect((await r.call("click", { ref: under.ref, button: "right" })).text).toContain("error: covered_element");
      await click(remove);
      await click(/button "Keep"/);
      expect(deletes).toEqual([]);
      await click(remove);
      await find(/button "Delete for good"/);
      // The app ignores a confirm that comes in the first half second of the question.
      await pause(700);
      await click(/button "Delete for good"/);
      expect(await call("wait_text", { text: "No saved wallpapers yet" })).toContain("text_visible");
      expect(deletes).toEqual([ID]);

      await call("reload");
      await openLibrary();
      const gone = await call("wait_text", { text: "No saved wallpapers yet" });
      expect(gone).toContain("text_visible");

      const answer = { journeys: [{ id: "c1", result: "pass", steps: [{ did: "deleted the practice picture, reloaded, looked again", dom_fact: "No saved wallpapers yet" }], console_errors: 0, undo_checked: false, reloaded: true }] };
      expect(await call("submit_answer", { envelope: answer })).toContain("answer accepted");
      const written = JSON.parse(readFileSync(path.join(r.jobDir, "answer.json"), "utf8")) as { writes_seen: Record<string, number>; reloads_seen: Record<string, number> };
      expect(written.writes_seen["c1"]).toBeGreaterThanOrEqual(1);
      expect(written.reloads_seen["c1"]).toBe(1);
    });
    // The server's put-back of the practice picture: it is in the collection again.
    saved = [ROW];
    await withTester(async ({ find, openLibrary }) => {
      await openLibrary();
      await find(new RegExp(`button "Delete ${PICTURE}"`));
    });
  });

  it("works the desktop menu from the keyboard: Shift+F10, the arrow keys and Enter", { timeout: 120_000 }, async () => {
    saved = [ROW];
    await withTester(async ({ call, find, click, DESKTOP }) => {
      await find(/button "Pipeline"/);
      await click(DESKTOP);
      await call("press", { key: "Shift+F10" });
      await find(/menuitem "Wallpaper\b/i);
      // Open Terminal, Arrange Icons, Wallpaper.
      for (const key of ["ArrowDown", "ArrowDown", "ArrowDown", "ArrowRight", "End"]) await call("press", { key });
      await call("press", { key: "ArrowUp" });
      await call("press", { key: "Enter" });
      await find(new RegExp(`button "Delete ${PICTURE}"`));
    });
  });
});
