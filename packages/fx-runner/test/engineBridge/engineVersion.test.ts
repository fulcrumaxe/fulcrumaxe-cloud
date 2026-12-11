import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readEngineLayout, readEngineVersion as readWithRealHeal } from "../../src/engineBridge/engineVersion.js";
import type { HealOps } from "../../src/engineBridge/privateGroupHeal.js";

// These cases pin the reader's refusals, so the mend for a private group is off here (privateGroupHeal.test.ts covers it).
const NO_HEAL: HealOps = { primaryGidOf: () => null, membersOf: () => null, primaryUsersOf: () => null, groupNameOf: () => null, userNameOf: () => null };
const readEngineVersion = (root: string, uid: number | undefined) => readWithRealHeal(root, uid, NO_HEAL);

const uid = process.getuid?.();
let root: string;

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "fx-eb3c-ver-"));
});
afterEach(() => {
  chmodSync(root, 0o700);
  rmSync(root, { recursive: true, force: true });
});

describe("the engine manifest version", () => {
  it("reads a dotted version from engine/manifest.json below the repo root", () => {
    mkdirSync(path.join(root, "engine"));
    writeFileSync(path.join(root, "engine", "manifest.json"), JSON.stringify({ engine_version: "1.2.3" }), { mode: 0o644 });
    expect(readEngineVersion(root, uid)).toEqual({ ok: true, version: "1.2.3" });
  });

  it("answers a closed word, and never throws, when the repo root is a file (ENOTDIR)", () => {
    const file = path.join(root, "a-file");
    writeFileSync(file, "x");
    expect(readEngineVersion(file, uid)).toEqual({ ok: false, why: "unsafe_manifest" });
  });

  it("answers a closed word when the repo root cannot be searched (EACCES), and when it does not exist", () => {
    const locked = path.join(root, "locked");
    mkdirSync(path.join(locked, "engine"), { recursive: true });
    chmodSync(locked, 0o000);
    try {
      // Root bypasses directory permissions; as anyone else the lstat fails.
      const answer = readEngineVersion(locked, uid);
      expect(answer.ok).toBe(false);
      if (!answer.ok && process.getuid?.() !== 0) expect(answer.why).toBe("unsafe_manifest");
    } finally {
      chmodSync(locked, 0o700);
    }
    expect(readEngineVersion(path.join(root, "missing"), uid)).toEqual({ ok: false, why: "no_manifest" });
  });

  describe("an installed project, which records the version in .autonomous-team/engine-install.json", () => {
    const install = () => path.join(root, ".autonomous-team", "engine-install.json");
    const put = (text: string, mode = 0o644) => {
      mkdirSync(path.join(root, ".autonomous-team"), { recursive: true });
      writeFileSync(install(), text, { mode });
      chmodSync(install(), mode);
    };
    const good = JSON.stringify({ engine_version: "0.3.0", engine_commit: "abc", source: "x" });

    it("reads engine_version when there is no engine directory", () => {
      put(good);
      expect(readEngineVersion(root, uid)).toEqual({ ok: true, version: "0.3.0" });
    });

    it("reads it when engine/ exists but holds no manifest", () => {
      mkdirSync(path.join(root, "engine"));
      put(good);
      expect(readEngineVersion(root, uid)).toEqual({ ok: true, version: "0.3.0" });
    });

    it("prefers a good engine/manifest.json over the install record", () => {
      mkdirSync(path.join(root, "engine"));
      writeFileSync(path.join(root, "engine", "manifest.json"), JSON.stringify({ engine_version: "1.2.3" }), { mode: 0o644 });
      put(good);
      expect(readEngineVersion(root, uid)).toEqual({ ok: true, version: "1.2.3" });
    });

    it("answers no_manifest when neither file is there", () => {
      expect(readEngineVersion(root, uid)).toEqual({ ok: false, why: "no_manifest" });
      mkdirSync(path.join(root, ".autonomous-team"));
      expect(readEngineVersion(root, uid)).toEqual({ ok: false, why: "no_manifest" });
    });

    it("refuses the install record when it is a symlink", () => {
      mkdirSync(path.join(root, ".autonomous-team"));
      writeFileSync(path.join(root, "real.json"), good, { mode: 0o644 });
      symlinkSync(path.join(root, "real.json"), install());
      expect(readEngineVersion(root, uid)).toEqual({ ok: false, why: "unsafe_manifest" });
    });

    it("refuses an install record owned by another user", () => {
      put(good);
      expect(readEngineVersion(root, (uid ?? 0) + 1)).toEqual({ ok: false, why: "unsafe_manifest" });
    });

    it("refuses a group-writable install record, and a world-writable one", () => {
      put(good, 0o664);
      expect(readEngineVersion(root, uid)).toEqual({ ok: false, why: "unsafe_manifest" });
      put(good, 0o646);
      expect(readEngineVersion(root, uid)).toEqual({ ok: false, why: "unsafe_manifest" });
    });

    it("refuses an install record over 64 KiB, and takes one just under it", () => {
      put(JSON.stringify({ engine_version: "0.3.0", pad: "x".repeat(64 * 1024) }));
      expect(readEngineVersion(root, uid)).toEqual({ ok: false, why: "unsafe_manifest" });
      put(JSON.stringify({ engine_version: "0.3.0", pad: "x".repeat(60 * 1024) }));
      expect(readEngineVersion(root, uid)).toEqual({ ok: true, version: "0.3.0" });
    });

    it("answers bad_version for text that is not JSON, a missing version and a version that fails the pattern", () => {
      put("not json at all");
      expect(readEngineVersion(root, uid)).toEqual({ ok: false, why: "bad_version" });
      put(JSON.stringify({ engine_commit: "abc" }));
      expect(readEngineVersion(root, uid)).toEqual({ ok: false, why: "bad_version" });
      put(JSON.stringify({ engine_version: "latest; rm -rf" }));
      expect(readEngineVersion(root, uid)).toEqual({ ok: false, why: "bad_version" });
      put("null");
      expect(readEngineVersion(root, uid)).toEqual({ ok: false, why: "bad_version" });
    });

    it("refuses when .autonomous-team is a symlink", () => {
      mkdirSync(path.join(root, "elsewhere"));
      writeFileSync(path.join(root, "elsewhere", "engine-install.json"), good, { mode: 0o644 });
      symlinkSync(path.join(root, "elsewhere"), path.join(root, ".autonomous-team"));
      expect(readEngineVersion(root, uid)).toEqual({ ok: false, why: "unsafe_manifest" });
    });

    it("refuses when .autonomous-team is a file, or owned by another user", () => {
      writeFileSync(path.join(root, ".autonomous-team"), "x");
      expect(readEngineVersion(root, uid)).toEqual({ ok: false, why: "unsafe_manifest" });
      rmSync(path.join(root, ".autonomous-team"));
      put(good);
      expect(readEngineVersion(root, (uid ?? 0) + 1)).toEqual({ ok: false, why: "unsafe_manifest" });
    });

    it("does not fall back past an unsafe engine/ or a bad or unsafe manifest, even with a good install record", () => {
      put(good);
      // engine is a symlink
      mkdirSync(path.join(root, "real-engine"));
      symlinkSync(path.join(root, "real-engine"), path.join(root, "engine"));
      expect(readEngineVersion(root, uid)).toEqual({ ok: false, why: "unsafe_manifest" });
      rmSync(path.join(root, "engine"));
      // engine is a file
      writeFileSync(path.join(root, "engine"), "x");
      expect(readEngineVersion(root, uid)).toEqual({ ok: false, why: "unsafe_manifest" });
      rmSync(path.join(root, "engine"));
      // bad manifest version
      mkdirSync(path.join(root, "engine"));
      writeFileSync(path.join(root, "engine", "manifest.json"), JSON.stringify({ engine_version: "nope" }), { mode: 0o644 });
      expect(readEngineVersion(root, uid)).toEqual({ ok: false, why: "bad_version" });
      // group-writable manifest
      chmodSync(path.join(root, "engine", "manifest.json"), 0o664);
      expect(readEngineVersion(root, uid)).toEqual({ ok: false, why: "unsafe_manifest" });
    });

    it("never puts anything from the install record in the answer", () => {
      put(JSON.stringify({ engine_version: "SECRET-TOKEN-123" }));
      expect(JSON.stringify(readEngineVersion(root, uid))).not.toContain("SECRET");
    });
  });
});

