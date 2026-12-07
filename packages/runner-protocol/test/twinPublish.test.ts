import { describe, expect, it } from "vitest";
import { TWIN_FIXED_PRIVATE, TWIN_PUBLISH_FOOTER, TWIN_PUBLISH_MAX_LISTED, buildTwinPublishText, installPathGlob, twinBaseRules, twinHasScanRules, twinPrivateOverlay } from "../src/twinPublish.js";
import { PLANE_TITLE_LINE } from "../src/planePush/planePushText.js";
import { baseNameRules, compileOverlay, scanText } from "../src/planePush/planePush.js";

/** D#845 ON-27c2: the fixed template of a publish pull request. Nothing but a count, a date and the published paths is an input. */
describe("twin publish text", () => {
  it("is the fixed template: a title with the count and the date, the file count, the paths in a fence, the footer", () => {
    const text = buildTwinPublishText({ commits: 3, date: "2026-11-26", paths: ["src/a.ts", "docs/guide.md"] });
    expect(text.title).toBe("Publish 3 merged changes from fulcrumaxe (2026-11-26)");
    expect(text.body).toBe(`Files: 2\n\n\`\`\`\nsrc/a.ts\ndocs/guide.md\n\`\`\`\n\n${TWIN_PUBLISH_FOOTER}`);
    expect(buildTwinPublishText({ commits: 1, date: "2026-11-26", paths: ["a"] }).title).toBe("Publish 1 merged change from fulcrumaxe (2026-11-26)");
    expect(PLANE_TITLE_LINE.test(text.title)).toBe(true);
  });

  it("carries no private pull request title, Discussion number, repository name or twin name: the same inputs give the same text whatever the private side says", () => {
    // The function has no parameter a private title, number or name could arrive through; this pins that the only things in the output are the template and the paths.
    const privateWords = ["Fix the billing leak for acme-corp", "D#845", "widgets-private", "twin"];
    const text = buildTwinPublishText({ commits: 2, date: "2026-11-26", paths: ["src/index.ts"] });
    for (const word of privateWords) expect(`${text.title}\n${text.body}`.toLowerCase(), word).not.toContain(word.toLowerCase());
    // and the route's own text scan finds nothing in it, with the always-on rules
    expect(scanText("pull request title", text.title, {})).toEqual([]);
    expect(scanText("pull request body", text.body, {})).toEqual([]);
  });

  it("keeps a path with a mention, an issue number or a fence out of the places GitHub would act on it", () => {
    const text = buildTwinPublishText({ commits: 1, date: "2026-11-26", paths: ["docs/@octocat.md", "notes/#12.md", "weird`name.md", "line\nbreak.md"] });
    // the unsafe two are counted but not listed; the other two sit inside the fence
    expect(text.body).toContain("Files: 4");
    expect(text.body).toContain("```\ndocs/@octocat.md\nnotes/#12.md\n```");
    expect(text.body).not.toContain("weird");
    expect(text.body).toContain("and 2 more not listed here");
  });

  it("lists at most the cap and says how many more there are", () => {
    const paths = Array.from({ length: TWIN_PUBLISH_MAX_LISTED + 5 }, (_, n) => `f${n}.txt`);
    const text = buildTwinPublishText({ commits: 1, date: "2026-11-26", paths });
    expect(text.body).toContain(`Files: ${paths.length}`);
    expect(text.body.split("\n").filter((l) => /^f\d+\.txt$/.test(l))).toHaveLength(TWIN_PUBLISH_MAX_LISTED);
    expect(text.body).toContain("and 5 more not listed here");
  });

  it("refuses a count or a date that is not what the template says", () => {
    for (const commits of [0, -1, 1.5, Number.NaN]) expect(() => buildTwinPublishText({ commits, date: "2026-11-26", paths: [] })).toThrow(TypeError);
    for (const date of ["26-11-2026", "2026-11-26T00:00", "today", ""]) expect(() => buildTwinPublishText({ commits: 1, date, paths: [] })).toThrow(TypeError);
  });

  it("keeps one list of the paths that are private on every twin", () => {
    expect(TWIN_FIXED_PRIVATE).toEqual([
      ".autonomous-team/**", ".fulcrumaxe/engine/**", "**/.claude/**", "**/CLAUDE.md", "**/CLAUDE.project.md", "docs/PRD.md", "epics/**", "**/.env", "**/.env.*", "**/CLAUDE.local.md", "**/.mcp.json", "**/*.pem", "**/*.key",
      "**/.npmrc", "**/*.tfstate*", "**/*.tfvars", "**/id_rsa*", "**/id_ed25519*", "**/*.p12", "**/*.pfx", "**/credentials.json", "**/.envrc",
      "**/AGENTS.md", "**/.cursorrules", "**/.cursor/**", ".github/copilot-instructions.md",
    ]);
  });

  it("keeps the secret and agent-configuration files private at any depth, with the same matcher both directions use (publish exclusion and public-to-private sync)", () => {
    const fixed = compileOverlay([...TWIN_FIXED_PRIVATE]);
    if ("error" in fixed) throw new Error(fixed.error);
    const mustBePrivate = [
      ".env", ".env.local", "site/web/.env", "site/web/.env.local", "a/b/c/.env.production",
      "CLAUDE.md", "pkgs/x/CLAUDE.md", "CLAUDE.project.md", "sub/CLAUDE.project.md", "CLAUDE.local.md", "pkgs/x/CLAUDE.local.md",
      ".claude/settings.json", "sub/.claude/settings.json", "a/b/.claude/x/y.json",
      ".mcp.json", "tools/.mcp.json", "certs/a.pem", "x/y/z.key", ".autonomous-team/notes.md", ".fulcrumaxe/engine/VERSION", ".fulcrumaxe/engine/fx_engine/a/b.py", ".fulcrumaxe/engine/.venv/x", "docs/PRD.md",
      ".npmrc", "web/.npmrc", "infra/terraform.tfstate", "infra/x.tfstate.backup", "infra/prod.tfvars", "keys/id_rsa", "keys/id_rsa.pub", "a/id_ed25519", "a/b/c.p12", "a/b/c.pfx", "app/credentials.json", ".envrc", "web/.envrc",
      "AGENTS.md", "pkgs/x/AGENTS.md", ".cursor/rules/a.mdc", "sub/.cursor/rules/a.mdc", ".cursorrules", ".github/copilot-instructions.md",
    ];
    for (const p of mustBePrivate) expect(fixed.match(p), p).toBe(true);
    for (const p of [".fulcrumaxe/runner-sandbox.json", ".fulcrumaxe/env.yaml", ".fulcrumaxe/roadmap.json", ".fulcrumaxe/engines/a", "x/.fulcrumaxe/engine/a", "src/index.ts", "README.md", "docs/CLAUDE-notes.txt", "site/web/environment.ts", "claude.md.txt", "docs/agents.md.txt", "src/credentials.ts", "docs/id_rsa_guide.txt".replace("id_rsa_guide", "guide")]) expect(fixed.match(p), p).toBe(false);
  });

  it("builds the base rules from the private repository: owner-qualified forms, the bare name when it is long enough and not inside the public names, and the public forms to mask", () => {
    expect(twinBaseRules({ owner: "Acme", name: "Widgets-Private" }, { owner: "acme", name: "widgets" })).toEqual({
      names: ["acme/widgets-private", "acme-widgets-private", "acme_widgets-private", "acme.widgets-private"],
      words: ["widgets-private"],
      mask: ["acme/widgets", "acme-widgets", "acme_widgets", "acme.widgets"],
    });
    // the bare name is left out when the public name or owner contains it, or when it is short
    expect(twinBaseRules({ owner: "acme", name: "widgets" }, { owner: "acme", name: "widgets-public" }).words).toEqual([]);
    expect(twinBaseRules({ owner: "acme", name: "app" }, { owner: "acme", name: "site" }).words).toEqual([]);
    expect(twinBaseRules({ owner: "other", name: "acmeapp" }, { owner: "acmeapp", name: "site" }).words).toEqual([]);
    // the owner-qualified private forms are never dropped any more: the public forms are masked in the scan instead
    expect(twinBaseRules({ owner: "acme", name: "widgets" }, { owner: "acme", name: "widgets-public" }).names).toHaveLength(4);
    expect(twinHasScanRules({ names: [], words: [], mask: [] }, { identifier_rules_path: null, plan_data_rules_path: null })).toBe(false);
    expect(twinHasScanRules({ names: [], words: [], mask: [] }, { identifier_rules_path: "a", plan_data_rules_path: null })).toBe(true);
    expect(twinHasScanRules({ names: ["a/b"], words: [], mask: [] }, { identifier_rules_path: null, plan_data_rules_path: null })).toBe(true);
  });

  it("the name rules refuse the private names, bare name as a whole word, and pass the public repository's own name (masking, not dropping)", () => {
    const hits = (spec: ReturnType<typeof twinBaseRules>, text: string): boolean => scanText("t", text, { identifierRules: { rules: baseNameRules(spec) } }).length > 0;
    const plain = twinBaseRules({ owner: "acme", name: "widgets-private" }, { owner: "acme", name: "widgets" });
    for (const t of ['"name": "widgets-private",', "image: ghcr.io/acme/widgets-private:1", "see ../widgets-private/src", "Notes on Widgets-Private today", "git@github.com:Acme/Widgets-Private.git", "acme-widgets-private"]) expect(hits(plain, t), t).toBe(true);
    for (const t of ['"name": "widgets",', "see acme/widgets for the code", "widgets-privateer", "mywidgets-privates", "acme/widgets-public"]) expect(hits(plain, t), t).toBe(false);
    // private acme/widgets beside public acme/widgets-public: the public repo's own name passes, the private one is caught beside it
    const nested = twinBaseRules({ owner: "acme", name: "widgets" }, { owner: "acme", name: "widgets-public" });
    expect(nested.words).toEqual([]);
    for (const t of ["see acme/widgets-public for the code", "clone git@github.com:acme/widgets-public.git", "ACME-Widgets-Public docs"]) expect(hits(nested, t), t).toBe(false);
    for (const t of ["see acme/widgets for the plan", "acme/widgets and acme/widgets-public", "acme/widgets-public then acme/widgets.git", "acme.widgets"]) expect(hits(nested, t), t).toBe(true);
    // a rule with nothing to look for builds no rule
    expect(baseNameRules({ names: [], words: [], mask: ["acme/x"] })).toEqual([]);
  });

  it("a public form that overlaps or sits inside a private one hides nothing: private secretco/widgets-private beside public acme/widgets", () => {
    const hits = (spec: ReturnType<typeof twinBaseRules>, text: string): boolean => scanText("t", text, { identifierRules: { rules: baseNameRules(spec) } }).length > 0;
    const spec = twinBaseRules({ owner: "secretco", name: "widgets-private" }, { owner: "acme", name: "widgets" });
    for (const t of ["acme/widgets-private", "acme-widgets-private", "Acme/Widgets-Private", "see widgets-private here", "secretco/widgets-private", "acme/widgets and acme/widgets-private"]) expect(hits(spec, t), t).toBe(true);
    for (const t of ["acme/widgets", "see acme/widgets here", "acme-widgets and acme.widgets"]) expect(hits(spec, t), t).toBe(false);
    // the reverse: private acme/widgets beside public acme/widgets-public
    const nested = twinBaseRules({ owner: "acme", name: "widgets" }, { owner: "acme", name: "widgets-public" });
    expect(hits(nested, "acme/widgets-public")).toBe(false);
    expect(hits(nested, "acme/widgets.")).toBe(true);
    expect(hits(nested, "acme/widgets-publicity")).toBe(false);
  });

  it("scans 64 KiB of pathological text fast", () => {
    const rules = baseNameRules(twinBaseRules({ owner: "acme", name: "widgets-private" }, { owner: "acme", name: "widgets" }));
    for (const text of ["a".repeat(65536), "acme/widgets".repeat(5400), "widgets-".repeat(8192), "-".repeat(65536), "widgets-private".repeat(4369), "acme/widgets-private".repeat(3276)]) {
      const t0 = performance.now();
      scanText("t", text, { identifierRules: { rules } });
      expect(performance.now() - t0).toBeLessThan(50);
    }
  });

  it("names an install path with brackets so the overlay compiler takes it: the path itself stays private, and the raw path would have refused the whole list (FU-306)", () => {
    const path = "app/[id]/page.tsx";
    expect(compileOverlay([path])).toEqual({ error: expect.stringContaining("bracket") });
    expect(installPathGlob(path)).toBe("app/?id?/page.tsx");
    expect(installPathGlob("a/[[slug]]/x.ts")).toBe("a/??slug??/x.ts");
    expect(installPathGlob("plain/file.ts")).toBe("plain/file.ts");
    const overlay = compileOverlay(twinPrivateOverlay({ overlayGlobs: ["docs/plan/**"], installPaths: [path, "tools/x.sh"] }));
    if ("error" in overlay) throw new Error(overlay.error);
    expect(overlay.match(path)).toBe(true);
    expect(overlay.match("tools/x.sh")).toBe(true);
    expect(overlay.match(".autonomous-team/notes.md")).toBe(true);
    // stricter, never looser: a sibling that differs only where the brackets were is covered too, and an unrelated file is not
    expect(overlay.match("app/xidx/page.tsx")).toBe(true);
    expect(overlay.match("app/other/page.tsx")).toBe(false);
    expect(overlay.match("src/index.ts")).toBe(false);
  });

  it("puts the private set together in one order: the fixed roots, the person's globs, the install's paths", () => {
    expect(twinPrivateOverlay({ overlayGlobs: ["a/**"], installPaths: ["tools/x.sh"] })).toEqual([...TWIN_FIXED_PRIVATE, "a/**", "tools/x.sh"]);
  });
});
