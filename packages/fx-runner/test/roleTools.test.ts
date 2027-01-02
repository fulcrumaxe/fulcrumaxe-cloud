import { CHROME_TOOL_PREFIX, DEPLOY_VERIFIER_BROWSER_TOOLS, DEPLOY_VERIFIER_ROLE, RUNNER_ELIGIBLE_ROLES, isMcpToolName } from "@fulcrumaxe/runner-protocol";
import { roleToolsDigest as cloudDigest, runnerToolsForRole as toolsForRole } from "@fx/runner";
import { describe, expect, it } from "vitest";
import { ROLE_TOOLS, UnknownRoleError, roleToolsDigest, roleToolsFor, webToolsFor } from "../src/job/roleTools.js";
import { PUSHING_ROLES } from "../src/daemon/gitPath.js";

// D#749 V2b: the one MCP tools a runner grants are the deploy verifier's browser tools; for every other role an MCP tool is as banned as before.
// Bug 135 part 2: the researcher is the one role that holds the web pair.
const banned = (tool: string, role?: string): boolean => ((tool === "WebFetch" || tool === "WebSearch") && role !== "researcher") || (isMcpToolName(tool) && !(role === DEPLOY_VERIFIER_ROLE && DEPLOY_VERIFIER_BROWSER_TOOLS.includes(tool)));

describe("role table", () => {
  it("has exactly the runner-eligible roles as keys", () => {
    expect(Object.keys(ROLE_TOOLS).sort()).toEqual([...RUNNER_ELIGIBLE_ROLES].sort());
  });

  // D#483 S4-b2c: the cloud's list for a runner job (`runnerToolsForRole`): `toolsForRole` for every role but the claim verifier, whose sandbox list names
  // the sandbox's own checkout; its runner job is signed with the bare three instead.
  it("each entry deep-equals the cloud's list for the role minus the banned names", () => {
    for (const role of RUNNER_ELIGIBLE_ROLES) {
      expect(ROLE_TOOLS[role], role).toEqual(toolsForRole(role).filter((tool) => !banned(tool, role)));
    }
  });

  it("a job runs with its signed entry; only the code reviewer and the acceptance tester also get Edit and Write, outside what is signed", () => {
    for (const role of RUNNER_ELIGIBLE_ROLES) {
      const extra = role === "code-reviewer" || role === "acceptance-tester" ? ["Edit", "Write"] : [];
      expect(roleToolsFor(role), role).toEqual([...ROLE_TOOLS[role]!, ...extra]);
      expect(roleToolsDigest(role), role).toBe(cloudDigest(role));
    }
  });

  it("the cloud's lists for these roles hold no banned name at all, so the derivation removes nothing today", () => {
    for (const role of RUNNER_ELIGIBLE_ROLES) expect(toolsForRole(role).filter((tool) => banned(tool, role)), role).toEqual([]);
  });

  it("no entry holds web fetch, web search or an MCP tool, and entries are non-empty and frozen", () => {
    for (const role of RUNNER_ELIGIBLE_ROLES) {
      const entry = roleToolsFor(role);
      expect(entry.length, role).toBeGreaterThan(0);
      expect(entry.filter((tool) => banned(tool, role)), role).toEqual([]);
      expect(Object.isFrozen(entry), role).toBe(true);
    }
    expect(Object.isFrozen(ROLE_TOOLS)).toBe(true);
  });

  it("only the executor and the two reviewers that try a change by editing it have an edit or write tool", () => {
    const editing = (role: string) => roleToolsFor(role).filter((tool) => ["Edit", "MultiEdit", "Write", "NotebookEdit"].includes(tool));
    expect(editing("executor").length).toBe(4);
    for (const role of ["code-reviewer", "acceptance-tester"]) expect(editing(role), role).toEqual(["Edit", "Write"]);
    for (const role of RUNNER_ELIGIBLE_ROLES.filter((r) => !["executor", "code-reviewer", "acceptance-tester"].includes(r))) expect(editing(role), role).toEqual([]);
  });
});

