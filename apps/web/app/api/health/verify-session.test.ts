import { describe, expect, it } from "vitest";
import { completeEnv } from "../../../test/support/envFixtures";
import { healthResponse } from "./handler";

/** D#6: the verification-session settings belong on staging only, and the user setting names one user. */
const OPERATOR = "operator-secret-0123456789-abcdefghij";
const ID = "11111111-1111-4111-8111-111111111111";
type Env = Record<string, string | undefined>;
interface Body { invalid: { name: string; reason: string }[]; invalid_optional: { name: string; reason: string }[] }

async function detail(env: Env) {
  const res = healthResponse({ ...env, CRON_SECRET: OPERATOR }, `Bearer ${OPERATOR}`);
  const text = await res.text();
  return { status: res.status, text, body: JSON.parse(text) as Body };
}

describe("health: verification session settings", () => {
  it.each(["FX_VERIFY_SESSION_REPO_IDS", "FX_VERIFY_SESSION_USER_ID"])("is an error when %s is present on production, named without its value", async (name) => {
    for (const value of [ID, "not-an-id"]) {
      const res = await detail({ ...completeEnv("production"), [name]: value });
      expect(res.status).toBe(503);
      expect(res.body.invalid).toEqual([{ name, reason: "verify_session_setting_on_production" }]);
      expect(res.body.invalid_optional.map((i) => i.name)).not.toContain(name);
      expect(res.text.includes(value)).toBe(false);
    }
  });

  it("is an error when the deployment says it is production by FX_DEPLOY_ENV alone", async () => {
    const res = await detail({ ...completeEnv("staging"), FX_DEPLOY_ENV: "production", FX_VERIFY_SESSION_USER_ID: ID });
    expect(res.body.invalid).toEqual([{ name: "FX_VERIFY_SESSION_USER_ID", reason: "verify_session_setting_on_production" }]);
  });

  it("is fine on staging, and two ids for the one user are reported there", async () => {
    const staging = { ...completeEnv("staging"), FX_DEPLOY_ENV: "staging", FX_VERIFY_SESSION_REPO_IDS: ID };
    const good = await detail({ ...staging, FX_VERIFY_SESSION_USER_ID: ID });
    expect([good.status, good.body.invalid, good.body.invalid_optional]).toEqual([200, [], []]);
    const two = await detail({ ...staging, FX_VERIFY_SESSION_USER_ID: `${ID},22222222-2222-4222-8222-222222222222` });
    expect(two.body.invalid_optional).toEqual([{ name: "FX_VERIFY_SESSION_USER_ID", reason: "not_a_uuid" }]);
  });
});
