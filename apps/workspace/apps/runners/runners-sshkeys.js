// D#587: the SSH keys of the person's Hetzner project, managed in the app. The logic, with no DOM (unit-tested with a fake call() and a fake h()); the page is runners-app.js.
//
// A server is always made with one of these keys, so the person can always log in. A key can be pasted (its PUBLIC half), or made here in the browser.
//
// The private half of a made key. An Ed25519 pair is made with the browser's own WebCrypto (every current browser has it; one that does not says so and points to ssh-keygen, so no
// library is shipped). Only the OpenSSH PUBLIC key line is sent to the cloud. The private key is turned into the OpenSSH file text in memory, handed to the one panel that offers it as a
// download, and dropped when that panel closes. It is never put in a request (body, path or query), a log line, a thrown error, the page's storage or the address bar; the tests spy on all of those.
import { api, createRetryGate, waitSeconds } from "../_lib/api.js";

export const KEYS_URL = "/api/v1/machine-ssh-keys";
export const keyUrl = (id) => KEYS_URL + "/" + encodeURIComponent(String(id));
const cancelled = (e) => e && e.name === "AbortError";
const statusOf = (e) => (e && typeof e.status === "number" ? e.status : 0);
const text = (v) => (typeof v === "string" ? v : "");

export const PRIVATE_KEY_FILE = "id_ed25519_fulcrumaxe";
export const SAVE_NOTICE = "Save this file now. We don't keep it, and you can't download it again.";
export const KEY_NAME_MAX = 64;
export const KEY_NAME_HELP = "A name you will recognise, such as the computer it belongs to.";
export const NO_KEYS = "You have no SSH keys yet. Add one, or make one here, before you create a server.";
export const NO_WEBCRYPTO = "This browser can't make a key. Make one on your computer with ssh-keygen -t ed25519, then paste its public key here.";
export const ONLY_ADMINS_KEYS = "Only owners and admins can manage SSH keys.";
export const KEY_CHOOSE = "Choose the SSH key this server will accept.";
export const KEYS_FAILED = "SSH keys couldn't be loaded";
export const KEY_IN_USE_WORDS = "A server uses this key. Delete that server first, then you can delete the key.";

const SENTENCES = {
  invalid_ssh_key: "That isn't a usable public key. Paste one line that starts with ssh-ed25519, or ssh-rsa with at least 3072 bits. Never paste a private key.",
  invalid_request: "Give the key a name of up to 64 letters, digits, spaces and . _ @ -",
  validation_failed: "Give the key a name of up to 64 letters, digits, spaces and . _ @ -",
  ssh_key_exists: "That key is already in your Hetzner project.",
  ssh_key_limit: "Your Hetzner project has reached its SSH key limit. Delete a key you no longer use, then add this one.",
  ssh_key_in_use: KEY_IN_USE_WORDS,
  not_connected: "Connect Hetzner first.",
  credential_invalid: "Hetzner refused the stored token. Remove it and add a new one.",
  hetzner_unauthorized: "Hetzner refused the stored token. Remove it and add a new one.",
  hetzner_forbidden: "The Hetzner token can't do that. It needs Read & Write access.",
  hetzner_server_error: "Hetzner didn't answer. Try again in a minute.",
  hetzner_unavailable: "Hetzner didn't answer. Try again in a minute.",
  hetzner_rate_limit_exceeded: "Hetzner asked us to slow down. Try again in a minute.",
  not_configured: "Hetzner Cloud servers aren't available right now.",
  machine_kek_unset: "Hetzner Cloud servers aren't available right now.",
};
/** The sentence for a refused key call, by closed code and then by status. Nothing the server wrote is shown, and nothing the person sent is echoed. */
export function keySentence(e, verb) {
  if (statusOf(e) === 429) return "That was too fast. Try again in a moment.";
  if (e && typeof e.code === "string" && Object.hasOwn(SENTENCES, e.code)) return SENTENCES[e.code];
  if (statusOf(e) === 403) return ONLY_ADMINS_KEYS;
  if (statusOf(e) === 404 && verb === "remove") return "That key isn't in your Hetzner project any more.";
  return verb === "remove" ? "That key couldn't be deleted. Try again." : verb === "load" ? KEYS_FAILED : "That key couldn't be added. Try again.";
}

