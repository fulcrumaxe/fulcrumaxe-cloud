// D#473 FA-08a: the sample app the Apps window is tried with (examples/forge-apps/repo-board). It must stay a bundle the real validator accepts and one the usercontent
// host's content rules allow; the built-server run (apps/web/test/apps-window.built.test.ts) publishes exactly these files.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { validateBundle } from "../../../packages/app-manifest/src/index.ts";

const read = (p) => readFileSync(new URL("../" + p, import.meta.url), "utf8");

describe("the sample bundle", () => {
  it("is a valid bundle that asks for one permission and declares no backend", () => {
    const dir = "examples/forge-apps/repo-board/";
    const manifest = JSON.parse(read(dir + "manifest.json"));
    const r = validateBundle(manifest, ["index.html", "app.js"].map((p) => ({ path: p, bytes: new Uint8Array(readFileSync(new URL("../" + dir + p, import.meta.url))) })));
    expect(r.ok, JSON.stringify(r)).toBe(true);
    expect(manifest.scopes).toEqual(["repos:read"]);
    expect(manifest.backend).toBeUndefined();
  });
  it("loads no outside address and uses no inline script (the frame's rules would refuse both)", () => {
    const html = read("examples/forge-apps/repo-board/index.html");
    expect(html).not.toMatch(/https?:\/\/|<script>[^<]|style=|on[a-z]+=/);
  });
});

describe("the engine timeline sample bundle (FA-08b)", () => {
  const dir = "examples/forge-apps/engine-timeline/";
  it("is a valid bundle that asks for the two engine read permissions and declares no backend", () => {
    const manifest = JSON.parse(read(dir + "manifest.json"));
    const r = validateBundle(manifest, ["index.html", "app.js"].map((p) => ({ path: p, bytes: new Uint8Array(readFileSync(new URL("../" + dir + p, import.meta.url))) })));
    expect(r.ok, JSON.stringify(r)).toBe(true);
    expect(manifest.scopes).toEqual(["engine:repos:read", "engine:timeline:read"]);
    expect(manifest.backend).toBeUndefined();
  });
  it("loads no outside address and uses no inline script, and asks only for ops its scopes cover", () => {
    expect(read(dir + "index.html")).not.toMatch(/https?:\/\/|<script>[^<]|style=|on[a-z]+=/);
    const ops = [...read(dir + "app.js").matchAll(/ask\("\d", "([a-zA-Z.]+)"/g)].map((m) => m[1]);
    expect(ops.sort()).toEqual(["engine.listRepos", "engine.timeline"]);
  });
});
