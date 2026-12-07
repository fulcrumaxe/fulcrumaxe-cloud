import { describe, expect, it } from "vitest";
import { compileOverlay } from "../src/planePush/planePush.js";
import { ENGINE_DIR_V2, TWIN_FIXED_PRIVATE, layoutOf, twinPrivateOverlay } from "../src/index.js";

describe("layoutOf", () => {
  it("takes the install record's layout first: 1 and 2 are the answer, whatever the paths say", () => {
    expect(layoutOf({ record: { layout: 2 } })).toBe(2);
    expect(layoutOf({ record: { layout: 1 } })).toBe(1);
    expect(layoutOf({ record: { layout: 1 }, paths: [".fulcrumaxe/engine/VERSION"] })).toBe(1);
    expect(layoutOf({ record: { layout: 2 }, paths: ["scripts/a.sh"] })).toBe(2);
  });

  it("reads a record without the key as layout 1, unless the engine folder is there", () => {
    expect(layoutOf({ record: { engine_version: "0.3.0" } })).toBe(1);
    expect(layoutOf({ record: { engine_version: "0.3.0" }, paths: ["scripts/a.sh", "backend/x.py"] })).toBe(1);
    expect(layoutOf({ record: {}, paths: [`${ENGINE_DIR_V2}/VERSION`] })).toBe(2);
  });

  it("is null, never layout 1, for a record that names another layout or is not an object", () => {
    for (const record of [{ layout: 3 }, { layout: "2" }, { layout: null }, { layout: 0 }, null, [], "2", 2]) expect(layoutOf({ record }), JSON.stringify(record)).toBeNull();
  });

  it("with no record, reads the paths: the engine folder is layout 2, anything else is no install", () => {
    expect(layoutOf({ paths: [".fulcrumaxe/engine/files.json", "README.md"] })).toBe(2);
    expect(layoutOf({ paths: ["scripts/a.sh", "backend/x.py"] })).toBeNull();
    expect(layoutOf({ paths: [".fulcrumaxe/engines/a", ".fulcrumaxe/runner-sandbox.json", "x/.fulcrumaxe/engine/a"] })).toBeNull();
    expect(layoutOf({})).toBeNull();
    expect(layoutOf({ paths: new Set([".fulcrumaxe/engine/a"]) })).toBe(2);
  });
});

/** The twin's private set is the same for both layouts: layout 2 is covered by one fixed glob, layout 1 by the exact paths the install recorded. */
describe("the twin's private list on both layouts", () => {
  const layout1 = ["backend/server.py", "scripts/start.sh", "hooks/sandbox.py", "app/[id]/page.tsx"];
  const layout2 = [".fulcrumaxe/engine/fx_engine/server.py", ".fulcrumaxe/engine/scripts/start.sh", ".fulcrumaxe/engine/hooks/sandbox.py", ".fulcrumaxe/engine/.venv/lib/x.py", ".fulcrumaxe/engine/VERSION"];

  it("covers every engine file of a layout 2 install with no install path recorded, and every one of a layout 1 install with its recorded paths", () => {
    const set2 = compileOverlay(twinPrivateOverlay({ overlayGlobs: [], installPaths: [] }));
    const set1 = compileOverlay(twinPrivateOverlay({ overlayGlobs: [], installPaths: layout1 }));
    if ("error" in set1 || "error" in set2) throw new Error("overlay did not compile");
    for (const p of layout2) expect(set2.match(p), p).toBe(true);
    for (const p of layout1) expect(set1.match(p), p).toBe(true);
    // each layout's private set covers its own files, and neither lets the user's own product files go private
    for (const p of ["src/index.ts", "scripts/mine.sh", ".fulcrumaxe/runner-sandbox.json", ".fulcrumaxe/env.yaml"]) {
      expect(set2.match(p), p).toBe(false);
    }
    expect(TWIN_FIXED_PRIVATE).toContain(`${ENGINE_DIR_V2}/**`);
  });
});
