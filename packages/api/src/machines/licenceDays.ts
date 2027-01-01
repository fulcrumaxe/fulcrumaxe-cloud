// D#6 (M4): for how many days after the purchase a licence includes newer versions. Apart from the signer so that the start-up can ask without loading it.

export const LICENCE_UPDATE_DAYS_ENV = "MACHINE_LICENCE_UPDATE_DAYS";
/** The licence service signs no day of updates more than three years ahead, and a purchase is never later than today. */
export const MOST_UPDATE_DAYS = 3 * 365;

/** The number of days, or null for anything the service would not sign. */
export function updateDaysOf(raw: string): number | null {
  const days = raw.trim();
  return /^[1-9][0-9]{0,3}$/.test(days) && Number(days) <= MOST_UPDATE_DAYS ? Number(days) : null;
}

/** For the start-up: a value that is set and unusable stops it, instead of switching the licence texts off without a word. */
export function assertLicenceUpdateDays(env: Record<string, string | undefined> = process.env): void {
  const raw = env[LICENCE_UPDATE_DAYS_ENV]?.trim() ?? "";
  if (raw !== "" && updateDaysOf(raw) === null) throw new Error(`${LICENCE_UPDATE_DAYS_ENV} has to be a whole number of days from 1 to ${MOST_UPDATE_DAYS}, or unset`);
}
