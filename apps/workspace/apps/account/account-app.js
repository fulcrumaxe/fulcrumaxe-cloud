// PH-3.13 H6a, H6b: the Account window. It holds "Download my data" (POST /api/v1/account/export) and "Disconnect everything"
// (POST /api/v1/account/disconnect-all). H6c adds "Delete this account" (POST /api/v1/account/delete, typed confirmation checked again by the
// server) and, while a request is open, a banner with the date and "Cancel deletion" (POST /api/v1/account/delete/cancel). Nothing is deleted
// by H6c: the account is paused for 14 days and the purge is a later change. The date is always formatted, never a raw timestamp.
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
import { licenceWarning } from "./licences-go.js";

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
const DISCONNECT_WARNING = "Requesting deletion disconnects your model key, Vercel token and Hetzner token now; cancelling will not reconnect them.";
const DELETE_SENTENCES = {
  reauth_required: "For your safety, sign in again, then try again.",
  insufficient_role: "Only an owner can delete the account.",
  confirmation_mismatch: "That is not the text we asked for.",
  deletion_pending: "This account is already waiting to be deleted.",
  public_servers_exist: "Delete your servers that have a public address first, in Machines. Then delete the account.",
  billing_unconfirmed: "The deletion is pending, but we could not confirm billing. Cancel it from the banner to undo it, or leave it.",
  no_deletion_pending: "There is no deletion to cancel.",
};
const CANCEL_SENTENCES = { insufficient_role: "Only owners and admins can cancel the deletion.", no_deletion_pending: "There is no deletion to cancel.", deletion_changed: "The deletion changed while you were cancelling it. Look at the date again." };
const SUBSCRIPTION_WORDS = {
  ends_with_period: "Your subscription will end with the period you have paid for.",
  already_ending: "Your subscription was already set to end with the period you have paid for.",
  none: "",
  ended: "",
};

function deleteFailureSentence(e, table) {
  if (!(e instanceof ApiFailure)) return GENERIC;
  if (e.status === 0) return "The server could not be reached.";
  if (e.status === 429) return "You can only do this so often. " + retryWords(waitSeconds(e));
  if (e.status === 502 && e.code !== "billing_unconfirmed") return "We could not reach billing. Nothing was changed. Try again.";
  return table[e.code] || GENERIC;
}

