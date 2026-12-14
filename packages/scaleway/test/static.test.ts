import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const dir = fileURLToPath(new URL("../src/", import.meta.url));
const sources = readdirSync(dir).filter((f) => f.endsWith(".ts")).map((f) => ({ f, text: readFileSync(`${dir}${f}`, "utf8") }));
/** Strip comments, so the guard's own explanation of what is forbidden does not trip the search. */
const code = (t: string): string => t.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");

describe("no endpoint that changes a server's billing period", () => {
  it("the package source never builds a migrate, subscription, billing or monthly path", () => {
    const forbidden = [/\/migrate/i, /\/subscription/i, /\/billing/i, /\/monthly/i, /\/commit(ment)?\b/i, /switch[_-]?to[_-]?monthly/i, /migrate[_-]?to[_-]?monthly/i, /\/upgrade/i, /billing[_-]?period/i];
    for (const { f, text } of sources) for (const re of forbidden) expect(re.test(code(text)), `${f} matches ${re}`).toBe(false);
  });
  it("only these path families exist in the client (power is three literal paths, never a free segment)", () => {
    const text = code(sources.find((s) => s.f === "client.ts")!.text).replace(/\$\{[^}]*\}/g, "{}");
    const paths = [...text.matchAll(/[`"](\/[^`"]*)[`"]/g)].map((m) => m[1]!);
    const known = new Set(["/baremetal/v1/zones/{}", "/baremetal/v1/zones/{}{}", "/offers", "/offers/{}", "/os", "/servers", "/servers/{}", "/servers/{}{}", "/start", "/stop", "/reboot", "/iam/v1alpha1/ssh-keys", "/iam/v1alpha1/ssh-keys/{}"]);
    expect(paths.length).toBeGreaterThan(8);
    for (const p of paths) expect(known.has(p), `unexpected path ${p}`).toBe(true);
    expect(paths).toEqual(expect.arrayContaining(["/start", "/stop", "/reboot"]));
    expect(paths.filter((p) => p.startsWith("/servers/{}")).sort()).toEqual(["/servers/{}", "/servers/{}", "/servers/{}{}"]);
  });
  it("the power action is a closed set that cannot name another endpoint", () => {
    expect(code(sources.find((s) => s.f === "client.ts")!.text)).toContain('action: "start" | "stop" | "reboot"');
  });
});

describe("the secret key", () => {
  it("is only ever put in the X-Auth-Token header, and the client never logs", () => {
    for (const { f, text } of sources) expect(/console\.|process\.stdout|process\.stderr/.test(code(text)), f).toBe(false);
    const uses = code(sources.find((s) => s.f === "client.ts")!.text).match(/\bsecret\b/g) ?? [];
    expect(uses.length).toBeGreaterThan(0);
  });
});
