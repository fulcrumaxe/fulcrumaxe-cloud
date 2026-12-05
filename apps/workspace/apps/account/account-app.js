// PH-3.13 H6a: the Account window. Today it holds one thing: "Download my data" (POST /api/v1/account/export).
// The delete, disconnect-all and cancel-deletion controls join it in the next changes (H6b to H6d).
//
// Rules this file keeps:
//   * The file is built in the browser from the response and handed to the browser's own download. Nothing of it is
//     rendered, logged, stored or put in a URL; the object URL is revoked as soon as the click is made.
//   * Every sentence on screen is this file's own. error.message is never displayed.
//   * The server decides who may download (owner or admin, signed in within 15 minutes); the button is always offered
//     and the server's 403 is the answer a member sees.
import { h } from "../_lib/dom.js";
import { api, ApiFailure, retryWords, waitSeconds } from "../_lib/api.js";

const GENERIC = "That didn't work. Try again.";
const SENTENCES = {
  reauth_required: "For your safety, sign in again, then download your data.",
  insufficient_role: "Only owners and admins can download the account's data.",
  export_too_large: "Your data is too large to download in one file.",
};

function failureSentence(e) {
  if (!(e instanceof ApiFailure)) return GENERIC;
  if (e.status === 0) return "The server could not be reached.";
  if (e.status === 429) return "You can only download so often. " + retryWords(waitSeconds(e));
  return SENTENCES[e.code] || GENERIC;
}

export function mountAccount(host) {
  const abort = new AbortController();
  let destroyed = false;
  let busy = false;

  const notice = h("p", { class: "ac-notice", role: "status", "aria-live": "polite", "data-testid": "ac-notice" });
  const button = h("button", { class: "ac-button", type: "button", "data-testid": "ac-export", onClick: download }, "Download my data");
  const signIn = h("a", { class: "ac-link", href: "/api/auth/github", target: "_blank", rel: "noopener noreferrer", hidden: true, "data-testid": "ac-signin" }, "Sign in again (opens in a new window)");
  const root = h("div", { class: "ac-app", "data-testid": "ac-app", "data-no-preview": "" },
    h("h2", { class: "ac-heading" }, "Your data"),
    h("p", { class: "ac-text" }, "Download a copy of what this account holds: settings, members, repos, discussions, work items, runs and their events, usage, and the account's audit log. Keys, tokens and invitee emails are never included."),
    h("p", { class: "ac-muted" }, "One download every 10 minutes, at most 5 a day. You must have signed in within the last 15 minutes."),
    button,
    notice,
    signIn,
  );
  host.replaceChildren(root);

  function say(text, isError) {
    notice.textContent = text || "";
    notice.className = "ac-notice" + (text ? " ac-notice-on" : "") + (isError ? " ac-notice-error" : "");
  }

  async function download() {
    if (busy || destroyed) return;
    busy = true;
    button.disabled = true;
    signIn.hidden = true;
    say("Preparing your file…", false);
    try {
      const data = await api("POST", "/api/v1/account/export", undefined, abort.signal);
      if (destroyed) return;
      const url = URL.createObjectURL(new Blob([JSON.stringify(data)], { type: "application/json" }));
      const link = h("a", { href: url, download: "account-data-" + new Date().toISOString().slice(0, 10) + ".json" });
      document.body.appendChild(link);
      link.click();
      link.remove();
      URL.revokeObjectURL(url);
      say("Your file was downloaded.", false);
    } catch (e) {
      if (!destroyed) {
        say(failureSentence(e), true);
        signIn.hidden = !(e instanceof ApiFailure && e.code === "reauth_required");
      }
    } finally {
      busy = false;
      button.disabled = false;
    }
  }

  return {
    destroy() {
      destroyed = true;
      abort.abort();
      host.replaceChildren();
    },
  };
}

let current = null;
const FULC = window.FULC;
if (!FULC || typeof FULC.register !== "function") {
  throw new Error("Account app: the FULC SDK global is missing");
}
FULC.register({
  id: "account",
  title: "Account",
  icon: "ACC",
  defaultSize: { w: 560, h: 380 },
  onOpen({ contentEl }) {
    if (current) current.destroy();
    current = mountAccount(contentEl);
  },
  onClose() {
    if (current) current.destroy();
    current = null;
  },
});
