// Email deep links into the Team app (`#/team/console?repo=<uuid>&item=<kind>:<uuid>`). The shell only decides WHETHER the hash is a Team link and opens the app with it;
// the app reads it with its own strict parser and treats anything it cannot read as "not available". The GitHub sign-in redirect drops the fragment, so the link is kept in
// sessionStorage (same key as apps/team/team-link.js) by the sign-in link and restored here once the desktop is up.
export const TEAM_LINK_KEY = "fulc.team-link";
export const TEAM_LINK = /^#\/team\/console(?:\?[A-Za-z0-9=&:_.-]*)?$/;
const MAX_LINK = 300;

export const isTeamLink = (hash) => typeof hash === "string" && hash.length <= MAX_LINK && TEAM_LINK.test(hash);

/** Keeps the page's Team link (or the given one) across the redirect to the sign-in. Never throws: a refusal by storage only loses the link. */
export function stashTeamLink(win = window, hash = win.location.hash) {
  if (!isTeamLink(hash)) return false;
  try {
    win.sessionStorage.setItem(TEAM_LINK_KEY, hash);
    return true;
  } catch {
    return false; // fx-swallow-ok: storage refused; the sign-in still works and the person opens the Console by hand
  }
}

/** The stashed link, removed as it is read, or "". */
export function takeTeamLink(win = window) {
  try {
    const v = win.sessionStorage.getItem(TEAM_LINK_KEY) || "";
    win.sessionStorage.removeItem(TEAM_LINK_KEY);
    return isTeamLink(v) ? v : "";
  } catch {
    return ""; // fx-swallow-ok: storage refused; there is no link to restore
  }
}

/**
 * After the desktop is up: restores a link kept across the sign-in (only when the page itself carries no Team link), then opens the Team app with the link, now and on every
 * later change of the hash. The window manager hands the app the link as its launch argument (a frozen JSON object, which the app validates).
 */
export function openTeamLinkWhenReady(win = window) {
  const restored = takeTeamLink(win);
  if (restored && !isTeamLink(win.location.hash)) win.history.replaceState(null, "", win.location.pathname + win.location.search + restored);
  let tries = 0;
  const open = () => {
    const hash = win.location.hash;
    if (!isTeamLink(hash)) return;
    if (win.currentStep === "DESKTOP" && win.FULCWM) win.setTimeout(() => win.FULCWM.open("team", { link: hash }), 0);
    else if (++tries < 100) win.setTimeout(open, 100);
  };
  open();
  win.addEventListener("hashchange", () => { tries = 0; open(); });
}

if (typeof window !== "undefined") window.FULCDeepLink = { stashTeamLink, openTeamLinkWhenReady };