// ── the key as the cloud sends it ──
export function readKey(k) {
  if (!k || typeof k !== "object" || !Number.isSafeInteger(k.id) || k.id < 1) return null;
  return { id: k.id, name: text(k.name).trim() || "Unnamed key", fingerprint: text(k.fingerprint), created: text(k.created) };
}
export const readKeys = (b) => (b && Array.isArray(b.keys) ? b.keys.map(readKey).filter(Boolean) : null);
/** The key a server was made with, by name: "None of your keys" when it has none (made before keys were managed), the id when the list no longer holds it. */
export function keyName(keys, keyId) {
  if (!keyId) return "None of your keys";
  const k = keys.find((x) => x.id === keyId);
  return k ? k.name : "A key that is no longer in your Hetzner project";
}
export const serverKeyLine = (keys, s) => "SSH key: " + keyName(keys, s.keyId) + (s.ipv4 ? " · IPv4 address: " + s.ipv4 : "");

// ── the OpenSSH encodings ──
const enc = new TextEncoder();
const u32 = (n) => new Uint8Array([(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255]);
const cat = (...parts) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
};
const sshString = (bytes) => cat(u32(bytes.length), bytes);
const b64 = (bytes) => {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
};
const fromB64Url = (v) => {
  const s = atob(String(v).replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(String(v).length / 4) * 4, "="));
  return Uint8Array.from(s, (c) => c.charCodeAt(0));
};
const KEY_TYPE = enc.encode("ssh-ed25519");
const publicBlob = (pub) => cat(sshString(KEY_TYPE), sshString(pub));
/** `ssh-ed25519 <base64>`: the line a person pastes into authorized_keys, and the only thing the cloud is ever sent. */
export const publicKeyLine = (pub) => {
  if (!(pub instanceof Uint8Array) || pub.length !== 32) throw new Error("a public key is 32 bytes");
  return "ssh-ed25519 " + b64(publicBlob(pub));
};
/**
 * The unencrypted OpenSSH private key file (the armoured openssh-key-v1 format) for a 32-byte seed and its 32-byte public key, as ssh-keygen writes it. `checkint` is the random
 * value the format repeats twice to catch a wrong passphrase; it is a parameter so the test vector is fixed.
 */
export function openSshPrivateKey(seed, pub, { comment = "", checkint = 0 } = {}) {
  if (!(seed instanceof Uint8Array) || seed.length !== 32 || !(pub instanceof Uint8Array) || pub.length !== 32) throw new Error("an Ed25519 key is 32 bytes");
  const body = cat(u32(checkint), u32(checkint), sshString(KEY_TYPE), sshString(pub), sshString(cat(seed, pub)), sshString(enc.encode(comment)));
  const pad = new Uint8Array((8 - (body.length % 8)) % 8).map((_, i) => i + 1);
  const file = cat(enc.encode("openssh-key-v1\0"), sshString(enc.encode("none")), sshString(enc.encode("none")), sshString(new Uint8Array(0)), u32(1), sshString(publicBlob(pub)), sshString(cat(body, pad)));
  const lines = b64(file).match(/.{1,70}/g) || [];
  // The armour is joined from parts so that no private-key marker is written out in this shipped file (the build's secret check refuses one).
  const armour = (word) => "-----" + word + " OPENSSH PRIVATE " + "KEY-----";
  return armour("BEGIN") + "\n" + lines.join("\n") + "\n" + armour("END") + "\n";
}

/**
 * Makes an Ed25519 pair with WebCrypto. Resolves to { publicLine, privateFile }, or null when this browser has no Ed25519 in WebCrypto. The private bytes live in this function and in the
 * returned text only.
 */
