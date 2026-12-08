// D#845 ON-28a: the pieces of "Place a project", "Move here" and "Remove project" on the Machines app that need no DOM (unit-tested with a fake call()). The page is runners-app.js.
// This file is loaded with import() the first time one of those controls is used, so it is not one of the files every cold boot asks for (the boot budget counts them).
// The sheet itself is the Onboarding picker (onboarding-engine.js) with the machine fixed, so the words and the rules of a place are the same ones, drawn once.
import { api, isBillingRedirect } from "../_lib/api.js";
import { RUNNERS_URL, actionSentence } from "./runners-fleet.js";
// The Repos app's own removal words and request, reused: one removal, said one way.
import { TITLE as REMOVE_TITLE, DELETE_LABEL, PR_LABEL, DEFAULT_TICKS, removeUrl, readAnswer, refusalSentence } from "../repos/repos-runners.js";

export { REMOVE_TITLE, DELETE_LABEL, PR_LABEL, DEFAULT_TICKS };
export const REMOVE_BODY = " stops working with fulcrumaxe. The GitHub repo itself is never deleted.";
export const REMOVE_STOP = "Its engine is stopped on its machine.";
export const PLAN_HELD = "You already have the Engine plan.";
export const PLAN_ADDED = "Engine added. This updates when the provider confirms the change.";
export const PLAN_FAILED = "The plan couldn't be started. Try again.";
export const ENGINE_ADDED = "An engine was added. Place the project again.";
export const REMOVED = "Removed.";
const enc = encodeURIComponent;
const aborted = (e) => !!e && e.name === "AbortError";

/** The onboarding engine module (the picker and its words), fetched with import() so this file adds no boot request of its own. */
export const loadEngine = () => import("../onboarding/onboarding-engine.js");

/**
 * Moves a repo onto this machine: the move route, with the carry choice the "Move to another machine" sheet offers (same body). Resolves { said, code }: `said` is "" when it was
 * accepted, else the sentence (never the server's own words), and `code` is the server's closed code (the sheet draws the matching button).
 */
export async function moveHere(repoId, toRunnerId, carry, { call = api, signal } = {}) {
  try {
    await call("POST", RUNNERS_URL + "/repos/" + enc(repoId) + "/move", carry ? { to_runner_id: toRunnerId, carry_state: true } : { to_runner_id: toRunnerId }, signal);
    return { said: "", code: "" };
  } catch (e) {
    if (aborted(e)) return { said: "", code: "" }; // the sheet was closed; the picker ignores the answer
    return { said: actionSentence(e), code: e && typeof e.code === "string" ? e.code : "" };
  }
}

/** Removes a project from its machine: the Repos app's route and body. Resolves "" when it was accepted, else the sentence to show. */
export async function removeProject(repoId, ticks, { call = api, signal } = {}) {
  try {
    const answer = readAnswer(await call("POST", removeUrl(repoId), { delete_sandbox: ticks.deleteSandbox === true, removal_pr: ticks.removalPr === true }, signal));
    return answer ? "" : refusalSentence(null);
  } catch (e) {
    return aborted(e) ? "" : refusalSentence(e);
  }
}

/**
 * "Choose plan": the checkout route Onboarding's and Team's buttons call. Resolves { said, note, url }: `note` is a settled answer (the plan was held or added), `url` is the provider's page
 * (https only, a billing host) to go to, `said` is the sentence for a failure.
 */
export async function startCheckout({ call = api, signal, origin = "" } = {}) {
  try {
    const r = await call("POST", "/api/v1/billing/checkout-session", { plan: "engine", quantity: 1, success_path: "/", cancel_path: "/" }, signal);
    if (r && r.already_held === true) return { said: "", note: PLAN_HELD, url: "" };
    if (r && r.added === true) return { said: "", note: PLAN_ADDED, url: "" };
    if (r && typeof r.url === "string" && isBillingRedirect(r.url, origin)) return { said: "", note: "", url: new URL(r.url).href };
    return { said: PLAN_FAILED, note: "", url: "" };
  } catch (e) {
    return { said: aborted(e) ? "" : e && e.status === 403 ? "Only an owner can choose the plan." : PLAN_FAILED, note: "", url: "" };
  }
}

/** The full name of a repo from the picker's list, or "" when the read fails or does not list it (the line then names no repo). */
export async function repoNameOf(repoId, { call = api, signal } = {}) {
  try {
    const body = await call("GET", RUNNERS_URL + "/repos/picker", undefined, signal);
    const hit = body && Array.isArray(body.repos) ? body.repos.find((r) => r && typeof r.id === "string" && r.id.toLowerCase() === String(repoId).toLowerCase()) : null;
    return hit && typeof hit.name === "string" ? hit.name : "";
  } catch {
    // fx-swallow-ok: no name means the line says "this project"; nothing else depends on it
    return "";
  }
}
export const pickLine = (name) => "Pick the machine for " + (name || "this project") + ".";