// Bug 135: the UX designer reads and answers like the other panel seats. Part 2: the researcher holds the web pair and a Read of its own scratch directory, nothing else.
describe("ux-designer and researcher", () => {
  it("ux-designer holds the same look-only tools as the other panel seats, and no edit, write, web or plain Bash tool", () => {
    expect(roleToolsFor("ux-designer")).toEqual(roleToolsFor("product-owner"));
    expect(roleToolsFor("ux-designer").filter((t) => ["Edit", "MultiEdit", "Write", "NotebookEdit", "WebFetch", "WebSearch", "Bash"].includes(t))).toEqual([]);
  });
  it("ux-designer pushes nothing", () => {
    expect(PUSHING_ROLES.has("ux-designer")).toBe(false);
  });
  it("researcher holds exactly web search, web fetch and Read: no shell (so no git or curl), no edit, no write, no search of a checkout", () => {
    expect([...roleToolsFor("researcher")]).toEqual(["WebFetch", "WebSearch", "Read"]);
    expect(roleToolsFor("researcher").filter((t) => t.startsWith("Bash") || ["Edit", "MultiEdit", "Write", "NotebookEdit", "Glob", "Grep", "LS"].includes(t))).toEqual([]);
    expect(PUSHING_ROLES.has("researcher")).toBe(false);
  });
  it("only the researcher's job may use the web: every other role keeps the web pair disallowed and holds neither tool", () => {
    for (const role of Object.keys(ROLE_TOOLS)) {
      expect(webToolsFor(role), role).toBe(role === "researcher");
      if (role !== "researcher") expect(roleToolsFor(role).filter((t) => t === "WebFetch" || t === "WebSearch"), role).toEqual([]);
    }
    for (const never of ["", "Researcher", "researcher ", "constructor", "__proto__"]) expect(webToolsFor(never), never).toBe(false);
  });
});

describe("role tools digest", () => {
  it("equals the cloud's digest for every eligible role", () => {
    for (const role of RUNNER_ELIGIBLE_ROLES) expect(roleToolsDigest(role), role).toBe(cloudDigest(role));
  });

  it("is a SHA-256 that differs between a role that edits and one that does not", () => {
    expect(roleToolsDigest("executor")).toMatch(/^[0-9a-f]{64}$/);
    expect(roleToolsDigest("executor")).not.toBe(roleToolsDigest("code-reviewer"));
  });
});

describe("unknown role fails closed", () => {
  it("throws, as the cloud's own lookup does", () => {
    expect(() => toolsForRole("not-a-role")).toThrow(/no tool list/);
    for (const role of ["not-a-role", "", "Executor", "constructor", "__proto__", "toString", "hasOwnProperty"]) {
      expect(() => roleToolsFor(role), role).toThrow(UnknownRoleError);
      expect(() => roleToolsDigest(role), role).toThrow(UnknownRoleError);
    }
    expect(() => roleToolsFor(undefined as unknown as string)).toThrow(UnknownRoleError);
  });
});

// D#749 V2b (V5 card review): the exact browser list is pinned here, so adding javascript_tool, file_upload, upload_image or form_input to it turns this red.
describe("the deploy verifier's exact tool list", () => {
  it("is the three read tools and exactly these nine browser tools, in this order", () => {
    expect([...roleToolsFor(DEPLOY_VERIFIER_ROLE)]).toEqual([
      "Read", "Glob", "Grep",
      ...["tabs_context_mcp", "tabs_create_mcp", "tabs_close_mcp", "navigate", "computer", "find", "read_page", "get_page_text", "read_console_messages"].map((tool) => `${CHROME_TOOL_PREFIX}${tool}`),
    ]);
  });

  it("the Playwright verifier runs without the three read tools while its digest still covers the signed list", () => {
    expect(roleToolsDigest(DEPLOY_VERIFIER_ROLE, "playwright_runner")).toBe(cloudDigest(DEPLOY_VERIFIER_ROLE, "playwright_runner"));
    const run = roleToolsFor(DEPLOY_VERIFIER_ROLE, "playwright_runner");
    for (const tool of ["Read", "Glob", "Grep"]) expect(run, tool).not.toContain(tool);
    expect(run.length).toBeGreaterThan(0);
    expect(roleToolsFor(DEPLOY_VERIFIER_ROLE, "chrome_runner")).toEqual(expect.arrayContaining(["Read", "Glob", "Grep"]));
  });

  it("holds none of the five extension tools that run script, read request headers, upload a file or fill a form", () => {
    const entry = roleToolsFor(DEPLOY_VERIFIER_ROLE).join(" ");
    for (const never of ["javascript_tool", "file_upload", "upload_image", "form_input", "read_network_requests"]) expect(entry, never).not.toContain(never);
  });
});
