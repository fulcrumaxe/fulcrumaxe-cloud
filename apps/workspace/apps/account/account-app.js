// PH-3.13 H6a, H6b: the Account window. It holds "Download my data" (POST /api/v1/account/export) and "Disconnect everything"
// (POST /api/v1/account/disconnect-all). The delete and cancel-deletion controls join it in the next changes (H6c, H6d).
//
// Rules this file keeps:
//   * The file is built in the browser from the response and handed to the browser's own download. Nothing of it is
//     rendered, logged, stored or put in a URL; the object URL is revoked as soon as the click is made.
//   * Every sentence on screen is this file's own. error.message is never displayed.
//   * The server decides who may download or disconnect (owner or admin, signed in within 15 minutes); the buttons are always
//     offered and the server's 403 is the answer a member sees.
//   * Disconnect everything needs the word "disconnect" typed first. The answer is shown part by part, in our words; GitHub is
//     never touched, so the installations come back as links to GitHub's own page, named by owner and App kind.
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

const DISCONNECT_SENTENCES = {
  reauth_required: "For your safety, sign in again, then disconnect.",
  insufficient_role: "Only owners and admins can disconnect the account.",
};
const RESULT_WORDS = { disconnected: "Disconnected", not_connected: "Nothing was connected", failed: "Not disconnected" };
const PART_LABELS = { model_key: "Model key", vercel: "Vercel", hetzner: "Hetzner" };
const KIND_WORDS = { team: "Team App", team_readonly: "Read-only team App", site_kit: "Site kit App" };
const REASON_WORDS = { credential_in_use: "a server is being deleted with this token. Wait for it to finish, then try again." };
const CONFIRM_WORD = "disconnect";

function disconnectFailureSentence(e) {
  if (!(e instanceof ApiFailure)) return GENERIC;
  if (e.status === 0) return "The server could not be reached.";
  if (e.status === 429) return "You can only do this so often. " + retryWords(waitSeconds(e));
  return DISCONNECT_SENTENCES[e.code] || GENERIC;
}

