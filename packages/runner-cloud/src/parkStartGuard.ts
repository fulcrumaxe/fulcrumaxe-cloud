/**
 * The refusal the database raises (migration 1133, `machine_park_start_guard`) when an engine start is inserted for a machine that is being stopped or is stopped. It is SQLSTATE 55000 with exactly this message, so a caller
 * recognises it by both: another error that merely begins with the function's name is not a park refusal, and neither is a 55000 raised for another reason.
 */
export const PARK_START_GUARD_MESSAGE = "machine_park_start_guard: the machine is being stopped";

export function isParkStartGuardRefusal(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const e = error as { code?: unknown; message?: unknown };
  return e.code === "55000" && e.message === PARK_START_GUARD_MESSAGE;
}