/** D#893 NS-C-B1: a layout 2 install keeps the engine under .fulcrumaxe/engine/ and writes `layout: 2` in the install record. */
describe("a layout 2 install (.fulcrumaxe/engine/)", () => {
  const record = (body: object, mode = 0o644) => {
    mkdirSync(path.join(root, ".autonomous-team"), { recursive: true });
    writeFileSync(path.join(root, ".autonomous-team", "engine-install.json"), JSON.stringify(body), { mode });
    chmodSync(path.join(root, ".autonomous-team", "engine-install.json"), mode);
  };
  const marker = (text: string, mode = 0o644) => {
    mkdirSync(path.join(root, ".fulcrumaxe", "engine"), { recursive: true });
    writeFileSync(path.join(root, ".fulcrumaxe", "engine", "VERSION"), text, { mode });
    chmodSync(path.join(root, ".fulcrumaxe", "engine", "VERSION"), mode);
  };

  it("gives the same version and the right layout for a layout 1 record and a layout 2 record", () => {
    record({ engine_version: "0.3.0" });
    expect(readEngineVersion(root, uid)).toEqual({ ok: true, version: "0.3.0" });
    expect(readEngineLayout(root, uid)).toBe(1);
    record({ engine_version: "0.5.0", layout: 2 });
    marker("0.5.0\n");
    expect(readEngineVersion(root, uid)).toEqual({ ok: true, version: "0.5.0" });
    expect(readEngineLayout(root, uid)).toBe(2);
  });

  it("reads .fulcrumaxe/engine/VERSION as the third source, with or without its line end", () => {
    marker("0.5.0\n");
    expect(readEngineVersion(root, uid)).toEqual({ ok: true, version: "0.5.0" });
    marker("0.5.1");
    expect(readEngineVersion(root, uid)).toEqual({ ok: true, version: "0.5.1" });
    marker("0.5.2\r\n");
    expect(readEngineVersion(root, uid)).toEqual({ ok: true, version: "0.5.2" });
    expect(readEngineLayout(root, uid)).toBe(2); // no record, the folder says layout 2
  });

  it("prefers the manifest, then the install record, over VERSION", () => {
    marker("9.9.9\n");
    record({ engine_version: "0.5.0", layout: 2 });
    expect(readEngineVersion(root, uid)).toEqual({ ok: true, version: "0.5.0" });
    mkdirSync(path.join(root, "engine"));
    writeFileSync(path.join(root, "engine", "manifest.json"), JSON.stringify({ engine_version: "1.2.3" }), { mode: 0o644 });
    expect(readEngineVersion(root, uid)).toEqual({ ok: true, version: "1.2.3" });
  });

  it("does not fall through to VERSION past an unusable install record", () => {
    marker("0.5.0\n");
    record({ layout: 2 });
    expect(readEngineVersion(root, uid)).toEqual({ ok: false, why: "bad_version" });
    record({ engine_version: "0.5.0" }, 0o664);
    expect(readEngineVersion(root, uid)).toEqual({ ok: false, why: "unsafe_manifest" });
  });

  it("refuses an unsafe, unusable or oversized VERSION, and never echoes its text", () => {
    marker("latest; rm -rf\n");
    expect(readEngineVersion(root, uid)).toEqual({ ok: false, why: "bad_version" });
    marker("0.5.0\n", 0o664);
    expect(readEngineVersion(root, uid)).toEqual({ ok: false, why: "unsafe_manifest" });
    marker("SECRET-TOKEN-123\n");
    expect(JSON.stringify(readEngineVersion(root, uid))).not.toContain("SECRET");
    marker("1.2.3\n" + "x".repeat(64 * 1024));
    expect(readEngineVersion(root, uid)).toEqual({ ok: false, why: "unsafe_manifest" });
    expect(readEngineLayout(root, uid)).toBeNull();
  });

  it("refuses when .fulcrumaxe or .fulcrumaxe/engine is a link, a file or another user's", () => {
    mkdirSync(path.join(root, "elsewhere", "engine"), { recursive: true });
    writeFileSync(path.join(root, "elsewhere", "engine", "VERSION"), "0.5.0\n", { mode: 0o644 });
    symlinkSync(path.join(root, "elsewhere"), path.join(root, ".fulcrumaxe"));
    expect(readEngineVersion(root, uid)).toEqual({ ok: false, why: "unsafe_manifest" });
    rmSync(path.join(root, ".fulcrumaxe"));
    mkdirSync(path.join(root, ".fulcrumaxe"));
    writeFileSync(path.join(root, ".fulcrumaxe", "engine"), "x");
    expect(readEngineVersion(root, uid)).toEqual({ ok: false, why: "unsafe_manifest" });
    rmSync(path.join(root, ".fulcrumaxe", "engine"));
    mkdirSync(path.join(root, ".fulcrumaxe", "engine"));
    writeFileSync(path.join(root, ".fulcrumaxe", "engine", "VERSION"), "0.5.0\n", { mode: 0o644 });
    expect(readEngineVersion(root, (uid ?? 0) + 1)).toEqual({ ok: false, why: "unsafe_manifest" });
    expect(readEngineLayout(root, (uid ?? 0) + 1)).toBeNull();
  });

  it("is no manifest, and no layout, when .fulcrumaxe holds only the user's own config", () => {
    mkdirSync(path.join(root, ".fulcrumaxe"));
    writeFileSync(path.join(root, ".fulcrumaxe", "env.yaml"), "a: 1\n", { mode: 0o644 });
    expect(readEngineVersion(root, uid)).toEqual({ ok: false, why: "no_manifest" });
    expect(readEngineLayout(root, uid)).toBeNull();
    expect(readEngineLayout(path.join(root, "missing"), uid)).toBeNull();
  });

  it("reads a record's layout over the folder, and never reads an unknown layout as 1 or a missing one as 2", () => {
    marker("0.5.0\n");
    record({ engine_version: "0.5.0", layout: 1 });
    expect(readEngineLayout(root, uid)).toBe(1);
    record({ engine_version: "0.5.0", layout: 7 });
    expect(readEngineLayout(root, uid)).toBeNull();
    writeFileSync(path.join(root, ".autonomous-team", "engine-install.json"), "not json", { mode: 0o644 });
    expect(readEngineLayout(root, uid)).toBeNull();
  });
});