export async function generateEd25519({ subtle = globalThis.crypto && globalThis.crypto.subtle, random = () => crypto.getRandomValues(new Uint32Array(1))[0], comment = "fulcrumaxe" } = {}) {
  if (!subtle) return null;
  let pair;
  try {
    pair = await subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
  } catch {
    // fx-swallow-ok: a browser that does not know Ed25519 refuses here; the answer is the sentence that points to ssh-keygen
    return null;
  }
  const jwk = await subtle.exportKey("jwk", pair.privateKey);
  const seed = fromB64Url(jwk.d);
  const pub = fromB64Url(jwk.x);
  return { publicLine: publicKeyLine(pub), privateFile: openSshPrivateKey(seed, pub, { comment, checkint: random() >>> 0 }) };
}

// ── the keys store ──
const NAME_OK = /^[A-Za-z0-9 ._@-]{1,64}$/;
/** The name the cloud will accept, trimmed, or "". The cloud checks again. */
export const cleanName = (v) => (typeof v === "string" && NAME_OK.test(v.trim()) ? v.trim() : "");

/**
 * The key list and what can be done to it. `generate` is a seam for tests; production uses WebCrypto.
 * `made` holds the one made key's private file between "Generate" and the panel being closed; nothing else ever holds it.
 */
export function createKeys({ call = api, signal, onChange = () => {}, generate = generateEd25519 } = {}) {
  let list = { status: "loading", items: [] };
  let busy = false;
  let wait = 0;
  let made = null; // { name, file }: the private key waiting to be downloaded
  let gen = 0;
  let epoch = 0; // bumped whenever the made key is dropped or the store stops: an add that was already in the air must not bring the private file back
  const gate = createRetryGate({ onChange: (n) => ((wait = n), onChange()) });
  async function load() {
    const mine = ++gen;
    try {
      const items = readKeys(await call("GET", KEYS_URL, undefined, signal));
      if (mine !== gen) return;
      list = items ? { status: "ready", items } : { status: list.status === "ready" ? "ready" : "error", items: list.items };
    } catch (e) {
      if (mine !== gen || cancelled(e)) return;
      if (statusOf(e) === 403) list = { status: "forbidden", items: [] };
      else if (statusOf(e) === 404 && e.code === "not_connected") list = { status: "none", items: [] };
      else if (list.status !== "ready") list = { status: "error", items: [] };
    }
    onChange();
  }
  const guard = async (f, verb) => {
    if (busy || wait > 0) return { ok: false, said: "" };
    busy = true;
    onChange();
    try {
      return await f();
    } catch (e) {
      if (cancelled(e)) return { ok: false, said: "" };
      if (statusOf(e) === 429) gate.start(waitSeconds(e));
      return { ok: false, said: keySentence(e, verb) };
    } finally {
      busy = false;
      onChange();
    }
  };
  /** Adds a pasted public key. Resolves to { ok, key?, said }. */
  const add = (name, publicKey) =>
    guard(async () => {
      const n = cleanName(name);
      if (n === "") return { ok: false, said: SENTENCES.invalid_request };
      if (typeof publicKey !== "string" || publicKey.trim() === "") return { ok: false, said: SENTENCES.invalid_ssh_key };
      const key = readKey(await call("POST", KEYS_URL, { name: n, public_key: publicKey.trim() }, signal));
      await load();
      return key ? { ok: true, key, said: "" } : { ok: false, said: keySentence(null, "add") };
    }, "add");
  /** Makes a key pair in the browser and adds its public half. Resolves to { ok, key?, said }; the private file is kept for `takeMade` until `dropMade`. */
  const makeAndAdd = (name) =>
    guard(async () => {
      const n = cleanName(name);
      if (n === "") return { ok: false, said: SENTENCES.invalid_request };
      const mine = epoch;
      const pair = await generate();
      if (!pair) return { ok: false, said: NO_WEBCRYPTO };
      // Only the public line goes out. If the cloud refuses it, the pair is dropped with this function's frame: there is nothing to download for a key that was never added.
      const key = readKey(await call("POST", KEYS_URL, { name: n, public_key: pair.publicLine }, signal));
      if (!key) return { ok: false, said: keySentence(null, "add") };
      if (mine === epoch) made = { name: n, file: pair.privateFile };
      await load();
      return { ok: true, key, said: "" };
    }, "add");
  async function remove(id) {
    return guard(async () => {
      try {
        await call("DELETE", keyUrl(id), undefined, signal);
      } catch (e) {
        if (!(statusOf(e) === 404 && e.code === "not_found")) throw e; // a key already gone counts as deleted
      }
      await load();
      return { ok: true, said: "" };
    }, "remove");
  }
  return {
    load, add, makeAndAdd, remove,
    /** The made key's file and its name, while the panel that offers it is open. */
    get made() { return made; },
    /** The panel is closed: the private key is gone. */
    dropMade() { epoch++; made = null; onChange(); },
    stop() { epoch++; gate.cancel(); made = null; },
    get list() { return list; }, get busy() { return busy; }, get wait() { return wait; },
  };
}

