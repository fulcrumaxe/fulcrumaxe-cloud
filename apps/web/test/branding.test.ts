// apps/web/test/branding.test.ts
//
// D#37 Correction C19d, task WS-B1 criterion 1: "GET /api/branding
// returns exactly the six keys and values in the table: no other key,
// and no version, environment, host or account data... branding.test.ts
// pins the exact body." The six owner-ruled values below are OWNER
// DECISION, 2026-09-25 (discussioncomment-18606574), not placeholders --
// this test is the pin that keeps them from drifting.

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { GET, dynamic } from "../app/api/branding/route";

const RULED_BODY = {
  page_title: "fulcrumaxe",
  product_name: "fulcrumaxe Forge",
  os_name: "fulcrumaxe Forge",
  system_tag: "fulcrumaxe Forge",
  copyright: "© fulcrumaxe",
  welcome_message: "Welcome to fulcrumaxe Forge.",
  // G3: the support page, served so every "contact support" screen and the Help entry read one value.
  support_url: "https://help.formalhosting.com",
};

describe("D#37 C19d WS-B1 criterion 1: GET /api/branding", () => {
  // The shared test setup defaults FX_DEPLOY_ENV to "dev" (every surface on, so the cloud name); these cases pin the unset value, so each starts without it.
  const savedDeployEnv = process.env.FX_DEPLOY_ENV;
  beforeEach(() => {
    delete process.env.FX_DEPLOY_ENV;
  });
  afterEach(() => {
    if (savedDeployEnv === undefined) delete process.env.FX_DEPLOY_ENV;
    else process.env.FX_DEPLOY_ENV = savedDeployEnv;
  });

  it("is dynamic (D#893: the product name follows the product profile)", () => {
    expect(dynamic).toBe("force-dynamic");
  });

  it("returns exactly the six owner-ruled keys and values plus the support link -- no more, no fewer", async () => {
    const body = await (await GET()).json();
    // toEqual is a full structural match: an extra key on either side
    // (version, env, host, account data, or the old name/shortName pair)
    // fails this just as surely as a wrong value would.
    expect(body).toEqual(RULED_BODY);
  });

  it("no longer returns the old name/shortName keys the shell never read", async () => {
    const body = await (await GET()).json();
    expect(body).not.toHaveProperty("name");
    expect(body).not.toHaveProperty("shortName");
  });
});
