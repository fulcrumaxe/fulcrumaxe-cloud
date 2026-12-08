// apps/workspace/e2e/apps-engine-command-built.spec.ts
//
// D#473 FA-06.2: the engine command card from the BUILT workspace. The built shell is served under its content-hashed `/s/<hash>/` prefix and nothing answers at `/apps/...`.
// apps-engine-command.js once imported the Console's phrase parser by the absolute path "/apps/team/team-command-bar.js": that works from a source tree and 404s here, so in
// the product every `engine.command` failed and no card was ever drawn. The other specs stub the parser; this one does not. It loads the module the build shipped, under
// the prefix, with the DEFAULT parser (the real one the build shipped) and checks the card is drawn with the real parser's words.
// Run after `node build/build.mjs`, like the rest of the e2e suite.
import { existsSync, readdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "@playwright/test";
import { startFixtureServer } from "./fixture-server.mjs";

const DIST = join(dirname(fileURLToPath(import.meta.url)), "..", "dist");
const INSTALL = "11111111-1111-4111-8111-111111111111";
const REPO = "22222222-2222-4222-8222-222222222222";

test.beforeEach(async ({}, testInfo) => {
  test.skip(testInfo.project.name !== "desktop", "viewport-independent");
});

test("built: the shipped module loads the shipped parser under /s/<hash>/ and draws the card", async ({ page }) => {
  expect(existsSync(join(DIST, "s")), "run node build/build.mjs first").toBe(true);
  const hashes = readdirSync(join(DIST, "s"));
  expect(hashes).toHaveLength(1);
  const { url, stop } = await startFixtureServer({ port: 0, features: {} });
  try {
    const base = `${url}/s/${hashes[0]}`;
    // The shipped parser is there under the prefix, and the absolute path the module used to ask for is not.
    expect((await fetch(`${base}/apps/team/team-command-bar.js`)).status).toBe(200);
    expect((await fetch(`${url}/apps/team/team-command-bar.js`)).status).toBe(404);
    await page.goto(`${base}/core/apps-engine-command.js`); // a same-origin page to import from
    const out = await page.evaluate(async ({ b, install, repo }) => {
      const eng = await import(`${b}/core/apps-engine-command.js`);
      const schema = await import(`${b}/core/apps-bridge-schema.js`);
      const mount = document.createElement("div");
      document.body.append(mount);
      const calls: string[] = [];
      // No `parse`: the default one, which imports the parser by the specifier the build shipped.
      const engine = eng.createEngineCommand({
        mount, mapError: schema.mapError,
        loadScopes: async () => [eng.COMMAND_SCOPE], loadRepos: async () => [{ repo_id: repo, full_name: "acme-labs/widgets" }],
        serverCall: async (c: { decision: string }) => { calls.push(c.decision); return { status: 200, body: { result: {} } }; },
      });
      const result = engine.run(install, { repo_id: repo, text: "pause" }, "a".repeat(64));
      const deadline = Date.now() + 5000;
      while (!mount.querySelector("[data-app-confirm]") && Date.now() < deadline) await new Promise((r) => setTimeout(r, 25));
      const card = mount.querySelector("[data-app-confirm]");
      const seen = { drawn: card !== null, command: mount.querySelector("[data-confirm-command]")?.textContent ?? null, repo: mount.querySelector("[data-confirm-repo]")?.textContent ?? null };
      (mount.querySelector("[data-confirm-action=cancel]") as HTMLButtonElement | null)?.click();
      return { seen, answer: await result, calls };
    }, { b: base, install: INSTALL, repo: REPO });
    expect(out.seen).toEqual({ drawn: true, command: "Pause the engine's loop.", repo: "Project: acme-labs/widgets" });
    expect(out.answer).toEqual({ ok: false, code: "declined" }); // Cancel, not an internal error from a parser that would not load
    expect(out.calls).toEqual(["check", "decline"]);
  } finally {
    await stop();
  }
});