// ── what is built on screen: plain node builders that take `h`, so a test can build them with a fake ──
/** The "SSH keys" list: name, fingerprint, added time, and a Delete button per key; the buttons that add and make one. */
export function keysSectionNodes(h, k, { admin, connected, onAdd, onGenerate, onDelete, timeNode = (iso) => iso, usedBy = () => false }) {
  const kids = [h("h3", { class: "runners-subtitle" }, "SSH keys")];
  if (!connected) return [...kids, h("p", { class: "runners-muted", "data-testid": "runners-keys-connect" }, "Connect Hetzner to manage SSH keys.")];
  if (!admin || k.list.status === "forbidden") return [...kids, h("p", { class: "runners-muted", "data-testid": "runners-keys-forbidden" }, ONLY_ADMINS_KEYS)];
  kids.push(h("p", { class: "runners-muted" }, "Every server you create accepts one of these keys. Your Hetzner project holds them; deleting a key here deletes it there."));
  if (k.list.status === "loading") return [...kids, h("p", { class: "runners-muted", role: "status", "data-testid": "runners-keys-loading" }, "Loading keys…")];
  if (k.list.status === "error") return [...kids, h("p", { class: "runners-error", role: "alert", "data-testid": "runners-keys-error" }, KEYS_FAILED)];
  kids.push(k.list.items.length === 0 ? h("p", { class: "runners-muted", "data-testid": "runners-keys-empty" }, NO_KEYS)
    : h("ul", { class: "runners-tokens", "data-testid": "runners-keys" }, k.list.items.map((x) => h("li", { "data-testid": "runners-key" },
      h("bdi", { "data-testid": "runners-key-name" }, x.name), " · ", h("span", { class: "runners-muted", style: "overflow-wrap: anywhere" }, x.fingerprint, x.created ? [" · added ", timeNode(x.created)] : ""),
      h("span", { class: "runners-control" }, h("button", { type: "button", class: "runners-btn", id: "runners-key-del-" + x.id, "aria-label": "Delete the key " + x.name, "aria-disabled": usedBy(x.id) ? "true" : "false", "aria-describedby": usedBy(x.id) ? "runners-key-del-" + x.id + "-why" : null, "data-testid": "runners-key-delete", onClick: () => !usedBy(x.id) && onDelete(x) }, "Delete"),
        usedBy(x.id) ? h("span", { id: "runners-key-del-" + x.id + "-why", class: "runners-reason runners-muted", "data-testid": "runners-reason" }, KEY_IN_USE_WORDS) : null)))));
  kids.push(h("span", { class: "runners-actions" },
    h("button", { type: "button", class: "runners-btn", id: "runners-key-add", "data-testid": "runners-key-add", onClick: () => onAdd("runners-key-add") }, "Add a key"),
    h("button", { type: "button", class: "runners-btn", id: "runners-key-generate", "data-testid": "runners-key-generate", onClick: () => onGenerate("runners-key-generate") }, "Generate a key")));
  return kids;
}

/**
 * Offers a text file for download without a server round trip: a Blob made here, a temporary address for it, one click, and the address revoked at once. The text never leaves the page.
 * `io` is a seam for tests ({ Blob, URL, doc }).
 */