export function mountAccount(host) {
  const abort = new AbortController();
  let destroyed = false;
  let busy = false;
  let disconnecting = false;

  const notice = h("p", { class: "ac-notice", role: "status", "aria-live": "polite", "data-testid": "ac-notice" });
  const button = h("button", { class: "ac-button", type: "button", "data-testid": "ac-export", onClick: download }, "Download my data");
  const signIn = h("a", { class: "ac-link", href: "/api/auth/github", target: "_blank", rel: "noopener noreferrer", hidden: true, "data-testid": "ac-signin" }, "Sign in again (opens in a new window)");
  const confirmInput = h("input", { class: "ac-input", type: "text", id: "ac-confirm", autocomplete: "off", autocapitalize: "off", spellcheck: "false", "data-testid": "ac-confirm", onInput: syncConfirm });
  const disconnectButton = h("button", { class: "ac-button", type: "button", disabled: true, "data-testid": "ac-disconnect", onClick: disconnectAll }, "Disconnect everything");
  const disconnectNotice = h("p", { class: "ac-notice", role: "status", "aria-live": "polite", "data-testid": "ac-disconnect-notice" });
  const disconnectSignIn = h("a", { class: "ac-link", href: "/api/auth/github", target: "_blank", rel: "noopener noreferrer", hidden: true, "data-testid": "ac-disconnect-signin" }, "Sign in again (opens in a new window)");
  const results = h("div", { class: "ac-results", "data-testid": "ac-results" });
  const root = h("div", { class: "ac-app", "data-testid": "ac-app", "data-no-preview": "" },
    h("h2", { class: "ac-heading" }, "Your data"),
    h("p", { class: "ac-text" }, "Download a copy of what this account holds: settings, members, repos, discussions, work items, runs and their events, usage, and the account's audit log. Keys, tokens and invitee emails are never included."),
    h("p", { class: "ac-muted" }, "One download every 10 minutes, at most 5 a day. You must have signed in within the last 15 minutes."),
    button,
    notice,
    signIn,
    h("h2", { class: "ac-heading ac-section" }, "Disconnect everything"),
    h("p", { class: "ac-text" }, "Removes the stored model key, Vercel token and Hetzner token. Servers at Hetzner and everything on GitHub stay as they are; you can connect each one again later. Your GitHub App installations are listed afterwards, with links to uninstall them on GitHub if you want to."),
    h("p", { class: "ac-muted" }, "At most 3 times an hour. You must have signed in within the last 15 minutes."),
    h("label", { class: "ac-label", for: "ac-confirm" }, "Type \"" + CONFIRM_WORD + "\" to confirm"),
    confirmInput,
    disconnectButton,
    disconnectNotice,
    disconnectSignIn,
    results,
  );
  host.replaceChildren(root);

  function say(text, isError) {
    notice.textContent = text || "";
    notice.className = "ac-notice" + (text ? " ac-notice-on" : "") + (isError ? " ac-notice-error" : "");
  }

  function syncConfirm() {
    disconnectButton.disabled = disconnecting || confirmInput.value.trim().toLowerCase() !== CONFIRM_WORD;
  }

  function sayDisconnect(text, isError) {
    disconnectNotice.textContent = text || "";
    disconnectNotice.className = "ac-notice" + (text ? " ac-notice-on" : "") + (isError ? " ac-notice-error" : "");
  }

  function showResults(data) {
    const parts = Array.isArray(data && data.parts) ? data.parts : [];
    const installs = Array.isArray(data && data.installations) ? data.installations : [];
    const list = h("ul", { class: "ac-list", "data-testid": "ac-parts" });
    for (const p of parts) {
      const label = PART_LABELS[p.part] || "this";
      const result = RESULT_WORDS[p.result] ? p.result : "failed";
      const why = result === "failed" ? REASON_WORDS[p.reason] : "";
      const text = result === "failed" ? "Couldn't disconnect " + label + (why ? ": " + why : ", try again.") : label + ": " + RESULT_WORDS[result] + ".";
      list.appendChild(h("li", { class: "ac-part ac-part-" + result, "data-testid": "ac-part" }, text));
    }
    const installList = h("ul", { class: "ac-list", "data-testid": "ac-installs" });
    for (const i of installs) {
      installList.appendChild(h("li", { class: "ac-install", "data-testid": "ac-install" },
        (typeof i.name === "string" ? i.name : "") + " (" + (KIND_WORDS[i.app_kind] || "GitHub App") + ") ",
        typeof i.uninstall_url === "string" && i.uninstall_url.startsWith("https://github.com/")
          ? h("a", { class: "ac-link", href: i.uninstall_url, target: "_blank", rel: "noopener noreferrer" }, "Uninstall on GitHub (opens in a new window)")
          : null,
      ));
    }
    results.replaceChildren(
      h("h3", { class: "ac-subheading" }, "What happened"),
      list,
      installs.length
        ? h("div", {}, h("h3", { class: "ac-subheading" }, "GitHub installations"), h("p", { class: "ac-muted" }, "Nothing was removed on GitHub."), installList)
        : h("p", { class: "ac-muted" }, "No GitHub installations."),
    );
  }

  async function disconnectAll() {
    if (disconnecting || destroyed || confirmInput.value.trim().toLowerCase() !== CONFIRM_WORD) return;
    disconnecting = true;
    syncConfirm();
    disconnectSignIn.hidden = true;
    results.replaceChildren();
    sayDisconnect("Disconnecting…", false);
    try {
      const data = await api("POST", "/api/v1/account/disconnect-all", undefined, abort.signal);
      if (destroyed) return;
      showResults(data);
      const failed = Array.isArray(data && data.parts) && data.parts.some((p) => p.result === "failed");
      sayDisconnect(failed ? "Some parts were not disconnected." : "Done.", failed);
      confirmInput.value = "";
    } catch (e) {
      if (!destroyed) {
        sayDisconnect(disconnectFailureSentence(e), true);
        disconnectSignIn.hidden = !(e instanceof ApiFailure && e.code === "reauth_required");
      }
    } finally {
      disconnecting = false;
      syncConfirm();
    }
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
