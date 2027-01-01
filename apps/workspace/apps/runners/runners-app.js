// D#845 MC-10a: the app is now Machines, with three tabs: Machines (what each machine is and what it runs), Servers (MC-10b) and Fleet (the page below).
// D#605 FL-9: the Runners app, the fleet page. One row per runner with its state, version, current runs, capacity, last check-in, repos, credential
// mode, labels and facts; the controls the caller is offered (each disabled one shows its reason); the account line; and the "Add a runner" sheet.
//
// The words and every decision come from GET /api/runners (runners-fleet.js words them). Every node is built with h(), so server text renders as text.
// Controls use aria-disabled, not disabled, so a pressed control keeps focus while its request is in flight, and a second press is ignored.
// After a dialog closes, focus goes back to the control that opened it, found by id because the list is rebuilt after every read.
import { guardPresses, h, surfaceOn, timeNode } from "../_lib/dom.js";
import { on, onRefresh } from "../../core/cloud-live.js";
import {
  CHECK_READ_FAILED, SANDBOX_ACTION, MODE_WORDS, ONLY_ADMINS, TTL_CHOICES, FLEET_REFRESH_MS, accountText, agoText, capacityText, controlList, createAdder, createFleet, factsText, NO_PREFLIGHT, PREFLIGHT_OK, preflightLines, heldBackText, loadRepoChoices, provText, runnerLimitText, sandboxCommandText, sandboxConfirm, sandboxControls, sandboxLine, sandboxQuotaLines, sandboxStatusText, stateParts, versionText,
  KVM_NOTE, MACHINES_UNAVAILABLE, NO_MACHINES, ONLY_ADMINS_ADD, TABS, addSteps, createMachines, tierText, needsVmInstall, vmInstallNodes, VM_INSTALL_COMMAND, needsVmToken, VM_TOKEN_COMMAND, VM_TOKEN_LINE, VM_TOKEN_STAYS,
  BILLED_BY, CONNECT_FIRST, HETZNER_REFUSED, HETZNER_STEPS, ONLY_ADMINS_CREATE, ONLY_ADMINS_HETZNER, ONLY_ADMINS_SEE, PRICES_FAILED, SLOW_DOWN, TIER_NOTICE, availableIn, connectedText, createCreator, createSentence, createServers, offeredIn, priceLine, specsText, totalText, unlabelledText,
} from "./runners-fleet.js";
import { ENGINE_TOKEN_ACTION, ENGINE_TOKEN_WORDS, LOGOUT_SENTENCE, SIGNIN_ENABLES, ONLY_ADMINS_ACT, REBOOT_SENTENCE, SERVER_WORDS, SLOW_WORDS, BOOT_STALLED_WORDS, bootFailedLine, createGhSignIn, GH_LOGOUT_SENTENCE, createSignIn, cancelSentence, deleteSentence, isStuck, nameMatches, moveProject, moveTargets, SWITCH_ACTION, loadSwitchTargets, switchProject, switchSentence, notConnectedYet, orphanSentence, serverAct, serverActions, serverLines, ADD_ENGINE, ENGINE_FULL, ENGINE_NO_PRICE, ENGINE_ONLY_OWNER, START_SENTENCE, STOP_SENTENCE, addEngine, engineSheetLine, readEnginePlan, stopStartAct, stopStartLines, createdNoticeOver, answeredOrAccepted, sessionFleet } from "./runners-fleet.js";
import { retryWords } from "../_lib/api.js";
import { PLACE_ACTION, REMOVE_ACTION, placeState, readLaunch } from "./runners-fleet.js";

// D#587: the SSH keys module is loaded with import(), not a static import, so it is not one of the files every cold boot asks for (the boot budget counts them).
let keysModule = null;
const loadKeysModule = () => (keysModule = keysModule || import("./runners-sshkeys.js").catch((e) => { keysModule = null; throw e; }));

// D#845 ON-28a: the place, move-here and remove pieces are loaded with import() the first time one of those controls is used (a new file is a boot request only when it is imported at boot).
let placeModule = null;
const loadPlace = () => (placeModule = placeModule || import("./runners-place.js").catch((e) => { placeModule = null; throw e; }));

// D#6: the machines-only deployment's own questions and card lines, imported there only.
let workspacesModule = null;
const loadWorkspaces = () => (workspacesModule = workspacesModule || import("./runners-workspaces.js").catch((e) => { workspacesModule = null; throw e; }));

const UNAVAILABLE = "Runners aren't available right now.";
/** The sentence to show instead of anything that starts something new in the engine, or "" (shell/core/entitlements.js). */
const engineClosed = () => (typeof window !== "undefined" && window.FULCSurfaces?.engineClosed?.()) || "";
/**
 * A machines-only deployment: only the Servers tab, and on a card only the actions on the Hetzner server itself. Runner tabs, stop and start, sign-ins
 * on the server and placing projects all call routes that deployment refuses.
 */
const machinesOnly = () => typeof window !== "undefined" && window.FULCSurfaces?.machinesOnly === true;
const ADD_ID = "runners-add";
const copyText = async (value) => {
  try {
    await navigator.clipboard.writeText(value);
    return true;
  } catch {
    // fx-swallow-ok: no clipboard here (an insecure page or a refusal); the text stays selectable in the box beside the button
    return false;
  }
};

