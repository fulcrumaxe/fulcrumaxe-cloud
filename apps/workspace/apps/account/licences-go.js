// D#6 (M4): what "Delete this account" says of Machines licences, which go with the account. Apart from the window so that it can be asked without one.

/** What the delete section says, from the licence list's answer; "" when no licence would be lost. */
export function licencesGoWords(list) {
  const now = Date.now();
  const n = (Array.isArray(list && list.data) ? list.data : []).filter((l) => l && !l.taken_back && !(Date.parse(l.expires_at) <= now)).length;
  if (n === 0) return "";
  return n === 1 ? "This account has 1 Machines licence. It goes with the account and can't be got back." : "This account has " + n + " Machines licences. They go with the account and can't be got back.";
}
export const LICENCES_UNKNOWN = "We couldn't check for Machines licences. Any the account has go with it and can't be got back.";

/** Never throws. A deployment without the list has no licences. */
export async function licenceWarning(get) {
  try {
    return licencesGoWords(await get("/api/v1/machine-licences"));
  } catch (e) {
    return e && e.status === 404 ? "" : LICENCES_UNKNOWN;
  }
}
