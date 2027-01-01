// D#6 (M4): more days of updates than the licence service signs would switch the licence texts off without a word, so the start is refused instead.
import { afterEach, describe, expect, it } from "vitest";
import { register } from "../instrumentation";

// The other start-up check wants these.
const PRICES = ["STRIPE_PRICE_ID_STARTER", "STRIPE_PRICE_ID_TEAM", "STRIPE_PRICE_ID_SCALE"] as const;
const NAMES = ["NEXT_RUNTIME", "MACHINE_LICENCE_UPDATE_DAYS", "DATABASE_URL_APP_USER", ...PRICES] as const;
const saved = Object.fromEntries(NAMES.map((name) => [name, process.env[name]]));

describe("MACHINE_LICENCE_UPDATE_DAYS at start-up", () => {
  afterEach(() => {
    for (const name of NAMES) {
      if (saved[name] === undefined) delete process.env[name];
      else process.env[name] = saved[name];
    }
  });

  const start = async (days: string | undefined) => {
    process.env.NEXT_RUNTIME = "nodejs";
    delete process.env.DATABASE_URL_APP_USER;
    for (const name of PRICES) process.env[name] = "price_TEST";
    if (days === undefined) delete process.env.MACHINE_LICENCE_UPDATE_DAYS;
    else process.env.MACHINE_LICENCE_UPDATE_DAYS = days;
    await register();
  };

  it("refuses the start for a number of days that cannot be signed, naming the setting and the limit", async () => {
    for (const days of ["1096", "3650", "0", "1.5", "a year"]) {
      await expect(start(days), days).rejects.toThrow("MACHINE_LICENCE_UPDATE_DAYS has to be a whole number of days from 1 to 1095");
    }
  });

  it("starts with it unset, empty or within the limit", async () => {
    for (const days of [undefined, "", "1", "365", " 1095 "]) await expect(start(days), String(days)).resolves.toBeUndefined();
  });
});