/** "5 January 2027": the due date as a person reads it, in their own locale; never the raw timestamp. */
function dueWords(iso) {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? "" : d.toLocaleDateString(undefined, { year: "numeric", month: "long", day: "numeric" });
}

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
  const banner = h("div", { class: "ac-banner", role: "status", hidden: true, "data-testid": "ac-banner" });
  const deleteSection = h("div", { class: "ac-delete", "data-testid": "ac-delete" });
  const deleteInput = h("input", { class: "ac-input", type: "text", id: "ac-delete-confirm", autocomplete: "off", autocapitalize: "off", spellcheck: "false", "data-testid": "ac-delete-confirm", onInput: () => { askLicences(); syncDelete(); }, onFocus: () => askLicences() });
  const licenceBox = h("div", {});
  const deleteLabel = h("label", { class: "ac-label", for: "ac-delete-confirm", "data-testid": "ac-delete-label" });
  const deleteButton = h("button", { class: "ac-button", type: "button", disabled: true, "data-testid": "ac-delete-button", onClick: requestDelete }, "Delete this account");
  const deleteNotice = h("p", { class: "ac-notice", role: "status", "aria-live": "polite", "data-testid": "ac-delete-notice" });
  const deleteSignIn = h("a", { class: "ac-link", href: "/api/auth/github", target: "_blank", rel: "noopener noreferrer", hidden: true, "data-testid": "ac-delete-signin" }, "Sign in again (opens in a new window)");
  const deleteResults = h("div", { class: "ac-results", "data-testid": "ac-delete-results" });
  const cancelButton = h("button", { class: "ac-button", type: "button", "data-testid": "ac-cancel-delete", onClick: cancelDelete }, "Cancel deletion");
  const cancelNotice = h("p", { class: "ac-notice", role: "status", "aria-live": "polite", "data-testid": "ac-cancel-notice" });
  let confirmText = "";
  let role = "member";
  let dueAt = null;
  let deleting = false;
  let licencesAsked = false;
  let licencesKnown = false;
  const root = h("div", { class: "ac-app", "data-testid": "ac-app", "data-no-preview": "" },
    banner,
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
    h("h2", { class: "ac-heading ac-section" }, "Delete this account"),
    deleteSection,
  );
  host.replaceChildren(root);
  renderDelete();
  loadAccount();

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

  function sayIn(el, text, isError) {
    el.textContent = text || "";
    el.className = "ac-notice" + (text ? " ac-notice-on" : "") + (isError ? " ac-notice-error" : "");
  }

  function syncDelete() {
    deleteButton.disabled = deleting || !licencesKnown || confirmText === "" ||deleteInput.value.trim().toLowerCase() !== confirmText.toLowerCase();
  }

  /** Asked when an owner reaches the confirmation, not when the window opens: the list can answer "no such feature". The button waits for the answer, so nobody can confirm without having been told. */
  async function askLicences() {
    if (licencesAsked || role !== "owner") return;
    licencesAsked = true;
    const note = await licenceWarning((url) => api("GET", url, undefined, abort.signal));
    if (destroyed) return;
    licencesKnown = true;
    licenceBox.replaceChildren(...(note ? [h("p", { class: "ac-warning", role: "note", "data-testid": "ac-delete-licences" }, note)] : []));
    syncDelete();
  }

  /** The banner (every member sees it) and the section under it, from the account's own answer. */
  function renderDelete() {
    const pending = typeof dueAt === "string" && dueWords(dueAt) !== "";
    banner.hidden = !pending;
    banner.replaceChildren();
    if (pending) {
      banner.appendChild(h("p", { class: "ac-banner-text", "data-testid": "ac-banner-text" }, "This account will be deleted on " + dueWords(dueAt) + "."));
      // Only an owner or admin is offered the cancel; a member just sees the date.
      if (role === "owner" || role === "admin") {
        banner.appendChild(cancelButton);
        banner.appendChild(cancelNotice);
      }
    }
    deleteSection.replaceChildren(
      pending
        ? h("div", {}, h("p", { class: "ac-text" }, "A deletion is waiting. Until " + dueWords(dueAt) + " the account is paused and nothing has been deleted; cancel it from the banner at the top to carry on."), deleteNotice)
        : h("div", {},
            h("p", { class: "ac-text" }, "Asks to delete the account. For 14 days nothing is deleted: the account is paused, the stored model key, Vercel token and Hetzner token are removed, and your subscription ends with the period you have paid for. Cancel any time in those 14 days to carry on (the removed keys must be connected again). Only an owner can ask. You must have signed in within the last 15 minutes."),
            h("p", { class: "ac-warning", role: "note", "data-testid": "ac-delete-warning" }, DISCONNECT_WARNING),
            role === "owner" ? licenceBox : null,
            role !== "owner" ? h("p", { class: "ac-muted" }, "Only an owner can ask to delete the account.") : confirmText === "" ? null : h("div", {}, deleteLabel, deleteInput, deleteButton),
            deleteNotice, deleteSignIn),
      deleteResults,
    );
    deleteLabel.textContent = "Type \"" + confirmText + "\" to confirm";
    syncDelete();
  }

  async function loadAccount() {
    try {
      const a = await api("GET", "/api/v1/account", undefined, abort.signal);
      if (destroyed) return;
      confirmText = typeof (a && a.deletion_confirm_text) === "string" ? a.deletion_confirm_text : "";
      dueAt = typeof (a && a.deletion_due_at) === "string" ? a.deletion_due_at : null;
      role = a && (a.your_role === "owner" || a.your_role === "admin") ? a.your_role : "member";
      renderDelete();
    } catch {
      if (!destroyed) sayIn(deleteNotice, "Couldn't load the account. Close this window and open it again.", true);
    }
  }

  async function requestDelete() {
    if (deleting || destroyed || deleteInput.value.trim().toLowerCase() !== confirmText.toLowerCase()) return;
    deleting = true;
    syncDelete();
    deleteSignIn.hidden = true;
    sayIn(deleteNotice, "Asking…", false);
    try {
      const data = await api("POST", "/api/v1/account/delete", { confirm: deleteInput.value.trim() }, abort.signal);
      if (destroyed) return;
      dueAt = data.due_at;
      renderDelete();
      window.dispatchEvent(new CustomEvent("fulc:account-deletion-changed"));
      showResults(data, deleteResults);
      const words = SUBSCRIPTION_WORDS[data.subscription] || "";
      sayIn(deleteNotice, "The account will be deleted on " + dueWords(dueAt) + "." + (words ? " " + words : ""), false);
    } catch (e) {
      if (!destroyed) {
        sayIn(deleteNotice, deleteFailureSentence(e, DELETE_SENTENCES), true);
        deleteSignIn.hidden = !(e instanceof ApiFailure && e.code === "reauth_required");
        if (e instanceof ApiFailure && (e.code === "deletion_pending" || e.code === "billing_unconfirmed")) loadAccount();
      }
    } finally {
      deleting = false;
      syncDelete();
    }
  }

  async function cancelDelete() {
    if (destroyed) return;
    cancelButton.disabled = true;
    sayIn(cancelNotice, "Cancelling…", false);
    try {
      const data = await api("POST", "/api/v1/account/delete/cancel", undefined, abort.signal);
      if (destroyed) return;
      dueAt = null;
      renderDelete();
      window.dispatchEvent(new CustomEvent("fulc:account-deletion-changed"));
      const words = [
        "Deletion cancelled.",
        data && data.still_paused === true ? "The account is still paused from before; resume it when you are ready." : "Your account is running again.",
        data && data.subscription === "ended" ? "Your paid period ended while it was waiting, so subscribe again to carry on." : "",
      ].filter(Boolean).join(" ");
      sayIn(deleteNotice, words, false);
    } catch (e) {
      if (!destroyed) {
        sayIn(cancelNotice, deleteFailureSentence(e, CANCEL_SENTENCES), true);
        if (e instanceof ApiFailure && (e.code === "no_deletion_pending" || e.code === "deletion_changed")) loadAccount();
      }
    } finally {
      cancelButton.disabled = false;
    }
  }

  function showResults(data, target) {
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
    (target || results).replaceChildren(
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