/** The window's contents. runners-entry.js, which is what a start loads, imports this file when the window is first opened. */
export function mountApp(contentEl, launchArg) {
  const ac = new AbortController();
  let returnTo = ADD_ID; // the id of the control that opened the dialog now open
  let dialog = null; // { dlg, close }
  let sheetEl = null;
  const solo = machinesOnly();
  let tab = solo ? "servers" : "machines";
  let repoChoices = { status: "idle", list: [] };
  const rowErrors = new Map();
  let serversWaiting = false; // the Servers tab opened before the fleet read said who the caller is
  const fleet = createFleet({ call: solo ? sessionFleet : undefined, signal: ac.signal, onChange: () => (paint(), serversWaiting && fleet.state.status !== "loading" && ((serversWaiting = false), loadServers())) });
  const machines = createMachines({ call: solo ? async () => ({ machines: [] }) : undefined, signal: ac.signal, onChange: () => paint() });
  const adder = createAdder({ signal: ac.signal, origin: window.location.origin, onChange: () => paintSheet() });
  const servers = createServers({ signal: ac.signal, onChange: () => (paint(), syncConnect && syncConnect(), licencesFollowServers()) });
  // D#6: the machines-only deployment's licences. They are read with the servers, and again when a server comes, goes or fails, since that takes or frees a place.
  let licences = null;
  let placesSeen = null;
  // Back from checkout: the address says so once and is cleared at once, so a reload doesn't say it again.
  const cameBack = solo ? window.location.search : "";
  if (/[?&]licence=/.test(cameBack)) window.history.replaceState(null, "", window.location.pathname + window.location.hash);
  const loadLicences = () => solo && loadWorkspaces().then((m) => ((licences = licences || m.createLicences({ signal: ac.signal, onChange: () => paint(), returned: m.readReturn(cameBack), origin: window.location.origin })), licences.load()), () => {});
  function licencesFollowServers() {
    if (servers.list.status !== "ready") return;
    const now = servers.list.items.map((x) => x.id + (x.state === "failed" ? "!" : "")).sort().join();
    if (placesSeen !== null && now !== placesSeen) loadLicences();
    placesSeen = now;
  }
  const creator = createCreator({ signal: ac.signal, onChange: () => paintCreate() });
  let W = null; // the Workspaces module, once loaded (machines-only)
  let wsForm = null; // the answers of the open create dialog
  const unreached = new Set(); // D#6: server ids a delete was just refused for because Hetzner could not be reached
  let removedNote = ""; // what was taken off the account while it may still run at Hetzner, until the next Refresh
  if (solo) loadWorkspaces().then((m) => { W = m; paint(); paintCreate(); }, () => {});
  // D#587: the SSH keys of the person's Hetzner project. A made key's private file is held inside this store only until the panel that offers it closes.
  // Until the module arrives `keys` is a stand-in that reads as loading (or as a failed read if the module could not be loaded); the pieces that need the module wait for K.
  let K = null;
  let keysFailed = false;
  const standIn = () => ({ list: { status: keysFailed ? "error" : "loading", items: [] }, made: null, wait: 0, load() {}, stop() {}, dropMade() {} });
  let keys = standIn();
  loadKeysModule().then((m) => {
    if (ac.signal.aborted) return;
    K = m;
    keys = K.createKeys({ signal: ac.signal, onChange: () => (paint(), paintCreate(), syncKeyDialog && syncKeyDialog()) });
    if (keysAsked || createEl) keys.load();
    paint();
    paintCreate();
  }, () => {
    if (ac.signal.aborted) return;
    keysFailed = true;
    keys = standIn();
    paint();
    paintCreate();
  });
  let keysAsked = false; // the keys are read once the credential says Hetzner is connected, and again on Refresh
  let syncKeyDialog = null; // brings the open add-key or generate dialog in line with the store
  let keyDraft = ""; // the name typed in the create dialog's inline Generate, kept across repaints
  let keyNote = ""; // what the last inline Generate said when it failed
  let keyMaking = false;
  let createEl = null; // the create dialog's container, repainted as the catalog and the quote arrive
  let syncConnect = null; // brings the open connect dialog in line with the rate-limit wait
  let placePicker = null; // the open place sheet's picker, destroyed with its dialog
  let returnSearch = ""; // the "?create=" query of a repo just made on GitHub, held until a place sheet takes it
  let returnNote = ""; // what a create that did not succeed said
  let pickNote = ""; // "Pick the machine for <repo>." while the person has to choose one of several machines
  let wantRepo = ""; // a repo another app asked this one to place ({ place })
  let wantRunner = ""; // a machine another app asked this one to show ({ runner_id })
  let pending = ""; // "return" or "place": what to open once the machines and the fleet are read
  let pendingRepo = ""; // the repo that waits for a machine, for the line that names it
  let created = false; // a create was accepted: the notice shows until the created server is in the list (or the next Refresh)
  let createdBase = null; // the ids the list held when that create was accepted: a server not among them is the one just made

  const root = h("div", { class: "runners-app", "data-testid": "runners-app" });
  contentEl.replaceChildren(root);

  const focusId = (id) => {
    const el = id && root.ownerDocument.getElementById(id);
    if (el) el.focus();
  };
  const button = (label, props, onClick) => h("button", { type: "button", class: "runners-btn", ...props, onClick }, label);

  // ── a dialog: a <dialog> opened modally; Escape and Cancel close it; focus returns to `from` ──
  function openDialog({ title, from, body, actions, labelId }) {
    closeDialog();
    returnTo = from;
    const dlg = h("dialog", { class: "runners-dialog", "aria-labelledby": labelId, onCancel: (e) => (e.preventDefault(), closeDialog()) }, h("div", { class: "runners-dialog-body" }, h("h2", { id: labelId, class: "runners-subtitle" }, title), body, h("div", { class: "runners-actions" }, actions)));
    root.ownerDocument.body.appendChild(dlg);
    dlg.showModal();
    dialog = { dlg };
    return dlg;
  }
  function closeDialog() {
    if (!dialog) return;
    const { dlg } = dialog;
    dialog = null;
    sheetEl = null;
    createEl = null;
    syncConnect = null;
    syncKeyDialog = null;
    keyNote = "";
    keyMaking = false;
    if (placePicker) { placePicker.destroy(); placePicker = null; } // a place sheet's wait for the machine stops with it
    keys.dropMade(); // a made key's private file goes with the panel that offered it
    creator.close();
    adder.close(); // the secret goes with the sheet
    dlg.close();
    dlg.remove();
    focusId(returnTo);
  }

  function rename(r) {
    const input = h("input", { type: "text", id: "runners-rename-input", class: "runners-input", maxLength: 64, autocomplete: "off", value: r.hasName ? r.name : "", "aria-describedby": "runners-rename-help" });
    const err = h("p", { class: "runners-error", role: "alert", tabindex: "-1" });
    const save = button("Save name", { "data-testid": "runners-rename-save" }, async () => {
      if (save.getAttribute("aria-disabled") === "true") return;
      save.setAttribute("aria-disabled", "true");
      const said = await fleet.act(r.id, "rename", { name: input.value });
      if (said === "") return closeDialog();
      save.setAttribute("aria-disabled", "false");
      err.textContent = said;
      err.focus();
    });
    // The way back to "Unnamed runner (...)": offered only on a runner that has a name.
    const clear = button("Remove the name", { "data-testid": "runners-rename-clear" }, async () => {
      if (clear.getAttribute("aria-disabled") === "true") return;
      clear.setAttribute("aria-disabled", "true");
      const said = await fleet.act(r.id, "rename", { name: null });
      if (said === "") return closeDialog();
      clear.setAttribute("aria-disabled", "false");
      err.textContent = said;
      err.focus();
    });
    openDialog({
      title: "Rename runner", from: "runners-" + r.id + "-rename", labelId: "runners-rename-h",
      body: h("div", null, h("label", { for: "runners-rename-input" }, "Name"), input, h("p", { id: "runners-rename-help", class: "runners-muted" }, "1 to 64 characters. People see this name in the fleet and when they pick a runner."), err),
      actions: [save, ...(r.hasName ? [clear] : []), button("Cancel", null, closeDialog)],
    });
    input.focus();
  }

  function remove(r) {
    const err = h("p", { class: "runners-error", role: "alert", tabindex: "-1" });
    const yes = button("Remove runner", { "data-testid": "runners-remove-confirm" }, async () => {
      if (yes.getAttribute("aria-disabled") === "true") return;
      yes.setAttribute("aria-disabled", "true");
      const said = await fleet.act(r.id, "remove");
      if (said === "") {
        returnTo = ADD_ID; // the row has no Remove button now
        return closeDialog();
      }
      yes.setAttribute("aria-disabled", "false");
      err.textContent = said;
      err.focus();
    });
    openDialog({
      title: "Remove " + r.name + "?", from: "runners-" + r.id + "-remove", labelId: "runners-remove-h",
      body: h("div", null, h("p", null, "It stops taking work at once and can't be undone. Work it is running is not killed from here; the cloud follows it up. To use the machine again, register it again."), err),
      actions: [yes, button("Cancel", null, closeDialog)],
    });
    focusId("runners-remove-confirm");
  }

  // ── sandboxes (D#587 B-7b-ii): each button enqueues a command; Delete and Reap ask in the page first, never with a browser dialog ──
  function confirmSandbox(r, body, from) {
    const words = sandboxConfirm(body.kind, body.name);
    const err = h("p", { class: "runners-error", role: "alert", tabindex: "-1" });
    const yes = button(words.button, { "data-testid": "runners-sandbox-confirm" }, async () => {
      if (yes.getAttribute("aria-disabled") === "true") return;
      yes.setAttribute("aria-disabled", "true");
      const said = await fleet.act(r.id, SANDBOX_ACTION, body);
      if (said === "") return closeDialog();
      yes.setAttribute("aria-disabled", "false");
      err.textContent = said;
      err.focus();
    });
    openDialog({ title: words.title, from, labelId: "runners-sandbox-h", body: h("div", null, h("p", null, words.body), err), actions: [yes, button("Cancel", { "data-testid": "runners-sandbox-cancel" }, closeDialog)] });
    focusId("runners-sandbox-cancel");
  }
  function sandboxButton(r, c, body, id, pending, label) {
    const off = !c.allowed || pending;
    return h("span", { class: "runners-control" },
      h("button", {
        type: "button", class: "runners-btn", id, "aria-disabled": off ? "true" : "false", "aria-describedby": !c.allowed && c.reason ? id + "-why" : null, "aria-label": label, "data-testid": "runners-sandbox-" + c.action,
        onClick: async () => {
          if (!c.allowed || fleet.isPending(r.id)) return;
          if (c.action !== "stop_sandbox") return confirmSandbox(r, body, id);
          rowErrors.delete(r.id);
          const said = await fleet.act(r.id, SANDBOX_ACTION, body);
          if (said) rowErrors.set(r.id, said);
          paint();
        },
      }, c.label),
      !c.allowed && c.reason ? h("span", { class: "runners-reason runners-muted", id: id + "-why", "data-testid": "runners-reason" }, c.reason) : null);
  }
  function sandboxSection(r, isAdmin, pending) {
    const s = r.sandboxes;
    const now = Date.now();
    const reap = sandboxControls(s, isAdmin);
    return h("section", { class: "runners-sandboxes", "data-testid": "runners-sandboxes", "data-status": s.status, "aria-label": "Sandboxes of " + r.name },
      h("h4", { class: "runners-subtitle" }, "Sandboxes"),
      h("p", { class: "runners-muted", "data-testid": "runners-sandbox-status" }, sandboxStatusText(s, now) || "Not reported yet"),
      s.status === "never" ? null : h("ul", { class: "runners-quota", "data-testid": "runners-sandbox-quota" }, sandboxQuotaLines(s).map((l) => h("li", null, l))),
      s.boxes.length === 0 ? null : h("ul", { class: "runners-boxes", "data-testid": "runners-sandbox-list" }, s.boxes.map((b) => {
        const line = sandboxLine(b, now);
        return h("li", { class: "runners-box", "data-testid": "runners-sandbox" },
          h("strong", null, h("bdi", null, line.name)), " · ", h("span", { "data-testid": "runners-sandbox-state" }, line.state),
          h("div", { class: "runners-muted" }, line.ages), h("div", { class: "runners-muted" }, line.disk),
          h("div", { class: "runners-controls" }, sandboxControls(s, isAdmin, b).map((c) => sandboxButton(r, c, { kind: c.action, name: b.name }, "runners-" + r.id + "-sb-" + b.name + "-" + c.action, pending, c.label + " " + b.name))));
      })),
      s.boxes.length === 0 && s.commands.length === 0 ? null : h("div", { class: "runners-controls" }, sandboxButton(r, reap, { kind: "reap_sandboxes" }, "runners-" + r.id + "-sb-reap", pending, reap.label)),
      s.commands.length === 0 ? null : h("ul", { class: "runners-commands", "data-testid": "runners-sandbox-commands" }, s.commands.map((c) => h("li", { "data-testid": "runners-sandbox-command", "data-state": c.state }, sandboxCommandText(c), " ", c.issued ? [timeNode(c.issued, true)] : ""))));
  }

  // ── the "Add a runner" sheet ──
  function openSheet(from, again) {
    adder.open(again);
    if (repoChoices.status === "idle") {
      repoChoices = { status: "loading", list: [] };
      loadRepoChoices(undefined, ac.signal).then(
        (list) => ((repoChoices = { status: "ready", list }), paintSheet()),
        (e) => e && e.name !== "AbortError" && ((repoChoices = { status: "error", list: [] }), paintSheet())
      );
    }
    sheetEl = h("div", { "data-testid": "runners-sheet" });
    openDialog({ title: "Add a runner", from, body: sheetEl, actions: [], labelId: "runners-sheet-h" });
    paintSheet();
    focusId("runners-sheet-path-code");
  }

  function paintSheet() {
    const s = adder.state;
    if (!sheetEl || !s) return;
    const held = sheetEl.contains(root.ownerDocument.activeElement) ? root.ownerDocument.activeElement.id : "";
    const fleetState = fleet.state.fleet;
    if (!fleetState || !fleetState.isAdmin) {
      sheetEl.replaceChildren(h("p", { class: "runners-muted" }, ONLY_ADMINS), button("Close", { id: "runners-sheet-close" }, closeDialog));
      return;
    }
    if (s.phase === "made") {
      const secretBox = h("input", { type: "text", readOnly: true, id: "runners-secret", class: "runners-input", value: s.made.secret, "aria-label": "Shown once", "data-testid": "runners-secret" });
      const copyBtn = (label, value, id) => button(label, { id }, () => copyText(value));
      sheetEl.replaceChildren(h("div", null,
        h("p", { role: "status" }, s.path === "code" ? "Your one-time code. It works once and expires in 10 minutes." : "Your provisioning token. It works once and is shown only now."),
        secretBox,
        copyBtn("Copy " + (s.path === "code" ? "code" : "token"), s.made.secret, "runners-copy-secret"),
        s.made.expires ? h("p", { class: "runners-muted" }, "Expires ", timeNode(s.made.expires, true)) : null,
        h("p", { class: "runners-muted" }, "On the machine, run this. The secret goes in on standard input, so it never shows in the process list. The leading space keeps most shells from saving the line."),
        h("pre", { class: "runners-code", tabindex: "0", "aria-label": "Register command", "data-testid": "runners-register-command" }, s.made.register),
        copyBtn("Copy command", s.made.register, "runners-copy-command"),
        s.path === "token" ? h("p", { class: "runners-muted" }, "To keep it running after you log out, then run: ") : null,
        s.path === "token" ? h("pre", { class: "runners-code", tabindex: "0", "aria-label": "Service command" }, s.made.service) : null,
        button("Done", { id: "runners-sheet-close", "data-testid": "runners-sheet-done" }, closeDialog)
      ));
      focusId(held || "runners-secret");
      return;
    }
    const sending = s.phase === "sending";
    const radio = (path, label, help) =>
      h("label", { class: "runners-choice", for: "runners-sheet-path-" + path },
        h("input", { type: "radio", name: "runners-path", id: "runners-sheet-path-" + path, value: path, checked: s.path === path, onChange: () => adder.edit({ path }) }),
        h("span", null, h("strong", null, label), " ", h("span", { class: "runners-muted" }, help)));
    const repos = repoChoices.status === "ready" && repoChoices.list.length > 0
      ? repoChoices.list.map((r) => h("label", { class: "runners-choice" }, h("input", { type: "checkbox", id: "runners-repo-" + r.id, checked: s.repoIds.includes(r.id), onChange: (e) => adder.edit({ repoIds: e.target.checked ? [...s.repoIds, r.id] : s.repoIds.filter((x) => x !== r.id) }) }), h("span", null, r.name)))
      : [h("p", { class: "runners-muted" }, repoChoices.status === "error" ? "Repos aren't available right now." : repoChoices.status === "ready" ? "No repos are installed yet. Install one first." : "Loading repos...")];
    const field = (id, label, props) => [h("label", { for: id }, label), h("input", { id, class: "runners-input", autocomplete: "off", ...props })];
    sheetEl.replaceChildren(h("div", null,
      h("fieldset", { class: "runners-fieldset" }, h("legend", null, "How will you register it?"),
        radio("code", "One-time code", "for a machine you are sitting at"), radio("token", "Provisioning token", "for a machine with no browser, such as a server")),
      h("label", { for: "runners-sheet-mode" }, "Credential mode"),
      h("select", { id: "runners-sheet-mode", class: "runners-input", onChange: (e) => adder.edit({ mode: e.target.value }) }, Object.keys(MODE_WORDS).map((m) => h("option", { value: m, selected: s.mode === m }, MODE_WORDS[m]))),
      ...(s.path === "token" ? [
        ...field("runners-sheet-name", "Name (optional)", { type: "text", maxLength: 64, value: s.name, onInput: (e) => adder.edit({ name: e.target.value }, true) }),
        ...field("runners-sheet-labels", "Labels (optional, separated by commas)", { type: "text", value: s.labels, onInput: (e) => adder.edit({ labels: e.target.value }, true) }),
        h("label", { for: "runners-sheet-ttl" }, "Valid for"),
        h("select", { id: "runners-sheet-ttl", class: "runners-input", onChange: (e) => adder.edit({ ttl: Number(e.target.value) }) }, TTL_CHOICES.map((c) => h("option", { value: String(c.seconds), selected: s.ttl === c.seconds }, c.words))),
      ] : []),
      h("fieldset", { class: "runners-fieldset" }, h("legend", null, "Repos it may work on"), ...repos),
      s.error ? h("p", { class: "runners-error", role: "alert", id: "runners-sheet-error", tabindex: "-1" }, s.error) : null,
      h("div", { class: "runners-actions" }, button(sending ? "Making..." : s.path === "code" ? "Make a code" : "Make a token", { id: "runners-sheet-make", "aria-disabled": sending ? "true" : "false", "data-testid": "runners-sheet-make" }, () => adder.submit()), button("Cancel", { id: "runners-sheet-close" }, closeDialog)),
      h("h3", { class: "runners-subtitle" }, "Unused tokens (", String(adder.tokens.list.length), " of ", String(adder.tokens.limit), ")"),
      adder.tokens.status === "error" || adder.tokens.error ? h("p", { class: "runners-error", role: "alert", "data-testid": "runners-tokens-error" }, adder.tokens.error || "Tokens aren't available right now.") : null,
      h("ul", { class: "runners-tokens", "data-testid": "runners-tokens" }, adder.tokens.list.map((t) =>
        h("li", null, h("span", null, t.name, " · ", MODE_WORDS[t.mode] || "", " · by ", t.by, " · expires "), t.expires ? timeNode(t.expires, true) : "", " ",
          button("Revoke", { id: "runners-revoke-" + t.id, "aria-label": "Revoke " + t.name }, async () => {
            await adder.revoke(t.id);
            focusId("runners-sheet-make"); // the revoked token's button is gone
          }))))
    ));
    if (s.error && !held) focusId("runners-sheet-error");
    else if (held) focusId(held);
  }

  // ── the "Add a machine" sheet: two choices (D#845 MC-10a) ──
  function openAddMachine(from) {
    const origin = window.location.origin;
    const steps = addSteps(origin).map((x) => h("li", null, x.text, x.command === null ? null : [h("pre", { class: "runners-code", tabindex: "0", "aria-label": "Command" }, x.command), button("Copy command", null,() => copyText(x.command))]));
    openDialog({
      title: "Add a machine", from, labelId: "runners-addm-h",
      body: h("div", { "data-testid": "runners-addm" },
        h("section", { "aria-labelledby": "runners-addm-own" }, h("h3", { id: "runners-addm-own", class: "runners-subtitle" }, "A computer or server I have"), h("ol", null, steps), h("p", { class: "runners-muted", "data-testid": "runners-addm-kvm" }, KVM_NOTE)),
        h("section", { "aria-labelledby": "runners-addm-hz" }, h("h3", { id: "runners-addm-hz", class: "runners-subtitle" }, "A new Hetzner Cloud server"), h("p", { class: "runners-muted" }, "Hetzner makes the server and bills you directly."),
          button("Open Servers", { id: "runners-addm-servers", "data-testid": "runners-addm-servers" }, () => (closeDialog(), selectTab("servers"), focusId("runners-tab-servers"))))),
      actions: [button("Close", { id: "runners-addm-close" }, closeDialog)],
    });
    focusId("runners-addm-close");
  }

  // ── the tabs ──
  // The Servers reads are made while that tab is showing, so a member (who cannot read the credential) and a page that never opens it ask for nothing.
  function loadServers() {
    const f = fleet.state.fleet;
    if (fleet.state.status === "loading") return void (serversWaiting = true);
    // The credential and the list are owner and admin reads. Only a fleet answer that names an owner or admin asks for them: a member asks for neither, and
    // neither does a page whose fleet read failed (the role is not known), which shows that failure instead.
    if (!f || !f.isAdmin) return;
    servers.loadCredential();
    loadLicences();
    // A server that waits for a Claude sign-in has its request read once, so a page opened mid-sign-in shows where it is; a live one is then followed by the panel itself.
    servers.loadList().then(() => !solo && servers.list.items.filter((s) => s.runnerId).forEach((s) => ((needsSignIn(s) || s.engineToken) && signin.load(s.runnerId, s.statusAt), s.ghLogin && gh.load(s.runnerId, s.statusAt))));
  }
  // D#893 PR-8b: the Fleet tab serves hosted pipeline runs, so it is there only for an account that has the pipeline. The Machines and Servers tabs always are.
  const visibleTabs = () => TABS.filter(([id]) => (solo ? id === "servers" : id !== "fleet" || surfaceOn("pipeline")));
  function selectTab(id) {
    if (!visibleTabs().some(([t]) => t === id)) id = solo ? "servers" : "machines";
    tab = id;
    created = false;
    paint();
    if (id === "servers") loadServers();
  }
  const tabBar = () =>
    h("div", { class: "runners-tabs", role: "tablist", "aria-label": "Machines sections" }, visibleTabs().map(([id, label], i, tabs) =>
      h("button", {
        type: "button", role: "tab", id: "runners-tab-" + id, class: "runners-btn", "aria-selected": tab === id ? "true" : "false", "aria-controls": "runners-panel", "data-testid": "runners-tab-" + id,
        onClick: () => selectTab(id),
        onKeydown: (e) => {
          const to = e.key === "ArrowRight" ? 1 : e.key === "ArrowLeft" ? -1 : 0;
          if (to === 0) return;
          e.preventDefault();
          selectTab(tabs[(i + to + tabs.length) % tabs.length][0]);
          focusId("runners-tab-" + tab);
        },
      }, label)));
  const panel = (...kids) => h("div", { id: "runners-panel", role: "tabpanel", "aria-labelledby": "runners-tab-" + tab }, ...kids);

  // ── D#845 ON-28a: Place a project, Move here, Remove project ──
  const gate = (name, live) => { const f = fleet.state.fleet; return placeState({ name, live, admin: !!(f && f.isAdmin), adminKnown: !!f }); };
  /** A button with its reason beside it when it is off; `testid` names the control, `idp` its id (the dialog gives focus back to it). */
  const guarded = (label, idp, testid, st, go) => h("span", { class: "runners-control" }, button(label, { id: idp, "aria-disabled": st.allowed ? "false" : "true", "aria-describedby": st.reason ? idp + "-why" : null, "data-testid": testid }, () => st.allowed && go()),
    st.reason ? h("span", { id: idp + "-why", class: "runners-reason runners-muted", "data-testid": "runners-reason" }, st.reason) : null);
  const reread = () => { fleet.load(); machines.load(); if (tab === "servers") loadServers(); };
  /** The place, switch and remove controls of a machine row: Place on a free machine; the switch and Remove on one that runs a project (an owner or admin; a member sees them off, with the reason). */
  function machineControls(m) {
    if (m.running === null) return h("div", { class: "runners-controls" }, guarded(PLACE_ACTION, "runners-place-" + m.id, "runners-machine-place", gate(m.name, m.live), () => placeSheet({ id: m.id, name: m.name }, "runners-place-" + m.id)));
    if (m.runningId === null) return null;
    const st = gate(m.name, true);
    return h("div", { class: "runners-controls" },
      guarded(SWITCH_ACTION, "runners-switch-" + m.id, "runners-machine-switch", st, () => switchSheet(m, "runners-switch-" + m.id)),
      guarded(REMOVE_ACTION, "runners-remove-project-" + m.id, "runners-machine-remove", st, () => removeSheet({ id: m.runningId, name: m.running }, "runners-remove-project-" + m.id, m.id)));
  }
  /** The place sheet of one machine: the Onboarding picker with the machine fixed, so the person picks (or makes) a repo and confirms; a repo that runs elsewhere is moved here. */
  async function placeSheet(m, from) {
    pickNote = ""; // the sheet is the choice
    const nid = m.noteId || m.id; // the card the notes show on: a server's own id on the Servers tab
    let P, eng;
    try { P = await loadPlace(); eng = await P.loadEngine(); } catch { return note({ id: nid }, "The place sheet could not be loaded. Reload the page to see it.", true); }
    if (ac.signal.aborted) return;
    const host = h("div", { class: "runners-place", "data-testid": "runners-place-sheet" });
    const live = h("p", { class: "runners-sr", role: "status", "aria-live": "polite", "data-testid": "runners-place-live" });
    openDialog({ title: PLACE_ACTION + " on " + m.name, from, labelId: "runners-place-h", body: h("div", null, host, live), actions: [button("Close", { id: "runners-place-close", "data-testid": "runners-place-close" }, closeDialog)] });
    const open = (id, arg) => window.FULCWM && (arg === undefined ? window.FULCWM.open(id) : window.FULCWM.open(id, arg));
    placePicker = eng.mountProjectPicker(host, {
      machine: m, signal: ac.signal, announce: (t) => (live.textContent = t), canOpen: () => true, openApp: open,
      search: returnSearch, clearReturn: () => { returnSearch = ""; }, wanted: () => wantRepo, wantedDone: () => { wantRepo = ""; },
      onPlaced: reread, moveHere: (repoId, carry) => P.moveHere(repoId, m.id, carry, { signal: ac.signal }),
      openTeam: (repoId) => (closeDialog(), open("team", { repo_id: repoId })), openSetup: (_setup, repoId) => (closeDialog(), open("team", repoId ? { repo_id: repoId } : undefined)),
      machineRefused: (text) => (closeDialog(), note({ id: nid }, text, true), reread()),
      runAction: async (id) => {
        if (id === "renew") return (closeDialog(), open("budget-billing"));
        if (id === "add_engine") return addOneEngine({ id: nid }, from, () => note({ id: nid }, P.ENGINE_ADDED));
        const r = await P.startCheckout({ signal: ac.signal, origin: window.location.origin });
        if (r.url) return window.location.assign(r.url);
        closeDialog();
        note({ id: nid }, r.said || r.note, !!r.said);
        reread();
      },
    });
  }
  /** Remove project: the Repos app's removal words and route. The machine is Free afterwards; Onboarding's project step and Team's next step follow the placements, so they step back too. */
  async function removeSheet(p, from, machineId) {
    let P;
    try { P = await loadPlace(); } catch { return note({ id: machineId }, "The remove sheet could not be loaded. Reload the page to see it.", true); }
    const ticks = { ...P.DEFAULT_TICKS };
    const box = (id, label, key) => h("label", { class: "runners-choice", for: id }, h("input", { type: "checkbox", id, checked: ticks[key], "data-testid": id, onChange: (e) => { ticks[key] = e.target.checked; } }), h("span", null, label));
    confirmSheet({
      from, title: P.REMOVE_TITLE, label: P.REMOVE_TITLE,
      body: h("div", null, h("p", null, h("bdi", { "data-testid": "runners-remove-name" }, p.name), P.REMOVE_BODY), h("p", null, P.REMOVE_STOP), box("runners-remove-sandbox", P.DELETE_LABEL, "deleteSandbox"), box("runners-remove-pr", P.PR_LABEL, "removalPr")),
      run: () => P.removeProject(p.id, ticks, { signal: ac.signal }),
      done: () => (note({ id: machineId }, P.REMOVED), reread()),
    });
  }
  function machineRow(m) {
    const n = notes.get(m.id);
    return h("li", { class: "runners-row", "data-testid": "runners-machine", "data-state": m.live ? "live" : "offline", "data-runner-id": m.id },
      h("h3", { class: "runners-name", "data-testid": "runners-machine-name" }, h("bdi", null, m.name)),
      h("p", { class: "runners-state" }, h("span", { "data-testid": "runners-machine-tier" }, tierText(m.tier, m.kvm)), " · ", h("span", { "data-testid": "runners-machine-live" }, m.live ? "Online" : "Offline")),
      h("dl", { class: "runners-facts" }, ...line("Kind", m.kind), ...line(m.tier === "microvm" ? "Claude token" : "Claude", m.claude ? "yes" : "no"), ...line("Capacity", h("span", { "data-testid": "runners-machine-capacity" }, m.running === null ? "Free" : ["Used by ", h("bdi", null, m.running)]))),
      machineControls(m),
      n ? h("p", { class: n.bad ? "runners-error" : "runners-muted", role: n.bad ? "alert" : "status", "data-testid": "runners-machine-note" }, n.text) : null,
      needsVmInstall(m.tier, m.kvm) ? h("div", { class: "runners-vminstall", "data-testid": "runners-machine-vminstall" }, h("p", null, ...vmInstallNodes(h, m.name)),
        h("pre", { class: "runners-code", tabindex: "0", "aria-label": "Command" }, VM_INSTALL_COMMAND), button("Copy command", { "data-testid": "runners-machine-vminstall-copy" }, () => copyText(VM_INSTALL_COMMAND))) : null,
      needsVmToken(m.tier, m.claude) ? h("div", { class: "runners-vmtoken", "data-testid": "runners-machine-vmtoken" }, h("p", null, VM_TOKEN_LINE), h("p", { class: "runners-muted" }, VM_TOKEN_STAYS),
        h("pre", { class: "runners-code", tabindex: "0", "aria-label": "Command" }, VM_TOKEN_COMMAND), button("Copy command", { "data-testid": "runners-machine-vmtoken-copy" }, () => copyText(VM_TOKEN_COMMAND))) : null);
  }
  function paintMachines() {
    const f = fleet.state.fleet;
    const s = machines.state;
    const body =
      s.status === "loading" ? h("p", { class: "runners-muted", "data-testid": "runners-machines-loading" }, "Loading machines...")
      : s.status === "error" ? h("div", null, h("p", { class: "runners-error", role: "alert", "data-testid": "runners-machines-error" }, MACHINES_UNAVAILABLE), button("Retry", { id: "runners-machines-retry", "data-testid": "runners-machines-retry" }, () => machines.load()))
      : s.list.length === 0 ? h("p", { class: "runners-muted", "data-testid": "runners-machines-empty" }, NO_MACHINES)
      : h("ul", { class: "runners-rows", "data-testid": "runners-machines" }, s.list.map(machineRow));
    const off = !f || !f.isAdmin; // also off while the fleet is still loading: the role is not known yet
    return panel(h("div", { class: "runners-head" }, h("h2", { class: "runners-title" }, "Machines"),
      h("span", { class: "runners-actions" }, button("Refresh", { id: "runners-machines-refresh" }, () => (machines.load(), fleet.load())),
        button("Add a machine", { id: "runners-addm", "aria-disabled": off ? "true" : "false", "aria-describedby": f && off ? "runners-addm-why" : null, "data-testid": "runners-addm-open" }, () => f && f.isAdmin && openAddMachine("runners-addm"))),
      f && off ? h("span", { id: "runners-addm-why", class: "runners-reason runners-muted", "data-testid": "runners-reason" }, ONLY_ADMINS_ADD) : null),
      returnNote ? h("p", { class: "runners-error", role: "alert", "data-testid": "runners-create-note" }, returnNote) : null,
      pickNote ? h("p", { class: "runners-note", role: "status", "data-testid": "runners-pick-note" }, pickNote) : null, body);
  }

  // ── the Servers tab: the Hetzner credential, the create dialog and the list (D#845 MC-10b1) ──
  function connectHetzner(from) {
    const input = h("input", { type: "password", id: "runners-hz-token", class: "runners-input", autocomplete: "off", "aria-describedby": "runners-hz-msg", "data-testid": "runners-hz-token" });
    const msg = h("p", { id: "runners-hz-msg", class: "runners-error", role: "alert", tabindex: "-1", "data-testid": "runners-hz-error" });
    const status = h("p", { class: "runners-muted", role: "status", "data-testid": "runners-hz-status" });
    let sending = false;
    function sync() {
      const w = servers.wait;
      save.setAttribute("aria-disabled", sending || w > 0 ? "true" : "false");
      status.textContent = sending ? "Checking…" : w > 0 ? retryWords(w) : "";
    }
    const save = button("Check and save", { id: "runners-hz-save", "data-testid": "runners-hz-save" }, async () => {
      if (save.getAttribute("aria-disabled") === "true") return;
      const token = input.value.trim();
      input.value = ""; // the box holds the token only until it is sent
      if (token === "") return (msg.textContent = "Paste your Hetzner token first."), msg.focus();
      sending = true;
      msg.textContent = "";
      sync();
      const said = await servers.connect(token);
      sending = false;
      if (said === "") return (returnTo = "runners-srv-create"), closeDialog();
      msg.textContent = said;
      sync();
      msg.focus();
    });
    syncConnect = sync;
    input.addEventListener("keydown", (e) => e.key === "Enter" && save.click());
    openDialog({
      title: "Connect Hetzner", from, labelId: "runners-hz-h",
      body: h("div", { "data-testid": "runners-hz-sheet" }, h("ol", { class: "runners-steps" }, HETZNER_STEPS.map((x) => h("li", null, x))), h("label", { for: "runners-hz-token" }, "Hetzner API token"), input, status, msg),
      actions: [save, button("Cancel", { id: "runners-hz-cancel", "data-testid": "runners-hz-cancel" }, closeDialog)],
    });
    focusId("runners-hz-token");
  }

  function removeHetzner(from) {
    const err = h("p", { class: "runners-error", role: "alert", tabindex: "-1", "data-testid": "runners-hz-remove-error" });
    const yes = button("Remove token", { id: "runners-hz-remove-confirm", "data-testid": "runners-hz-remove-confirm" }, async () => {
      if (yes.getAttribute("aria-disabled") === "true") return;
      yes.setAttribute("aria-disabled", "true");
      const said = await servers.remove();
      if (said === "") return (returnTo = "runners-hz-connect"), closeDialog();
      yes.setAttribute("aria-disabled", "false");
      err.textContent = said;
      err.focus();
    });
    openDialog({
      title: "Remove the Hetzner token?", from, labelId: "runners-hz-remove-h",
      body: h("div", null, h("p", null, "This deletes our copy of the token. Servers already made stay at Hetzner. You can connect a token again at any time."), err),
      actions: [yes, button("Cancel", { id: "runners-hz-remove-cancel" }, closeDialog)],
    });
    focusId("runners-hz-remove-cancel");
  }

  // ── D#587: add a pasted public key, make a key here, delete a key ──
  function addKeyDialog(from) {
    const name = h("input", { type: "text", id: "runners-key-name", class: "runners-input", maxLength: K.KEY_NAME_MAX, autocomplete: "off", "aria-describedby": "runners-key-name-help", "data-testid": "runners-key-name" });
    const pub = h("textarea", { id: "runners-key-pub", class: "runners-input", rows: 4, spellcheck: "false", autocomplete: "off", "aria-describedby": "runners-key-pub-help", "data-testid": "runners-key-pub" });
    const msg = h("p", { class: "runners-error", role: "alert", tabindex: "-1", "data-testid": "runners-key-error" });
    const status = h("p", { class: "runners-muted", role: "status", "data-testid": "runners-key-status" });
    let sending = false;
    const sync = () => (save.setAttribute("aria-disabled", sending || keys.wait > 0 ? "true" : "false"), (status.textContent = sending ? "Adding…" : keys.wait > 0 ? retryWords(keys.wait) : ""));
    const save = button("Add key", { id: "runners-key-save", "data-testid": "runners-key-save" }, async () => {
      if (save.getAttribute("aria-disabled") === "true") return;
      sending = true;
      msg.textContent = "";
      sync();
      const r = await keys.add(name.value, pub.value);
      sending = false;
      if (r.ok) return (returnTo = from), closeDialog();
      msg.textContent = r.said;
      sync();
      if (r.said) msg.focus();
    });
    syncKeyDialog = sync;
    openDialog({
      title: "Add an SSH key", from, labelId: "runners-key-h",
      body: h("div", { "data-testid": "runners-key-sheet" },
        h("label", { for: "runners-key-name" }, "Name"), name, h("p", { id: "runners-key-name-help", class: "runners-muted" }, K.KEY_NAME_HELP),
        h("label", { for: "runners-key-pub" }, "Public key"), pub, h("p", { id: "runners-key-pub-help", class: "runners-muted" }, "One line that starts with ssh-ed25519 (or ssh-rsa, at least 3072 bits). It is the .pub file, never the private one."), status, msg),
      actions: [save, button("Cancel", { id: "runners-key-cancel", "data-testid": "runners-key-cancel" }, closeDialog)],
    });
    focusId("runners-key-name");
  }
  function generateKeyDialog(from) {
    const name = h("input", { type: "text", id: "runners-key-gen-name", class: "runners-input", maxLength: K.KEY_NAME_MAX, autocomplete: "off", "aria-describedby": "runners-key-gen-help", "data-testid": "runners-key-gen-name" });
    const msg = h("p", { class: "runners-error", role: "alert", tabindex: "-1", "data-testid": "runners-key-error" });
    const holder = h("div", null);
    let sending = false;
    const make = button("Generate key", { id: "runners-key-gen-go", "data-testid": "runners-key-gen-go" }, async () => {
      if (make.getAttribute("aria-disabled") === "true") return;
      sending = true;
      msg.textContent = "";
      sync();
      const r = await keys.makeAndAdd(name.value);
      sending = false;
      if (!r.ok) return sync(), (msg.textContent = r.said), r.said && msg.focus();
      sync();
      focusId("runners-keygen-download");
    });
    // After the key is made the dialog shows the one-time download; Done (or Escape or Cancel) closes it and the private key with it.
    function sync() {
      const m = keys.made;
      make.setAttribute("aria-disabled", sending || keys.wait > 0 || m ? "true" : "false");
      const shown = m ? K.madePanelNodes(h, m, { idp: "runners-keygen", onDownload: () => K.saveTextFile(K.PRIVATE_KEY_FILE, m.file), onDone: () => ((returnTo = from), closeDialog()) }) : h("p", { class: "runners-muted", role: "status" }, sending ? "Making the key…" : keys.wait > 0 ? retryWords(keys.wait) : "");
      holder.replaceChildren(h("div", null, shown));
      name.disabled = !!m || sending;
    }
    syncKeyDialog = sync;
    openDialog({
      title: "Generate an SSH key", from, labelId: "runners-key-gen-h",
      body: h("div", { "data-testid": "runners-keygen-sheet" },
        h("p", null, "The key is made in your browser. Only its public half is sent to us and added to your Hetzner project. You get the private half once, as a file."),
        h("label", { for: "runners-key-gen-name" }, "Name"), name, h("p", { id: "runners-key-gen-help", class: "runners-muted" }, K.KEY_NAME_HELP), holder, msg),
      actions: [make, button("Close", { id: "runners-key-gen-cancel", "data-testid": "runners-key-gen-cancel" }, closeDialog)],
    });
    sync();
    focusId("runners-key-gen-name");
  }
  function deleteKeyDialog(k) {
    confirmSheet({
      from: "runners-key-del-" + k.id, back: "runners-key-add", title: "Delete the key " + k.name + "?", label: "Delete key",
      body: h("p", null, "This deletes the key from your Hetzner project. A server already made with it is not changed, but you will not be able to log in with this key to a new one."),
      run: async () => (await keys.remove(k.id)).said, done: () => undefined,
    });
  }

  function openCreate(from) {
    created = false;
    keyDraft = "";
    keyNote = "";
    keys.load();
    createEl = h("div", { class: "runners-create", "data-testid": "runners-create" });
    guardPresses(createEl);
    openDialog({ title: "Create a server", from, body: createEl, actions: [], labelId: "runners-create-h" });
    creator.open();
    wsForm = null;
    paintCreate();
    focusId("runners-create-loc");
  }

  function paintCreate() {
    const c = creator.state;
    if (!createEl || !c) return;
    const held = createEl.contains(root.ownerDocument.activeElement) ? root.ownerDocument.activeElement.id : "";
    const cat = c.catalog;
    const q = c.quote;
    const where = (cat.locations.find((l) => l.name === c.location) || { label: c.location }).label;
    const radio = (t, words, off) =>
      h("label", { class: "runners-choice", for: "runners-size-" + t.name },
        h("input", { type: "radio", name: "runners-size", id: "runners-size-" + t.name, value: t.name, checked: c.type === t.name, disabled: off || c.locked, onChange: () => creator.choose(t.name) }),
        h("span", null, words, off ? " · Not available in " + where : ""));
    const preset = (word, name) => {
      const t = name && cat.types.find((x) => x.name === name);
      return t ? radio(t, word + " · " + t.label + " · " + specsText(t), !availableIn(t, c.location)) : h("p", { class: "runners-muted", "data-testid": "runners-size-none" }, word + ": not available in " + where);
    };
    const rest = cat.types.filter((t) => offeredIn(t, c.location) && t.name !== cat.presets.small && t.name !== cat.presets.medium);
    const loading = cat.status === "loading" || q.status === "loading" || (c.type !== "" && q.status === "idle");
    // D#587: the key the server will accept. The newest key is the default; a key that is gone from the list is replaced by one that is there.
    const items = keys.list.items;
    const wantKey = items.some((x) => x.id === c.keyId) ? c.keyId : items.length > 0 ? items[0].id : 0;
    if (!c.locked && keys.list.status === "ready" && c.keyId !== wantKey) return void creator.chooseKey(wantKey);
    const ready = !loading && q.status === "ready" && q.available && c.type !== "" && c.keyId > 0;
    const price =
      loading ? "Loading price…"
      : q.status === "error" ? [PRICES_FAILED, " ", button("Retry", { id: "runners-create-requote", "data-testid": "runners-create-requote" }, () => creator.requote())]
      : c.type === "" ? "Choose a size."
      : !q.available ? createSentence({ status: 409, code: "hetzner_resource_unavailable" }, where)
      : priceLine(q.price) + ". " + BILLED_BY;
    const said = c.wait > 0 ? SLOW_DOWN + " " + retryWords(c.wait) : c.error;
    const publicOffered = window.FULCSurfaces?._serversPublic === true;
    if (solo && W && !wsForm) wsForm = W.createForm({ publicOffered });
    const off = !ready || c.sending || c.wait > 0 || c.reused || (solo && !wsForm);
    const keyBox = !K
      ? h("p", keysFailed ? { class: "runners-error", role: "alert", "data-testid": "runners-create-keys-error" } : { class: "runners-muted", role: "status", "data-testid": "runners-create-keys-loading" }, keysFailed ? "SSH keys couldn't be loaded" : "Loading keys…")
      : keys.made
      ? K.madePanelNodes(h, keys.made, { idp: "runners-create-key", onDownload: () => K.saveTextFile(K.PRIVATE_KEY_FILE, keys.made.file), onDone: () => keys.dropMade() })
      : K.keyPickerNodes(h, keys, c.keyId, {
        locked: c.locked, draft: keyDraft, busy: keyMaking, said: keyNote, onChoose: (id) => creator.chooseKey(id), onName: (v) => (keyDraft = v),
        onGenerate: async () => {
          keyMaking = true;
          keyNote = "";
          paintCreate();
          const r = await keys.makeAndAdd(keyDraft);
          keyMaking = false;
          keyNote = r.said;
          if (r.ok) {
            keyDraft = "";
            creator.chooseKey(r.key.id);
          }
          paintCreate();
        },
      });
    createEl.replaceChildren(h("div", null,
      h("p", { "data-testid": "runners-create-tier" }, solo ? (W ? W.WS_NOTICE : "Loading…") : TIER_NOTICE),
      cat.status === "error"
        ? h("div", null, h("p", { class: "runners-error", role: "alert", "data-testid": "runners-create-error" }, "Locations couldn't be loaded"), button("Retry", { id: "runners-create-retry", "data-testid": "runners-create-retry" }, () => creator.retry()))
        : h("div", null,
          keyBox,
          h("label", { for: "runners-create-loc" }, "Location"),
          h("select", { id: "runners-create-loc", class: "runners-input", "data-testid": "runners-create-loc", disabled: c.locked, onChange: (e) => creator.pick(e.target.value) }, cat.locations.map((l) => h("option", { value: l.name, selected: l.name === c.location }, l.label))),
          h("fieldset", { class: "runners-fieldset" }, h("legend", null, "Size"), preset("Small", cat.presets.small), preset("Medium", cat.presets.medium),
            button(c.all ? "Show fewer types" : "Show all types", { id: "runners-create-all", "aria-expanded": c.all ? "true" : "false", "data-testid": "runners-create-all" }, () => creator.toggleAll()),
            c.all ? h("div", { "data-testid": "runners-create-types" }, rest.map((t) => radio(t, t.label + " · " + specsText(t), !availableIn(t, c.location)))) : null),
          h("p", { class: "runners-price", role: "status", id: "runners-create-price", tabindex: "-1", "data-testid": "runners-create-price" }, c.unseen && ready ? ["New price: " + totalText(q.price) + ". ", price] : price)),
      wsForm ? W.formNodes(h, wsForm, { locked: c.locked, publicOffered, onNetwork: paintCreate, keyInput:h("input", { id: "runners-ws-key", class: "runners-input", type: "password", autocomplete: "off", spellcheck: "false", value: wsForm.key, disabled: c.locked, "data-testid": "runners-ws-key", onInput: (e) => (wsForm.key = e.target.value) }), onPeople: () => {
        const want = W.suggestedType(cat.types, c.location, wsForm.people, availableIn);
        if (want && want !== c.type) creator.choose(want);
        else paintCreate();
      } }) : null,
      said ? h("p", { class: "runners-error", role: "alert", "data-testid": "runners-create-error" }, said) : null,
      h("div", { class: "runners-actions" },
        c.unseen ? button("Review new price", { id: "runners-create-review", "aria-disabled": ready && !c.wait ? "false" : "true", "data-testid": "runners-create-review" }, () => ready && !c.wait && creator.review()) :
        button(c.sending ? "Creating…" : ready ? "Create server, " + totalText(q.price) : loading ? "Loading price…" : "Create server", { id: "runners-create-go", "aria-disabled": off ? "true" : "false", "data-testid": "runners-create-go" }, async () => {
          if (off) return;
          const more = solo ? await wsForm.body() : {};
          if (!more) return paintCreate();
          const r = await creator.submit(more);
          // The dialog that sent this may be gone, and another open now: a late answer only reads the list again and never touches the dialog on screen.
          // Made, even when the dialog that sent it was cancelled: the notice shows, and a reopened create dialog (locked to this attempt) closes. Another dialog is left alone.
          if (r.ok) return (created = true), (createdBase = new Set(servers.list.items.map((x) => x.id))), createEl ? ((returnTo = "runners-srv-create"), closeDialog(), servers.loadList()) : (paint(), servers.loadList());
          if (r.stale || r.unknown) return servers.loadList();
          if (["hetzner_unauthorized", "credential_invalid", "not_connected"].includes(r.code)) servers.loadCredential();
        }),
        c.reused ? button("Create a new one", { id: "runners-create-new", "data-testid": "runners-create-new" }, () => creator.startOver()) : null,
        button("Cancel", { id: "runners-create-cancel", "data-testid": "runners-create-cancel" }, closeDialog))));
    if (held) focusId(held);
    // The control that had focus is gone: the price, which is not a control, never whatever took its place.
    if (held && !createEl.contains(root.ownerDocument.activeElement)) focusId("runners-create-price");
  }

  // ── D#845 MC-10b2: what each server card adds: its elapsed-time lines, projects, Claude sign-in panel and buttons ──
  const isAdmin = () => !!(fleet.state.fleet && fleet.state.fleet.isAdmin);
  const machineOf = (s) => (s.runnerId ? machines.state.list.find((m) => m.id === s.runnerId) : undefined);
  const offlineOf = (s) => s.state === "ready" && !!machineOf(s) && !machineOf(s).live;
  // A Claude sign-in is for running projects on the server, which a machines-only deployment does not do: such a server reads as ready.
  const rowStatus = (s) => (offlineOf(s) ? SERVER_WORDS.offline : solo && needsSignIn(s) ? SERVER_WORDS.ready : solo && s.state === "registering" ? "Setting up" : s.status);
  const needsSignIn = (s) => s.state === "needs_claude_login" || (s.state === "ready" && s.claudeIn === "no");
  const notes = new Map(); // a server id: what its last action said, until the next Refresh
  const drafts = new Map(); // a runner id: the code typed so far, kept across repaints
  const signin = createSignIn({ signal: ac.signal, onChange: () => paint() });
  const gh = createGhSignIn({ signal: ac.signal, onChange: () => paint() });
  const sid = (s, part) => "runners-srv-" + s.id + "-" + part;
  const note = (s, text, bad) => (notes.set(s.id, { text, bad: !!bad }), paint());

  /** A sheet that says in a plain sentence what pressing the button does and costs. `run` resolves to "" when done, else the sentence to show. */
  function confirmSheet({ from, back, title, body, label, run, done, off, accept, late }) {
    const err = h("p", { class: "runners-error", role: "alert", tabindex: "-1", "data-testid": "runners-confirm-error" });
    const yes = button(label, { id: "runners-confirm-yes", "aria-disabled": off ? "true" : "false", "data-testid": "runners-confirm-yes" }, async () => {
      if (yes.getAttribute("aria-disabled") === "true") return;
      yes.setAttribute("aria-disabled", "true");
      // `accept`: a call that outlasts its grace is taken as accepted (a refusal comes back at once), so the sheet closes now and a late refusal is shown on the card by `late`.
      const got = accept ? await answeredOrAccepted(run) : { said: await run() };
      const said = got.said;
      if (said === "") {
        if (got.late) void got.late.then((later) => later !== "" && late && late(later), () => undefined); // fx-swallow-ok: run() never rejects; its failure is its sentence
        return (returnTo = back || from), closeDialog(), done();
      }
      yes.setAttribute("aria-disabled", "false");
      err.textContent = said;
      err.focus();
    });
    openDialog({ title, from, labelId: "runners-confirm-h", body: h("div", null, body, err), actions: [yes, button("Cancel", { id: "runners-confirm-cancel", "data-testid": "runners-confirm-cancel" }, closeDialog)] });
    focusId("runners-confirm-cancel");
    return yes;
  }
  const afterAction = (s, text) => () => (note(s, text), servers.loadList());
  /** Keep it changes nothing at Hetzner, so it needs no sheet. The card then says so from `kept`, and the focus moves to the button that is left. */
  async function keepIt(s) {
    const said = await serverAct("keep", s.id, { signal: ac.signal });
    if (said) return note(s, said, true);
    notes.delete(s.id);
    await servers.loadList();
    focusId(sid(s, "delete-orphan"));
  }
  /** A server waiting for its certificate asks for a new one. Nothing is deleted or made at Hetzner, so there is no sheet. */
  async function askAgain(s) {
    let answer = null;
    const said = await serverAct("address-retry", s.id, { signal: ac.signal, onAnswer: (a) => (answer = a) });
    if (said) return note(s, said, true);
    note(s, answer && answer.certificate === "there" ? "The certificate is there. Setup should go on shortly." : "A new certificate was asked for.");
    await servers.loadList();
  }
  function reboot(s, from) {
    confirmSheet({ from, title: "Reboot " + s.name + "?", body: h("p", null, REBOOT_SENTENCE), label: "Reboot", run: () => serverAct("reboot", s.id, { signal: ac.signal }), done: afterAction(s, "Reboot sent to Hetzner.") });
  }
  /** kind: "delete", "retry" (Delete and retry), "cancel" (Cancel and delete, a server still starting) or "delete-orphan". The name is typed first; a server with projects needs them moved or the box ticked. */
  function deleteSheet(s, kind, from) {
    const orphan = kind === "delete-orphan";
    const placed = s.placed || [];
    const typed = h("input", { type: "text", id: "runners-del-name", class: "runners-input", autocomplete: "off", "aria-describedby": "runners-del-why", "data-testid": "runners-del-name", onInput: () => sync() });
    const tick = placed.length ? h("input", { type: "checkbox", id: "runners-del-projects", "data-testid": "runners-del-projects", onChange: () => sync() }) : null;
    const why = h("p", { id: "runners-del-why", class: "runners-muted", "data-testid": "runners-del-why" });
    const need = () => (!nameMatches(typed.value, s.name) ? "Type the server's name to confirm." : tick && !tick.checked ? "Tick the box to remove its projects with it, or move them to another machine first." : "");
    const sync = () => (yes.setAttribute("aria-disabled", need() ? "true" : "false"), (why.textContent = need()));
    const label = orphan ? "Delete it in Hetzner" : kind === "retry" ? "Delete and retry" : kind === "cancel" ? "Cancel and delete" : "Delete server";
    const yes = confirmSheet({
      from, back: "runners-srv-create", title: (kind === "retry" ? "Delete and retry " : kind === "cancel" ? "Cancel and delete " : "Delete ") + s.name + "?", label, off: true,
      body: h("div", null, h("p", null, orphan ? orphanSentence(s.cost) : kind === "cancel" ? cancelSentence(s.cost) : deleteSentence(s.cost)),
        placed.length ? h("div", { "data-testid": "runners-del-projects-list" }, h("p", null, "These projects run on it:"), h("ul", null, placed.map((p) => h("li", null, h("bdi", null, p.name)))),
          h("label", { class: "runners-choice", for: "runners-del-projects" }, tick, h("span", null, "Also remove these projects. Their work on this server is lost."))) : null,
        h("label", { for: "runners-del-name" }, "Type " + s.name + " to confirm"), typed, why),
      run: () => serverAct(orphan ? "delete-orphan" : "delete", s.id, { signal: ac.signal, removeProjects: !!(tick && tick.checked), onRefused: (code) => { if (W && W.unreachedRefusal(code)) { unreached.add(s.id); paint(); } } }),
      done: afterAction(s, kind === "retry" ? "Deleting… Press Create server to try again once it is gone." : kind === "cancel" ? "Cancelled. Deleting…" : "Deleting…"),
      accept: true, late: (said) => (note(s, said, true), servers.loadList()),
    });
    sync();
    focusId("runners-del-name");
  }
  /** Why the second choice is offered on this card, or "" when it is not. */
  function removeWhy(s) {
    if (!W) return "";
    if (s.state === "deleting") return W.stuckDeleting(s, Date.now()) ? "stuck" : "";
    if (unreached.has(s.id) || W.unreachedRow(s.failureCode)) return "unreached";
    return s.removeOffered ? "refused" : "";
  }
  /** D#6: the second choice for a server we cannot reach. The sheet names it and its Hetzner number first, and the notice after keeps both. */
  function removeAnywaySheet(s, from) {
    const typed = h("input", { type: "text", id: "runners-del-name", class: "runners-input", autocomplete: "off", "data-testid": "runners-del-name", onInput: () => yes.setAttribute("aria-disabled", nameMatches(typed.value, s.name) ? "false" : "true") });
    let answer = null;
    const yes = confirmSheet({
      from, back: "runners-servers-refresh", title: "Remove " + s.name + " here?", label: W.REMOVE_ANYWAY, off: true,
      body: h("div", { "data-testid": "runners-remove-anyway-words" }, W.removeAnywayWords(s, removeWhy(s) || "unreached").map((t) => h("p", null, t)), h("label", { for: "runners-del-name" }, "Type " + s.name + " to confirm"), typed),
      run: () => serverAct("delete", s.id, { signal: ac.signal, removeAnyway: true, onAnswer: (a) => (answer = a) }),
      done: () => {
        unreached.delete(s.id);
        if (answer && answer.status === "removed") removedNote = W.removedWords(s);
        servers.loadList();
      },
    });
    focusId("runners-del-name");
  }
  function moveSheet(s, p, from) {
    const targets = moveTargets(machines.state.list, s.runnerId);
    const pick = h("select", { id: "runners-move-to", class: "runners-input", "data-testid": "runners-move-to" }, targets.map((m) => h("option", { value: m.id }, m.name)));
    const memory = h("input", { type: "checkbox", id: "runners-move-memory", "data-testid": "runners-move-memory" });
    confirmSheet({
      from, title: "Move " + p.name + " to another machine?", label: "Move project", off: targets.length === 0,
      body: targets.length
        ? h("div", null, h("p", null, p.name + " stops running on " + s.name + " and starts on the machine you choose. Tick the box to bring the team's memory along. The project then starts on the new machine once the memory arrives. Without it, the team starts fresh there."), h("label", { for: "runners-move-to" }, "Move to"), pick,
          h("label", { class: "runners-choice", for: "runners-move-memory" }, memory, h("span", null, "Bring the team's memory along")))
        : h("p", { "data-testid": "runners-move-none" }, "No other machine is online with room for it. Add a machine first."),
      run: () => moveProject(p.id, pick.value, { signal: ac.signal, carry: memory.checked }), done: () => (note(s, memory.checked ? p.name + " is moving. Follow the team's memory on the Team page." : p.name + " was moved."), servers.loadList(), machines.load()),
    });
  }
  /** D#845 FU-427: the machine runs one project; this points it at another repository and keeps the old project's plan and queued work. */
  async function switchSheet(m, from) {
    const targets = await loadSwitchTargets(m.runningId, { signal: ac.signal });
    const pick = h("select", { id: "runners-switch-to", class: "runners-input", "data-testid": "runners-switch-to" }, (targets || []).map((t) => h("option", { value: t.id }, t.name)));
    const ok = !!targets && targets.length > 0;
    confirmSheet({
      from, title: SWITCH_ACTION + "?", label: "Switch project", off: !ok,
      body: ok
        ? h("div", null, h("p", { "data-testid": "runners-switch-words" }, switchSentence(m.running)), h("label", { for: "runners-switch-to" }, "Use " + m.name + " for"), pick)
        : h("p", { "data-testid": "runners-switch-none" }, targets ? (engineClosed() ? "There is no other project to switch to. " + engineClosed() : "You have no other repository to use it for. Add one in Repos first.") : "Your repositories couldn't be loaded. Try again in a minute."),
      run: () => switchProject(m.runningId, m.id, pick.value, m.running, { signal: ac.signal }), done: () => machines.load(),
    });
  }
  function signOut(s, from) {
    confirmSheet({ from, title: "Sign " + s.name + " out of Claude?", body: h("p", null, LOGOUT_SENTENCE), label: "Sign out", run: async () => ((await signin.logout(s.runnerId)) ? "" : signin.get(s.runnerId).error || "That didn't work. Try again."), done: afterAction(s, "Sign-out sent. This updates when the server next reports.") });
  }
  function signInPanel(s, admin) {
    const id = s.runnerId;
    const box = (...kids) => h("div", { class: "runners-signin", "data-testid": "runners-signin" }, ...kids, h("p", { class: "runners-muted", "data-testid": "runners-signin-enables" }, SIGNIN_ENABLES));
    if (!id) return box(h("p", { "data-testid": "runners-signin-wait" }, notConnectedYet(s.name)));
    const v = signin.get(id);
    const off = !admin || v.busy;
    const start = (label, purpose) => h("span", { class: "runners-control" }, button(label, { id: sid(s, purpose ? "engine-token" : "signin"), "aria-disabled": off ? "true" : "false", "aria-describedby": admin ? null : sid(s, "signin-why"), "data-testid": purpose ? "runners-engine-token-start" : "runners-signin-start" }, () => !off && signin.start(id, purpose)),
      admin ? null : h("span", { id: sid(s, "signin-why"), class: "runners-reason runners-muted", "data-testid": "runners-reason" }, ONLY_ADMINS_ACT));
    const send = async () => {
      const code = input.value.trim();
      if (!code || off) return;
      input.value = ""; // cleared as soon as it is sent
      drafts.delete(id);
      await signin.sendCode(id, code);
    };
    const input = h("input", { type: "password", id: sid(s, "code"), class: "runners-input", autocomplete: "off", autocapitalize: "off", maxLength: 512, value: drafts.get(id) || "", "data-testid": "runners-signin-code",
      onInput: (e) => drafts.set(id, e.target.value), onKeydown: (e) => e.key === "Enter" && send() });
    input.setAttribute("spellcheck", "false"); // h() skips false props, so it is set as an attribute
    input.setAttribute("data-lpignore", "true");
    input.setAttribute("data-1p-ignore", "true");
    const said = v.error ? h("p", { class: "runners-error", role: "alert", "data-testid": "runners-signin-error" }, v.error) : null;
    if (v.status === "pending") return box(h("p", { role: "status", "data-testid": "runners-signin-status" }, "Starting the sign-in on " + s.name + "…"), said);
    if (v.status === "code_ready") return box(h("p", { role: "status", "data-testid": "runners-signin-status" }, "Code sent. Waiting for " + s.name + "…"), said);
    if (v.status === "done") return box(h("p", { role: "status", "data-testid": "runners-signin-status" }, "Signed in. This updates in a moment."), said);
    if (v.status === "awaiting_code") {
      return box(v.authUrl ? h("a", { href: v.authUrl, target: "_blank", rel: "noopener noreferrer", class: "runners-link", "data-testid": "runners-signin-open" }, "Open Claude sign-in") : h("p", { "data-testid": "runners-signin-nolink" }, "Waiting for the link…"),
        h("label", { for: sid(s, "code") }, "Code from the sign-in page"), input, h("span", { class: "runners-actions" }, button("Send code", { id: sid(s, "send"), "aria-disabled": off ? "true" : "false", "data-testid": "runners-signin-send" }, send)), said);
    }
    const words = v.words ? h("p", { class: "runners-error", role: "alert", "data-testid": "runners-signin-words" }, v.words) : null;
    // Bug 93: signed in for jobs but the engine is not connected: the second sign-in, in its own words. A server that still needs the first sign-in is offered that one only.
    if (!needsSignIn(s) && s.engineToken) return box(words, h("p", { "data-testid": "runners-engine-token-words" }, ENGINE_TOKEN_WORDS), start(v.words ? "Start again" : ENGINE_TOKEN_ACTION(s.name), "engine_token"), said);
    return box(words, start(v.words ? "Start again" : "Sign in to Claude on " + s.name), said);
  }
  function ghSignOut(s, from) {
    confirmSheet({ from, title: "Sign " + s.name + " out of GitHub?", body: h("p", null, GH_LOGOUT_SENTENCE), label: "Sign out", run: async () => ((await gh.logout(s.runnerId)) ? "" : gh.get(s.runnerId).error || "That didn't work. Try again."), done: afterAction(s, "Sign-out sent. This updates when the server next reports.") });
  }
  /** The GitHub sign-in panel of a server that lists the capability: the button, then the address and the code while the person enters it on GitHub, then the result. */
  function ghPanel(s, admin) {
    const id = s.runnerId;
    const v = gh.get(id);
    const off = !admin || v.busy;
    const said = v.error ? h("p", { class: "runners-error", role: "alert", "data-testid": "runners-gh-error" }, v.error) : null;
    const box = (...kids) => h("div", { class: "runners-signin", "data-testid": "runners-gh" }, ...kids);
    if (v.status === "pending") return box(h("p", { role: "status", "data-testid": "runners-gh-status" }, "Starting the GitHub sign-in on " + s.name + "…"), button("Cancel", { id: sid(s, "gh-cancel"), "aria-disabled": off ? "true" : "false", "data-testid": "runners-gh-cancel" }, () => !off && gh.cancel(id)), said);
    if (v.status === "awaiting_code") {
      return box(v.url ? h("div", null, h("a", { href: v.url, target: "_blank", rel: "noopener noreferrer", class: "runners-link", "data-testid": "runners-gh-open" }, "Open GitHub's sign-in page"),
        h("p", null, "Enter this code there: ", h("strong", { "data-testid": "runners-gh-code" }, v.code), " ", button("Copy code", { id: sid(s, "gh-copy"), "data-testid": "runners-gh-copy" }, () => copyText(v.code)))) : h("p", { "data-testid": "runners-gh-nolink" }, "Waiting for the link…"),
      h("p", { role: "status", "data-testid": "runners-gh-status" }, "Waiting for you to enter the code on GitHub…"), button("Cancel", { id: sid(s, "gh-cancel"), "aria-disabled": off ? "true" : "false", "data-testid": "runners-gh-cancel" }, () => !off && gh.cancel(id)), said);
    }
    if (v.status === "done") return box(h("p", { role: "status", "data-testid": "runners-gh-status" }, "Signed in to GitHub."), said);
    if (s.ghSignedIn && !v.words) return box(h("p", { role: "status", "data-testid": "runners-gh-signed-in" }, "Signed in to GitHub as " + s.ghSignedIn + "."), said);
    return box(v.words ? h("p", { class: "runners-error", role: "alert", "data-testid": "runners-gh-words" }, v.words) : null,
      h("span", { class: "runners-control" }, button(v.words ? "Start again" : "Sign in to GitHub on " + s.name, { id: sid(s, "gh-start"), "aria-disabled": off ? "true" : "false", "aria-describedby": admin ? null : sid(s, "gh-why"), "data-testid": "runners-gh-start" }, () => !off && gh.start(id)),
        admin ? null : h("span", { id: sid(s, "gh-why"), class: "runners-reason runners-muted", "data-testid": "runners-reason" }, ONLY_ADMINS_ACT)), said);
  }
  /** D#845 ON-26: Stop and Start. Stop and Start ask first; Retry and Cancel act at once. A 402 engine_quantity keeps the card's own Add an engine button until it is pressed. */
  const engineFull = new Set(); // a server id whose last Start was refused because every engine is in use
  const PENDING = { "park-cancel": "Cancelling the stop…", "park-retry": "Retrying the stop…", "start-cancel": "Cancelling the start…", "start-retry": "Retrying the start…" };
  async function stopStart(kind, s) {
    const r = await stopStartAct(kind, s.id, { signal: ac.signal });
    if (r.engineFull) return engineFull.add(s.id), ""; // the sheet closes and the card says it, with its own Add an engine
    if (!r.said) engineFull.delete(s.id);
    return r.said;
  }
  function stopStartSheet(s, kind, from) {
    const stop = kind === "stop";
    confirmSheet({
      from, title: (stop ? "Stop " : "Start ") + s.name + "?", label: stop ? "Stop" : "Start",
      body: stop ? h("div", null, h("p", null, "What happens when you stop it:"), h("ul", { "data-testid": "runners-stop-list" }, STOP_SENTENCE.map((t) => h("li", null, t)))) : h("p", null, START_SENTENCE),
      run: () => stopStart(kind, s),
      done: () => (engineFull.has(s.id) ? (note(s, ENGINE_FULL + ".", true), focusId(sid(s, "add-engine"))) : afterAction(s, stop ? "Stopping…" : "Starting…")()),
    });
  }
  async function stopStartNow(s, kind) {
    const said = await stopStart(kind, s);
    if (said) return note(s, said, true);
    note(s, PENDING[kind]);
    servers.loadList();
  }
  /** Add an engine is a recurring charge, so it goes through the sheet: the price and the proration first, the POST only from the sheet's button. No readable price: the sheet points to Budget & Billing and cannot post. */
  let engineBusy = false; // the plan read is in flight, so a second press does nothing
  async function addOneEngine(s, from, afterAdded) {
    if (engineBusy) return;
    engineBusy = true;
    try {
      let plan = null;
      try { plan = await readEnginePlan({ signal: ac.signal }); } catch { plan = null; } // an unreadable plan is the same answer: no price, no sheet button
      confirmSheet({
        from, title: "Add an engine?", label: ADD_ENGINE, off: !plan,
        body: h("p", { "data-testid": "runners-engine-sheet" }, plan ? engineSheetLine(plan.price) : ENGINE_NO_PRICE),
        run: () => addEngine({ signal: ac.signal, shownPrice: plan && plan.price }),
        done: afterAdded || (() => (engineFull.delete(s.id), note(s, "An engine was added. Press Start again."), focusId(sid(s, "start")))),
      });
    } finally { engineBusy = false; }
  }
  function serverExtras(s) {
    const admin = isAdmin();
    if (s.runnerId && s.state === "ready" && s.claudeIn === "yes" && !s.engineToken) signin.forget(s.runnerId); // the list shows it signed in: what was seen of its request is spent
    const stuck = isStuck(s, Date.now());
    const n = notes.get(s.id);
    const offered = serverActions(s, { stuck, isAdmin: admin, waiting: !!W && W.addressWaiting(s, Date.now()) }).filter((a) => !solo || !/^(stop$|start|park-)/.test(a.id));
    const acts = offered.map((a) => {
      const from = sid(s, a.id);
      const go = () => (a.id === "address-retry" ? askAgain(s) : a.id === "keep" ? keepIt(s) :a.id === "reboot" ? reboot(s, from) : a.id === "stop" || a.id === "start" ? stopStartSheet(s, a.id, from) : Object.hasOwn(PENDING, a.id) ? stopStartNow(s, a.id) : deleteSheet(s, a.id, from));
      return h("span", { class: "runners-control" }, button(a.label, { id: from, "aria-disabled": a.why ? "true" : "false", "aria-describedby": a.why ? from + "-why" : null, "data-testid": "runners-srv-" + a.id }, () => !a.why && go()),
        a.why ? h("span", { id: from + "-why", class: "runners-reason runners-muted", "data-testid": "runners-reason" }, a.why) : null);
    });
    if (engineFull.has(s.id) && s.state === "parked" && admin && engineClosed()) {
      acts.push(h("span", { class: "runners-reason runners-muted", "data-testid": "runners-reason" }, engineClosed()));
    } else if (engineFull.has(s.id) && s.state === "parked" && admin) {
      const owner = !!(fleet.state.fleet && fleet.state.fleet.role === "owner"); // the billing route is owner-only
      const eid = sid(s, "add-engine");
      acts.push(h("span", { class: "runners-control" }, button(ADD_ENGINE, { id: eid, "aria-disabled": owner ? "false" : "true", "aria-describedby": owner ? null : eid + "-why", "data-testid": "runners-srv-add-engine" }, () => owner && addOneEngine(s, eid)),
        owner ? null : h("span", { id: eid + "-why", class: "runners-reason runners-muted", "data-testid": "runners-reason" }, ENGINE_ONLY_OWNER)));
    }
    if (!solo && s.state === "ready" && s.claudeIn === "yes" && s.runnerId && admin) acts.push(button("Sign out of Claude", { id: sid(s, "signout"), "data-testid": "runners-srv-signout" }, () => signOut(s, sid(s, "signout"))));
    const ghOn = !solo && s.ghLogin && s.runnerId && ["ready", "needs_claude_login"].includes(s.state);
    if (ghOn && admin) acts.push(button("Sign out of GitHub", { id: sid(s, "gh-signout"), "data-testid": "runners-srv-gh-signout" }, () => ghSignOut(s, sid(s, "gh-signout"))));
    // D#845 ON-28a: a ready server (or one waiting for its Claude sign-in) that has a runner takes a project here too; one that runs a project can switch it or remove it.
    const mine = !solo && s.runnerId && ["ready", "needs_claude_login"].includes(s.state) && s.placedKnown;
    const m = mine ? machineOf(s) : undefined;
    const st = gate(s.name, !offlineOf(s));
    if (mine && s.placed.length === 0) acts.push(guarded(PLACE_ACTION, sid(s, "place"), "runners-srv-place", st, () => placeSheet({ id: s.runnerId, name: s.name, noteId: s.id }, sid(s, "place"))));
    if (mine && s.placed.length > 0) {
      if (m && m.runningId !== null) acts.push(guarded(SWITCH_ACTION, sid(s, "switch"), "runners-srv-switch", st, () => switchSheet(m, sid(s, "switch"))));
      for (const p of s.placed) acts.push(guarded(REMOVE_ACTION + ": " + p.name, sid(s, "remove-" + p.id), "runners-srv-remove", st, () => removeSheet(p, sid(s, "remove-" + p.id), s.id)));
    }
    const hosted = solo || !s.placedKnown ||!["ready", "needs_claude_login"].includes(s.state) ? null
      : s.placed.length === 0 ? h("p", { "data-testid": "runners-srv-noprojects" }, "No projects" + (s.cost ? " · " + s.cost : ""))
      : h("ul", { class: "runners-tokens", "data-testid": "runners-srv-projects" }, s.placed.map((p) => h("li", null, h("bdi", null, p.name), h("span", { class: "runners-control" }, button("Move to another machine", { id: sid(s, "move-" + p.id), "aria-label": "Move to another machine: " + p.name, "aria-disabled": admin ? "false" : "true", "aria-describedby": admin ? null : sid(s, "move-" + p.id) + "-why", "data-testid": "runners-srv-move" }, () => admin && moveSheet(s, p, sid(s, "move-" + p.id))),
        admin ? null : h("span", { id: sid(s, "move-" + p.id) + "-why", class: "runners-reason runners-muted", "data-testid": "runners-reason" }, ONLY_ADMINS_ACT)))));
    return [
      ...(solo ? [] : stopStartLines(s, s.failureCode)).map((t, i) => h("p", { class: i === 0 && ["park_failed", "parked"].includes(s.state) && s.job ? "runners-error" : i === 0 && ["parking", "starting"].includes(s.state) ? "runners-note" : "runners-muted", "data-testid": "runners-stopstart-line" }, t)),
      ...serverLines(s, offlineOf(s), Date.now()).map((t) => h("p", { class: bootFailedLine(t) ? "runners-error" : t === SLOW_WORDS || t === BOOT_STALLED_WORDS ? "runners-note" : "runners-muted", "data-testid": "runners-server-line" }, t)),
      ...(W ? W.cardLines(s, Date.now()).map((l) => h("p", { class: l.bad ? "runners-error" : "runners-muted", "data-testid": "runners-ws-line" }, l.text)) : []),
      removeWhy(s)
        ? h("div", { class: "runners-controls" }, guarded(W.REMOVE_ANYWAY, sid(s, "remove-anyway"), "runners-srv-remove-anyway", { allowed: admin, reason: admin ? "" : ONLY_ADMINS_ACT }, () => removeAnywaySheet(s, sid(s, "remove-anyway")))) : null,
      hosted,!solo && (needsSignIn(s) || s.engineToken) ? signInPanel(s, admin) : null, ghOn ? ghPanel(s, admin) : null,
      acts.length ? h("div", { class: "runners-controls" }, acts) : null,
      n ? h("p", { class: n.bad ? "runners-error" : "runners-muted", role: n.bad ? "alert" : "status", "data-testid": "runners-server-note" }, n.text) : null,
    ];
  }

  function serverRow(s) {
    return h("li", { class: "runners-row", "data-testid": "runners-server" },
      h("h3", { class: "runners-name", "data-testid": "runners-server-name" }, h("bdi", null, s.name)),
      h("p", { class: "runners-state", "data-testid": "runners-server-status" }, rowStatus(s)),
      s.why ? h("p", { class: "runners-error", "data-testid": "runners-server-why" }, s.why) : null,
      h("p", { class: "runners-muted" }, [s.size, s.location].filter(Boolean).join(" in "), s.created ? [" · created ", timeNode(s.created, true)] : ""),
      s.state === "orphaned" || !K ? null : h("p", { class: "runners-muted", style: "overflow-wrap: anywhere", "data-testid": "runners-server-key" }, K.serverKeyLine(keys.list.items, s)),
      ...serverExtras(s));
  }
  function paintServers() {
    const f = fleet.state.fleet;
    const c = servers.cred;
    const l = servers.list;
    const v = c.value;
    // The notice ends as soon as the new server is in the list. It stays ended: a server deleted or gone afterwards never brings it back.
    if (created && createdNoticeOver(l, createdBase)) created = false;
    const member = (f && !f.isAdmin) || c.status === "forbidden";
    const fleetDown = !f && fleet.state.status === "error"; // who the caller is was never read, so nothing about servers was asked
    const checking = c.status === "loading" || c.status === "checking";
    const connected = !member && c.status === "ready" && v !== null && v.status === "connected";
    const why = member ? ONLY_ADMINS_CREATE : fleetDown ? UNAVAILABLE : connected ? "" : checking ? "Checking Hetzner…" : CONNECT_FIRST;
    if (connected && !keysAsked) {
      keysAsked = true; // read once Hetzner is known to be connected
      setTimeout(() => keys.load(), 0);
    }
    if (!connected && !checking && keysAsked) keysAsked = false;
    const text = (words, props) => h("p", { "data-testid": "runners-cred-text", ...props }, words);
    const credBody =
      member ? [text(ONLY_ADMINS_HETZNER, { class: "runners-muted" })]
      : fleetDown ? [text(UNAVAILABLE, { class: "runners-error", role: "alert", "data-testid": "runners-servers-fleet-error" }), button("Retry", { id: "runners-servers-fleet-retry", "data-testid": "runners-servers-fleet-retry" }, () => ((serversWaiting = true), fleet.load()))]
      : checking ? [text("Checking…", { role: "status" })]
      : c.status === "error" || v === null ? [text("Hetzner status couldn't be loaded", { class: "runners-error", role: "alert" }), button("Retry", { id: "runners-cred-retry", "data-testid": "runners-cred-retry" }, () => servers.loadCredential())]
      : v.status === "none" ? [text("No Hetzner token is connected."), button("Connect Hetzner", { id: "runners-hz-connect", "data-testid": "runners-hz-connect" }, () => connectHetzner("runners-hz-connect"))]
      : [text(v.status === "invalid" ? HETZNER_REFUSED : connectedText(v), v.status === "invalid" ? { class: "runners-error", role: "alert" } : null),
        v.status === "invalid" ? h("p", { class: "runners-muted" }, "Remove it, then connect a new one.") : null,
        c.unlabelled ? h("p", { class: "runners-note", "data-testid": "runners-hz-unlabelled" }, unlabelledText(c.unlabelled)) : null,
        button("Remove", { id: "runners-hz-remove", "aria-label": "Remove the Hetzner token", "data-testid": "runners-hz-remove" }, () => removeHetzner("runners-hz-remove"))];
    const body =
      fleetDown ? h("p", { class: "runners-muted" }, "Servers show here once the page can tell who you are.")
      : member || l.status === "forbidden" ? h("p", { class: "runners-muted", "data-testid": "runners-servers-forbidden" }, ONLY_ADMINS_SEE)
      : l.status === "loading" ? h("p", { class: "runners-muted", "data-testid": "runners-servers-loading" }, "Loading servers…")
      : l.status === "error" ? h("div", null, h("p", { class: "runners-error", role: "alert", "data-testid": "runners-servers-error" }, "Servers couldn't be loaded"), button("Retry", { id: "runners-servers-retry", "data-testid": "runners-servers-retry" }, () => servers.loadList()))
      : l.items.length === 0 ? h("p", { class: "runners-muted", "data-testid": "runners-servers-empty" }, "No servers yet")
      : h("ul", { class: "runners-rows", "data-testid": "runners-servers" }, l.items.map(serverRow));
    return panel(
      h("div", { class: "runners-head" }, h("h2", { class: "runners-title" }, "Servers"),
        h("span", { class: "runners-actions" }, button("Refresh", { id: "runners-servers-refresh", "data-testid": "runners-servers-refresh" }, () => ((created = false), notes.clear(), (removedNote = ""), (keysAsked = false), loadServers())),
          engineClosed() ? null : button("Create server", { id: "runners-srv-create", "aria-disabled": why ? "true" : "false", "aria-describedby": why ? "runners-srv-create-why" : null, "data-testid": "runners-srv-create" }, () => !why && openCreate("runners-srv-create"))),
        engineClosed() ? h("span", { class: "runners-reason runners-muted", "data-testid": "runners-srv-closed" }, engineClosed()) : why ? h("span", { id: "runners-srv-create-why", class: "runners-reason runners-muted", "data-testid": "runners-reason" }, why) : null),
      W && licences && !member && !fleetDown ? W.licenceSection(h, licences.state, Date.now(), () => licences.load(), (kind) => licences.buy(kind), licences) : null,
      h("section", { class: "runners-cred", "data-testid": "runners-cred", "aria-label": "Hetzner Cloud" }, h("h3", { class: "runners-subtitle" }, "Hetzner Cloud"), ...credBody),
      h("section", { class: "runners-cred", "data-testid": "runners-keys-section", "aria-label": "SSH keys" }, ...(!K ? [h("h3", { class: "runners-subtitle" }, "SSH keys"), keysFailed ? h("p", { class: "runners-error", role: "alert", "data-testid": "runners-keys-error" }, "SSH keys could not be loaded. Reload the page to see them.") : h("p", { class: "runners-muted", role: "status", "data-testid": "runners-keys-loading" }, "Loading keys…")] : K.keysSectionNodes(h, keys, {
        admin: !member && !!(f && f.isAdmin), connected, timeNode: (iso) => timeNode(iso, true), onAdd: addKeyDialog, onGenerate: generateKeyDialog, onDelete: (k) => deleteKeyDialog(k),
        usedBy: (id) => servers.list.items.some((x) => x.keyId === id && x.state !== "deleted"),
      }))),
      created ? h("p", { role: "status", "data-testid": "runners-servers-created" }, "Your server is being created. It shows below as soon as Hetzner has it.") : null,
      removedNote ? h("p", { class: "runners-error", role: "status", "data-testid": "runners-removed-note" }, removedNote) : null,
      body);
  }

  // ── the list ──
  function line(label, ...value) {
    // A fact with nothing to say reads "Not reported", never an empty value.
    const empty = value.every((v) => v === null || v === undefined || v === false || v === "");
    return [h("dt", null, label), h("dd", null, ...(empty ? ["Not reported"] : value))];
  }
  function row(r, isAdmin) {
    const parts = stateParts(r);
    const pending = fleet.isPending(r.id);
    const controls = controlList(r).map((c) => {
      const id = "runners-" + r.id + "-" + c.action;
      const off = !c.allowed || pending;
      return h("span", { class: "runners-control" },
        h("button", {
          type: "button", class: "runners-btn", id, "aria-disabled": off ? "true" : "false", "aria-describedby": !c.allowed && c.reason ? id + "-why" : null, "data-testid": "runners-" + c.action,
          onClick: async () => {
            if (!c.allowed || fleet.isPending(r.id)) return;
            if (c.action === "rename") return rename(r);
            if (c.action === "remove") return remove(r);
            rowErrors.delete(r.id);
            const said = await fleet.act(r.id, c.action);
            if (said) rowErrors.set(r.id, said);
            paint();
          },
        }, c.label),
        !c.allowed && c.reason ? h("span", { class: "runners-reason runners-muted", id: id + "-why", "data-testid": "runners-reason" }, c.reason) : null);
    });
    const said = rowErrors.get(r.id) || (fleet.readFailed(r.id) ? CHECK_READ_FAILED : "");
    return h("li", { class: "runners-row", "data-testid": "runners-row", "data-state": r.state, "aria-busy": pending ? "true" : "false" },
      h("h3", { class: "runners-name", "data-testid": "runners-name" }, h("bdi", null, r.name)),
      h("p", { class: "runners-muted" }, "Registered by ", h("bdi", null, r.person)),
      h("p", { class: "runners-state", "data-testid": "runners-state" }, h("span", { "aria-hidden": "true" }, parts.mark), " ", parts.words),
      h("dl", { class: "runners-facts" },
        ...line("Version", versionText(r)),
        ...line("Running now", r.runs.length === 0 ? "Nothing" : r.runs.map((x) => h("button", { type: "button", class: "runners-link", "data-testid": "runners-run", onClick: () => window.FULCWM && window.FULCWM.open("runs", { runId: x.id }) }, x.label))),
        ...line("Capacity", capacityText(r)),
        ...(heldBackText(r) ? line("Held back", heldBackText(r)) : []),
        ...line("Last check-in", r.lastSeen ? [timeNode(r.lastSeen, true), " (" + agoText(r.lastSeen, Date.now()) + ")"] : "Never"),
        ...line("Repos", r.state === "revoked" ? "None" : r.repos.length === 0 ? "No repos" : h("bdi", null, r.repos.join(", "))),
        ...line("Credential", MODE_WORDS[r.mode] || "Unknown"),
        ...line("Labels", r.labels.length === 0 ? "None" : h("bdi", null, r.labels.join(", "))),
        ...line("Machine", factsText(r)),
        ...line("Preflight", preflightLines(r) === null ? NO_PREFLIGHT : preflightLines(r).length === 0 ? PREFLIGHT_OK : h("ul", { class: "runners-preflight", "data-testid": "runners-preflight" }, preflightLines(r).map((t) => h("li", null, t))))),
      provText(r) ? h("p", { class: "runners-muted", "data-testid": "runners-prov" }, provText(r)) : null,
      r.sandboxes ? sandboxSection(r, isAdmin, pending) : null,
      controls.length ? h("div", { class: "runners-controls" }, controls) : null,
      r.again && isAdmin ? button("Register this machine again", { id: "runners-" + r.id + "-again", "data-testid": "runners-again" }, () => openSheet("runners-" + r.id + "-again", r.again)) : null,
      said ? h("p", { class: "runners-error", role: "alert", "data-testid": "runners-row-error" }, said) : null);
  }

  function paint() {
    const doc = root.ownerDocument;
    const held = root.contains(doc.activeElement) ? doc.activeElement.id : "";
    if (tab === "fleet" && !surfaceOn("pipeline")) tab = "machines";
    if (solo) tab = "servers";
    if (tab === "fleet") paintFleet();
    else root.replaceChildren(h("div", { class: "runners-page" }, tabBar(), tab === "machines" ? paintMachines() : paintServers()));
    if (held) focusId(held);
    if (sheetEl) paintSheet();
    announce();
    settle();
  }

  // ── D#845 ON-28a: what another app asked this one to do ({ place }, { runner_id }, { tab }) and a create-repo return (?create=<outcome>&repo=<id>) ──
  /** With one free online machine (or, for { place }, the first one) the place sheet opens at once for the repo; otherwise the list says which machine to pick and each Place keeps the repo. */
  function settle() {
    if (wantRunner) {
      const el = root.querySelector('[data-runner-id="' + wantRunner + '"]');
      const hd = el && el.querySelector("h3");
      if (hd) { wantRunner = ""; hd.tabIndex = -1; hd.focus(); }
    }
    if (!pending || machines.state.status === "loading" || fleet.state.status === "loading") return;
    const kind = pending;
    pending = "";
    const f = fleet.state.fleet;
    if (!f || !f.isAdmin || machines.state.status !== "ready") return;
    const free = machines.state.list.filter((m) => m.running === null && m.live);
    const one = kind === "place" ? free[0] : free.length === 1 ? free[0] : undefined;
    if (one) return void Promise.resolve().then(() => !ac.signal.aborted && placeSheet({ id: one.id, name: one.name }, "runners-place-" + one.id));
    loadPlace().then((P) => P.repoNameOf(pendingRepo, { signal: ac.signal }).then((name) => { if (!ac.signal.aborted) { pickNote = P.pickLine(name); paint(); } })).catch(() => { pickNote = "Pick the machine for this project."; paint(); });
  }
  function takeLaunch(arg) {
    const L = readLaunch(arg);
    if (L.tab) tab = L.tab;
    if (L.runner) wantRunner = L.runner;
    if (L.place) { tab = "machines"; wantRepo = L.place; pendingRepo = L.place; pending = "place"; pickNote = ""; }
    if (L.tab === "servers") loadServers();
    paint();
  }
  async function takeReturn() {
    const q = window.location.search;
    if (!/[?&]create=/.test(q)) return;
    window.history.replaceState(null, "", window.location.pathname + window.location.hash); // taken here: the address is cleared at once, so the same return is never read twice
    try {
      const P = await loadPlace();
      const eng = await P.loadEngine();
      if (ac.signal.aborted) return;
      const back = eng.parseReturn(q);
      if (!back) return;
      if (back.outcome !== "ok") { returnNote = eng.createReturnText(back); return paint(); }
      returnSearch = q;
      pendingRepo = back.repo;
      pending = "return";
      paint();
    } catch {
      // fx-swallow-ok: the return could not be read (the module did not load); the Machines list shows as usual and the repo stays in Repos
    }
  }
  /** D#845 ON-26: a stop or start changing step is said once, by a node that survives every repaint (the page is rebuilt each time, so a status inside it would never be read out). */
  const live = h("p", { class: "runners-sr", role: "status", "aria-live": "polite", "data-testid": "runners-live" });
  let lastSaid = "";
  function announce() {
    if (!root.contains(live)) root.append(live);
    const now = tab === "servers" ? servers.list.items.filter((x) => ["parking", "starting", "park_failed"].includes(x.state) || (x.state === "parked" && x.job)).map((x) => x.name + ": " + stopStartLines(x, x.failureCode)[0]).join(" ") : "";
    if (now !== lastSaid) live.textContent = lastSaid = now;
  }

  function paintFleet() {
    const s = fleet.state;
    const f = s.fleet;
    const head = h("div", { class: "runners-head" }, h("h2", { class: "runners-title" }, "Runners"),
      h("span", { class: "runners-actions" },
        button("Refresh", { id: "runners-refresh" }, () => fleet.load()),
        button("Add a runner", { id: ADD_ID, "aria-disabled": f && !f.isAdmin ? "true" : "false", "aria-describedby": f && !f.isAdmin ? "runners-add-why" : null, "data-testid": "runners-add" }, () => f && f.isAdmin && openSheet(ADD_ID))),
      f && !f.isAdmin ? h("span", { id: "runners-add-why", class: "runners-reason runners-muted", "data-testid": "runners-reason" }, ONLY_ADMINS) : null);
    const body =
      s.status === "loading" ? h("p", { class: "runners-muted", "data-testid": "runners-loading" }, "Loading runners...")
      : s.status === "error" ? h("p", { class: "runners-error", role: "alert", "data-testid": "runners-error" }, UNAVAILABLE)
      : f.runners.length === 0 ? h("p", { class: "runners-muted", "data-testid": "runners-empty" }, "No runners yet. Use Add a runner to register your first machine.")
      : h("ul", { class: "runners-rows" }, f.runners.map((r) => row(r, f.isAdmin)));
    root.replaceChildren(
      h("div", { class: "runners-page" },
        tabBar(),
        panel(head,
        f ? h("p", { class: "runners-account", role: "status", "data-testid": "runners-account" }, accountText(f.account)) : null,
        f && runnerLimitText(f.account) ? h("p", { class: "runners-note", "data-testid": "runners-limit-note" }, runnerLimitText(f.account)) : null,
        body))
    );
  }

  if (!solo) {
    takeLaunch(launchArg);
    takeReturn();
  }
  fleet.load();
  machines.load();
  if (solo) {
    paint();
    loadServers(); // waits for the role, then reads the credential and the list
  }
  const offRefresh = onRefresh(() => (fleet.load(), machines.load(), tab === "servers" && loadServers()));
  // The Hetzner token was removed somewhere else (Account: Disconnect everything): read the Servers tab again.
  const offCredential = on("machine_credential.changed", () => { if (tab === "servers") loadServers(); });
  const off = () => { offRefresh(); offCredential(); };
  // Read again on its own while the page is open and showing, so the check-in time and capacity never go stale on screen.
  const refreshTimer = setInterval(() => {
    if (root.ownerDocument.hidden) return;
    fleet.load();
    machines.load();
    if (tab === "servers") loadServers();
  }, FLEET_REFRESH_MS);
  return {
    launch: takeLaunch,
    destroy() {
      clearInterval(refreshTimer);
      off();
      ac.abort();
      adder.close();
      servers.stop();
      keys.stop();
      signin.stop();
      gh.stop();
      creator.close();
      if (dialog) {
        dialog.dlg.close();
        dialog.dlg.remove();
        dialog = null;
      }
      contentEl.replaceChildren();
    },
  };
}
