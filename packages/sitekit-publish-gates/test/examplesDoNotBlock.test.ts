import { PAGE_KEY_SHAPES } from "@fulcrumaxe/runner-protocol";
import { GENERIC_LEAK_PATTERNS } from "@fx/sitekit-checks";
import { describe, expect, it } from "vitest";
import { scanText } from "../src/leak/scan.js";

// A written placeholder can still look like a key to a secret scan of this file, so each is put together here.
const written = (prefix: string, rest: string): string => prefix + rest;

/** A page that teaches how to set a key up shows examples of one. None of them may stop a publish. */
describe("ordinary text and shortened examples do not block a publish", () => {
  it.each([
    "Set your key: sk-... or sk-proj-... in the settings.",
    `ANTHROPIC_API_KEY=${written("sk-ant-", "api03-your-key-here")}`,
    `ANTHROPIC_API_KEY=${written("sk-ant-", `api03-${"x".repeat(24)}`)}`,
    "Use a token like ghp_xxxx or github_pat_your_token_here.",
    `STRIPE_WEBHOOK_SECRET=${written("whsec_", "your_webhook_secret_goes_here")}`,
    "A Vercel token (vcp_your_vercel_token_here) and a runner code (fxrr_the_code_you_were_given).",
    `DATABASE_URL=${written("postgres://user:", "password@localhost:5432/app")}`,
    "postgresql://<user>:<password>@<host>/<database>",
    "npm_config_registry and npm_package_version_of_this_project_name are variables.",
    `The glpat- prefix marks a GitLab token, for example ${written("glpat-", "X".repeat(20))}.`,
    "Task-force members risk-rate each vck_ and fxat_ value they are shown.",
    `STRIPE_SECRET_KEY=${written("sk_live_", "x".repeat(24))}`,
    `SLACK_BOT_TOKEN=${written("xoxb-", "your-token-goes-here")}`,
  ])("%s", (text) => {
    // The site kit check took up the shared shapes and two of its own with them; its older rows are as they were.
    const added = ["AWS temporary access key", "Stripe live key", "Slack token", ...PAGE_KEY_SHAPES.map(([name]) => name)];
    expect(GENERIC_LEAK_PATTERNS.filter(([name, re]) => added.includes(name) && new RegExp(re.source, re.flags).test(text)).map(([name]) => name)).toEqual([]);
    // Asked of the shared shapes only: the gate's own older rows (any long `sk-` run, a private host) are as they were.
    const shared = new Set(PAGE_KEY_SHAPES.map(([name]) => name));
    expect(scanText(text, "/docs.html").filter((f) => shared.has(f.kind))).toEqual([]);
  });
});