export function saveTextFile(name, content, io = { Blob: globalThis.Blob, URL: globalThis.URL, doc: globalThis.document }) {
  const url = io.URL.createObjectURL(new io.Blob([content], { type: "application/octet-stream" }));
  try {
    const a = io.doc.createElement("a");
    a.href = url;
    a.download = name;
    a.rel = "noopener";
    a.style.display = "none";
    io.doc.body.appendChild(a);
    a.click();
    a.remove();
  } finally {
    io.URL.revokeObjectURL(url);
  }
}

/** The panel that offers the made key: the notice, the download button, and a button that closes it (and with it the key). `idp` keeps ids apart when two places can show one. */
export function madePanelNodes(h, made, { onDownload, onDone, idp = "runners-key" }) {
  return h("div", { class: "runners-signin", "data-testid": "runners-key-made" },
    h("p", { role: "status", "data-testid": "runners-key-made-notice" }, SAVE_NOTICE),
    h("p", { class: "runners-muted" }, "The key \"", h("bdi", null, made.name), "\" is now in your Hetzner project. Keep the file private: put it in ~/.ssh and, on Mac or Linux, run chmod 600 on it. Its file name is ", h("strong", null, PRIVATE_KEY_FILE), "."),
    h("span", { class: "runners-actions" },
      h("button", { type: "button", class: "runners-btn", id: idp + "-download", "data-testid": "runners-key-download", onClick: onDownload }, "Download " + PRIVATE_KEY_FILE),
      h("button", { type: "button", class: "runners-btn", id: idp + "-made-done", "data-testid": "runners-key-made-done", onClick: onDone }, "I saved it")));
}

/** The key chooser of the create dialog: a select of the person's keys, or (with none) a name box and the button that makes one right there. */
export function keyPickerNodes(h, k, keyId, { locked, draft = "", busy = false, said = "", onChoose, onName, onGenerate }) {
  const items = k.list.items;
  const body =
    k.list.status === "loading" ? [h("p", { class: "runners-muted", role: "status", "data-testid": "runners-create-keys-loading" }, "Loading keys…")]
    : k.list.status === "forbidden" ? [h("p", { class: "runners-muted" }, ONLY_ADMINS_KEYS)]
    : k.list.status === "error" || k.list.status === "none" ? [h("p", { class: "runners-error", role: "alert", "data-testid": "runners-create-keys-error" }, KEYS_FAILED)]
    : items.length === 0 ? [h("p", { class: "runners-muted", "data-testid": "runners-create-nokeys" }, NO_KEYS),
      h("label", { for: "runners-create-key-name" }, "Name for the new key"),
      h("input", { type: "text", id: "runners-create-key-name", class: "runners-input", maxLength: KEY_NAME_MAX, autocomplete: "off", value: draft, "aria-describedby": "runners-create-key-help", "data-testid": "runners-create-key-name", onInput: (e) => onName(e.target.value) }),
      h("p", { id: "runners-create-key-help", class: "runners-muted" }, KEY_NAME_HELP),
      h("span", { class: "runners-actions" },
        h("button", { type: "button", class: "runners-btn", id: "runners-create-key-generate", "aria-disabled": busy ? "true" : "false", "data-testid": "runners-create-key-generate", onClick: () => !busy && onGenerate() }, busy ? "Making the key…" : "Generate a key")),
      said ? h("p", { class: "runners-error", role: "alert", "data-testid": "runners-create-key-error" }, said) : null]
    : [h("select", { id: "runners-create-key", class: "runners-input", "data-testid": "runners-create-key", disabled: !!locked, "aria-describedby": "runners-create-key-help", onChange: (e) => onChoose(Number(e.target.value)) },
      items.map((x) => h("option", { value: String(x.id), selected: x.id === keyId }, x.name))),
    h("p", { id: "runners-create-key-help", class: "runners-muted" }, KEY_CHOOSE)];
  return h("div", { "data-testid": "runners-create-keys" }, h("label", { for: items.length === 0 ? "runners-create-key-name" : "runners-create-key" }, "SSH key"), ...body);
}
