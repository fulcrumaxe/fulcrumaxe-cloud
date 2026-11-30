import { describe, expect, it } from "vitest";
import { PARK_START_GUARD_MESSAGE, isParkStartGuardRefusal } from "../src/parkStartGuard.js";

/** FU-362 (a): the park guard's refusal is recognised by its SQLSTATE and its exact message, not by a prefix. */
describe("isParkStartGuardRefusal", () => {
  const pgError = (code: string | undefined, message: string): Error => Object.assign(new Error(message), code === undefined ? {} : { code });

  it("takes the guard's own refusal: 55000 and the exact message", () => {
    expect(isParkStartGuardRefusal(pgError("55000", PARK_START_GUARD_MESSAGE))).toBe(true);
  });
  it("refuses a message that only begins like the guard's, or that carries more", () => {
    for (const message of ["machine_park_start_guard", "machine_park_start_guard: something else", `${PARK_START_GUARD_MESSAGE} (and more)`, `x ${PARK_START_GUARD_MESSAGE}`, PARK_START_GUARD_MESSAGE.toUpperCase()]) {
      expect(isParkStartGuardRefusal(pgError("55000", message)), message).toBe(false);
    }
  });
  it("refuses the right message under another SQLSTATE, or none", () => {
    for (const code of ["23505", "42501", "P0001", "55006", undefined]) expect(isParkStartGuardRefusal(pgError(code, PARK_START_GUARD_MESSAGE)), String(code)).toBe(false);
  });
  it("refuses 55000 raised for another reason", () => {
    expect(isParkStartGuardRefusal(pgError("55000", "state_carry_start_guard: a carry is open"))).toBe(false);
  });
  it("refuses what is not an error object", () => {
    for (const value of [null, undefined, "55000", 55000, PARK_START_GUARD_MESSAGE, {}, { code: "55000" }, { message: PARK_START_GUARD_MESSAGE }]) expect(isParkStartGuardRefusal(value)).toBe(false);
  });
});
