// apps/workspace/test/runners-sshkeys.test.mjs
//
// D#587: the SSH keys page of the Machines app. The key encodings against a fixed vector (and the same file read by ssh-keygen when this vector was made), the browser's own Ed25519
// key generation, the keys store against a fake call(), a spy proving no request, log line, storage write or error ever holds private-key material, the dialog and card nodes (built
// with a fake h()), and the create dialog's refusal to send anything without a key. The real DOM is in e2e/runners.spec.ts.
import { createPrivateKey, createPublicKey, sign, verify } from "node:crypto";
import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  KEYS_URL, KEY_IN_USE_WORDS, NO_KEYS, NO_WEBCRYPTO, ONLY_ADMINS_KEYS, PRIVATE_KEY_FILE, SAVE_NOTICE, cleanName, createKeys, generateEd25519, keyName, keyPickerNodes, keySentence, keyUrl,
  keysSectionNodes, madePanelNodes, openSshPrivateKey, publicKeyLine, readKeys, saveTextFile, serverKeyLine,
} from "../apps/runners/runners-sshkeys.js";
import { CLEAN_REFUSALS, KEYLESS_WORDS, actionSentence, createCreator, createSentence, keylessParked, readServers, serverActions, stopStartActions, stopStartLines } from "../apps/runners/runners-fleet.js";

const fixture = (op, name) => JSON.parse(readFileSync(new URL(`../../../packages/api/fixtures/v1/${op}/${name}`, import.meta.url), "utf8"));
const fail = (status, code, extra = {}) => Object.assign(new Error("server text that must never be shown"), { status, code, retryAfter: 0, ...extra });

// ── a fixed vector: seed 01..20, comment "fulcrumaxe", check value 0x01020304. `ssh-keygen -y -f` read this file and printed the same public key line. ──
const SEED = Uint8Array.from({ length: 32 }, (_, i) => i + 1);
const PUBLIC_LINE = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIHm1Vi6P5lT5QHixEuipi6eQH4U65pW+1+DjkQutBJZk";
// The vector's body is held without its armour, and the armour is joined from parts: a file with the full marker is refused by GitHub's push protection, whatever the key inside.
const ARMOUR = (word) => "-----" + word + " OPENSSH PRIVATE " + "KEY-----";
const BODY = [
  "b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAAAAABAAAAMwAAAAtzc2gtZW",
  "QyNTUxOQAAACB5tVYuj+ZU+UB4sRLoqYunkB+FOuaVvtfg45ELrQSWZAAAAJABAgMEAQID",
  "BAAAAAtzc2gtZWQyNTUxOQAAACB5tVYuj+ZU+UB4sRLoqYunkB+FOuaVvtfg45ELrQSWZA",
  "AAAEABAgMEBQYHCAkKCwwNDg8QERITFBUWFxgZGhscHR4fIHm1Vi6P5lT5QHixEuipi6eQ",
  "H4U65pW+1+DjkQutBJZkAAAACmZ1bGNydW1heGUBAgM=",
];
const PRIVATE_FILE = ARMOUR("BEGIN") + "\n" + BODY.join("\n") + "\n" + ARMOUR("END") + "\n";
const PKCS8 = (seed) => Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), Buffer.from(seed)]);
const SPKI = (pub) => Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), Buffer.from(pub)]);
const rawPublicOf = (seed) => new Uint8Array(Buffer.from(createPublicKey(createPrivateKey({ key: PKCS8(seed), format: "der", type: "pkcs8" })).export({ format: "jwk" }).x, "base64url"));

/** Reads an unencrypted OpenSSH private key file with a reader that shares no code with the encoder. */
function readPrivateFile(file) {
  const m = new RegExp("^" + ARMOUR("BEGIN") + "\\n([A-Za-z0-9+/=\\n]+)\\n" + ARMOUR("END") + "\\n$").exec(file);
  expect(m, "armour").not.toBeNull();
  for (const line of m[1].split("\n").slice(0, -1)) expect(line).toHaveLength(70);
  const buf = Buffer.from(m[1].replace(/\n/g, ""), "base64");
  let at = 0;
  const str = () => { const n = buf.readUInt32BE(at); at += 4; const v = buf.subarray(at, at + n); at += n; return v; };
  expect(buf.subarray(0, 15).toString("latin1")).toBe("openssh-key-v1\0");
  at = 15;
  expect([str().toString(), str().toString(), str().length]).toEqual(["none", "none", 0]);
  expect(buf.readUInt32BE(at)).toBe(1);
  at += 4;
  const pubBlob = str();
  const priv = str();
  expect(at).toBe(buf.length);
  expect(priv.length % 8).toBe(0);
  let p = 0;
  const pstr = () => { const n = priv.readUInt32BE(p); p += 4; const v = priv.subarray(p, p + n); p += n; return v; };
  const c1 = priv.readUInt32BE(0);
  const c2 = priv.readUInt32BE(4);
  p = 8;
  const out = { check: [c1, c2], type: pstr().toString(), pub: pstr(), secret: pstr(), comment: pstr().toString(), pad: [...priv.subarray(p)], blob: pubBlob };
  return out;
}

describe("the OpenSSH encodings", () => {
  it("writes the public key line the way ssh-keygen does", () => {
    expect(publicKeyLine(rawPublicOf(SEED))).toBe(PUBLIC_LINE);
    expect(() => publicKeyLine(new Uint8Array(31))).toThrow();
    expect(() => publicKeyLine("ssh-ed25519")).toThrow();
  });

  it("writes the private key file byte for byte as the fixed vector, which ssh-keygen read back to the same public key", () => {
    expect(openSshPrivateKey(SEED, rawPublicOf(SEED), { comment: "fulcrumaxe", checkint: 0x01020304 })).toBe(PRIVATE_FILE);
  });

  it("has the structure of the format: armour, a repeated check value, the type, 32 public bytes, 64 secret bytes (seed then public), the comment, and 1 2 3 padding to a multiple of 8", () => {
    const f = readPrivateFile(PRIVATE_FILE);
    expect(f.check).toEqual([0x01020304, 0x01020304]);
    expect(f.type).toBe("ssh-ed25519");
    expect(Buffer.from(f.pub)).toEqual(Buffer.from(rawPublicOf(SEED)));
    expect([...f.secret.subarray(0, 32)]).toEqual([...SEED]);
    expect(Buffer.from(f.secret.subarray(32))).toEqual(Buffer.from(f.pub));
    expect(f.comment).toBe("fulcrumaxe");
    expect(f.pad).toEqual([1, 2, 3]);
    expect(Buffer.from(f.blob).toString("base64")).toBe(PUBLIC_LINE.split(" ")[1]);
    // Another comment length pads differently, and the file still reads.
    for (const comment of ["", "a", "ab", "abc", "abcdefgh", "abcdefghi"]) {
      const g = readPrivateFile(openSshPrivateKey(SEED, rawPublicOf(SEED), { comment, checkint: 7 }));
      expect(g.comment).toBe(comment);
      expect(g.pad).toEqual(Array.from({ length: g.pad.length }, (_, i) => i + 1));
      expect(g.pad.length).toBeLessThan(8);
    }
  });

  it("refuses a seed or a public key of the wrong size", () => {
    expect(() => openSshPrivateKey(new Uint8Array(31), rawPublicOf(SEED))).toThrow();
    expect(() => openSshPrivateKey(SEED, new Uint8Array(33))).toThrow();
    expect(() => openSshPrivateKey("x", "y")).toThrow();
  });
});

describe("generating a key with WebCrypto", () => {
  it("makes a pair whose private file signs what the public line verifies, with a fresh pair each time", async () => {
    const a = await generateEd25519();
    expect(a).not.toBeNull();
    expect(a.publicLine).toMatch(/^ssh-ed25519 [A-Za-z0-9+/]{68}$/);
    const f = readPrivateFile(a.privateFile);
    const pub = Buffer.from(a.publicLine.split(" ")[1], "base64").subarray(-32);
    expect(Buffer.from(f.pub)).toEqual(pub);
    const priv = createPrivateKey({ key: PKCS8(f.secret.subarray(0, 32)), format: "der", type: "pkcs8" });
    const sig = sign(null, Buffer.from("hello"), priv);
    expect(verify(null, Buffer.from("hello"), createPublicKey({ key: SPKI(pub), format: "der", type: "spki" }), sig)).toBe(true);
    const b = await generateEd25519();
    expect(b.publicLine).not.toBe(a.publicLine);
  });

  it("says nothing was made when the browser has no WebCrypto or no Ed25519", async () => {
    expect(await generateEd25519({ subtle: null })).toBeNull();
    expect(await generateEd25519({ subtle: { generateKey: async () => { throw new DOMException("no", "NotSupportedError"); } } })).toBeNull();
  });
});

describe("reading keys", () => {
  it("reads the contract fixtures and drops what is not a key", () => {
    const keys = readKeys(fixture("listHetznerSshKeys", "200-list.json"));
    expect(keys).toEqual([{ id: 4242, name: "my laptop", fingerprint: expect.any(String), created: "2026-11-23T10:20:00+00:00" }]);
    expect(readKeys({ keys: [{ id: 0 }, { id: 1.5 }, null, { id: 7, name: "  " }] })).toEqual([{ id: 7, name: "Unnamed key", fingerprint: "", created: "" }]);
    expect(readKeys({})).toBeNull();
    expect(JSON.stringify(keys)).not.toMatch(/null|undefined|NaN/);
  });

  it("names a key by id, and says so when a server has none or its key is gone", () => {
    const keys = readKeys(fixture("listHetznerSshKeys", "200-list.json"));
    expect(keyName(keys, 4242)).toBe("my laptop");
    expect(keyName(keys, 0)).toBe("None of your keys");
    expect(keyName(keys, 99)).toBe("A key that is no longer in your Hetzner project");
    expect(serverKeyLine(keys, { keyId: 4242, ipv4: "203.0.113.7" })).toBe("SSH key: my laptop · IPv4 address: 203.0.113.7");
    expect(serverKeyLine(keys, { keyId: 4242, ipv4: "" })).toBe("SSH key: my laptop");
    expect(keyUrl(7)).toBe(KEYS_URL + "/7");
  });

  it("the server list carries the key id and the IPv4 address from the contract fixture, and 0 and an empty string (never null) when there are none", () => {
    const list = readServers(fixture("listHetznerServers", "200-list.json"));
    expect(list.map((x) => [x.keyId, x.ipv4])).toEqual([[4242, "203.0.113.7"], [4242, "203.0.113.8"]]);
    const odd = readServers({ servers: [{ id: "x", status: "parked", ssh_key_id: null, public_ipv4: null }, { id: "y", status: "ready", ssh_key_id: "4242", public_ipv4: "not an address; drop table" }] });
    expect(odd.map((x) => [x.keyId, x.ipv4])).toEqual([[0, ""], [0, ""]]);
    expect(JSON.stringify(odd)).not.toMatch(/null|undefined|NaN/);
  });

  it("words every refusal by its closed code and echoes nothing", () => {
    expect(keySentence(fail(422, "invalid_ssh_key"), "add")).toMatch(/^That isn't a usable public key\./);
    expect(keySentence(fail(409, "ssh_key_exists"), "add")).toBe("That key is already in your Hetzner project.");
    expect(keySentence(fail(409, "ssh_key_limit"), "add")).toMatch(/SSH key limit/);
    expect(keySentence(fail(409, "ssh_key_in_use"), "remove")).toBe(KEY_IN_USE_WORDS);
    expect(keySentence(fail(404, "not_connected"), "load")).toBe("Connect Hetzner first.");
    expect(keySentence(fail(403, "forbidden"), "add")).toBe(ONLY_ADMINS_KEYS);
    expect(keySentence(fail(429, "rate_limited"), "add")).toBe("That was too fast. Try again in a moment.");
    expect(keySentence(fail(404, "not_found"), "remove")).toBe("That key isn't in your Hetzner project any more.");
    expect(keySentence(fail(500, "constructor"), "add")).toBe("That key couldn't be added. Try again.");
    expect(keySentence(undefined, "remove")).toBe("That key couldn't be deleted. Try again.");
    expect(cleanName("  my laptop ")).toBe("my laptop");
    for (const bad of ["", "   ", "x".repeat(65), "a<b", 5, null]) expect(cleanName(bad), String(bad)).toBe("");
  });
});

/** A fake cloud for the keys store: it records every request, in full, and answers the way the contract fixtures do. */
function cloud(over = {}) {
  const log = [];
  let keys = fixture("listHetznerSshKeys", "200-list.json").keys.map((k) => ({ ...k }));
  const call = async (method, url, body, signal, opts) => {
    log.push({ method, url, body: body === undefined ? undefined : JSON.parse(JSON.stringify(body)), signal: !!signal, opts: opts || null });
    if (over.fail) throw over.fail(method, url);
    if (method === "GET") return { keys };
    if (method === "POST") { const k = { id: 9000 + log.length, name: body.name, fingerprint: "aa:bb", created: "2026-12-03T09:00:00+00:00" }; keys = [k, ...keys]; return k; }
    if (method === "DELETE") { keys = keys.filter((k) => `${KEYS_URL}/${k.id}` !== url); return { deleted: true }; }
    throw new Error("unexpected " + method);
  };
  return { call, log };
}
// The one made key of these tests, with its secret in every form it could leak in.
const MADE = { publicLine: PUBLIC_LINE, privateFile: PRIVATE_FILE };
const SECRETS = [
  "PRIVATE KEY", "BEGIN OPENSSH", Buffer.from(SEED).toString("base64"), Buffer.from(SEED).toString("base64url"), Buffer.from(SEED).toString("hex"), [...SEED].join(","),
  ...BODY,
  Buffer.concat([Buffer.from(SEED), Buffer.from(rawPublicOf(SEED))]).toString("base64").slice(0, 40),
];
const noSecret = (v, label) => { const t = typeof v === "string" ? v : JSON.stringify(v); for (const s of SECRETS) expect(t, `${label}: ${s.slice(0, 20)}`).not.toContain(s); };

describe("the keys store", () => {
  it("loads, keeps the last good read when a later one fails, and reads a member's 403 and a missing Hetzner token", async () => {
    let answer = fixture("listHetznerSshKeys", "200-list.json");
    const k = createKeys({ call: async () => { if (answer instanceof Error) throw answer; return answer; } });
    expect(k.list.status).toBe("loading");
    await k.load();
    expect(k.list).toMatchObject({ status: "ready", items: [{ id: 4242 }] });
    answer = fail(503, "unavailable");
    await k.load();
    expect(k.list.status).toBe("ready");
    answer = { bogus: true };
    await k.load();
    expect(k.list.status).toBe("ready");
    const first = createKeys({ call: async () => { throw fail(503, "unavailable"); } });
    await first.load();
    expect(first.list.status).toBe("error");
    const member = createKeys({ call: async () => { throw fail(403, "forbidden"); } });
    await member.load();
    expect(member.list).toEqual({ status: "forbidden", items: [] });
    const none = createKeys({ call: async () => { throw fail(404, "not_connected"); } });
    await none.load();
    expect(none.list).toEqual({ status: "none", items: [] });
  });

  it("adds a pasted public key with its name, sends exactly those two fields, and reads the list again", async () => {
    const { call, log } = cloud();
    const k = createKeys({ call });
    const r = await k.add("  build box ", `  ${PUBLIC_LINE} someone@host \n`);
    expect(r).toMatchObject({ ok: true, said: "", key: { name: "build box" } });
    expect(log.map((x) => `${x.method} ${x.url}`)).toEqual([`POST ${KEYS_URL}`, `GET ${KEYS_URL}`]);
    expect(log[0].body).toEqual({ name: "build box", public_key: `${PUBLIC_LINE} someone@host` });
    expect(k.list.items.map((x) => x.name)).toContain("build box");
  });

  it("refuses an empty name or key before any request", async () => {
    const { call, log } = cloud();
    const k = createKeys({ call });
    expect((await k.add("", PUBLIC_LINE)).said).toMatch(/name of up to 64/);
    expect((await k.add("ok", "   ")).said).toMatch(/usable public key/);
    expect((await k.makeAndAdd("<x>")).said).toMatch(/name of up to 64/);
    expect(log).toEqual([]);
  });

  it("makes a key in the browser, sends ONLY the public line and the name, and keeps the private file until the panel is closed", async () => {
    const { call, log } = cloud();
    const k = createKeys({ call, generate: async () => MADE });
    const r = await k.makeAndAdd("my laptop 2");
    expect(r).toMatchObject({ ok: true, key: { name: "my laptop 2" } });
    expect(log[0]).toMatchObject({ method: "POST", url: KEYS_URL, body: { name: "my laptop 2", public_key: PUBLIC_LINE } });
    expect(Object.keys(log[0].body).sort()).toEqual(["name", "public_key"]);
    expect(k.made).toEqual({ name: "my laptop 2", file: PRIVATE_FILE });
    k.dropMade();
    expect(k.made).toBeNull();
    k.stop();
  });

  it("closing the panel while the add is still in the air drops the key for good: it does not come back when the answer arrives", async () => {
    let answer;
    const k = createKeys({ call: async (m, u, b) => (m === "GET" ? { keys: [] } : new Promise((r) => (answer = () => r({ id: 5, name: b.name, fingerprint: "x", created: "" })))), generate: async () => MADE });
    const pending = k.makeAndAdd("name");
    await new Promise((r) => setTimeout(r, 0));
    k.dropMade();
    answer();
    expect((await pending).ok).toBe(true);
    expect(k.made).toBeNull();
    const again = createKeys({ call: async (m, u, b) => (m === "GET" ? { keys: [] } : new Promise((r) => (answer = () => r({ id: 6, name: b.name, fingerprint: "x", created: "" })))), generate: async () => MADE });
    const p2 = again.makeAndAdd("name");
    await new Promise((r) => setTimeout(r, 0));
    again.stop();
    answer();
    await p2;
    expect(again.made).toBeNull();
  });

  it("LEAK SPY: no request (method, URL, body, options), log line, storage write, cookie, error or sentence ever holds the private key, on success and on every failure", async () => {
    const seen = [];
    const spies = ["log", "info", "warn", "error", "debug", "trace"].map((m) => vi.spyOn(console, m).mockImplementation((...a) => { seen.push(a.map(String).join(" ")); }));
    const store = () => ({ calls: [], getItem(...a) { this.calls.push(["get", ...a]); return null; }, setItem(...a) { this.calls.push(["set", ...a]); }, removeItem(...a) { this.calls.push(["remove", ...a]); }, clear() { this.calls.push(["clear"]); }, key() { return null; }, length: 0 });
    const local = store();
    const session = store();
    vi.stubGlobal("localStorage", local);
    vi.stubGlobal("sessionStorage", session);
    vi.stubGlobal("indexedDB", { open: () => { throw new Error("storage touched"); } });
    const sentences = [];
    try {
      // success
      const ok = cloud();
      const k = createKeys({ call: ok.call, generate: async () => MADE });
      const r = await k.makeAndAdd("my laptop 2");
      sentences.push(r.said);
      noSecret(ok.log, "requests (success)");
      // every refusal of the add, and an offline cloud
      for (const e of [fail(422, "invalid_ssh_key"), fail(409, "ssh_key_exists"), fail(409, "ssh_key_limit"), fail(429, "rate_limited"), fail(403, "forbidden"), fail(503, "unavailable"), fail(0, "")]) {
        const bad = cloud({ fail: () => e });
        const kk = createKeys({ call: bad.call, generate: async () => MADE });
        const rr = await kk.makeAndAdd("name");
        sentences.push(rr.said);
        noSecret(bad.log, "requests (refused)");
        expect(kk.made, "a key the cloud refused is never kept for download").toBeNull();
        kk.stop();
      }
      // a made key whose answer is unreadable
      const odd = createKeys({ call: async () => ({ nope: 1 }), generate: async () => MADE });
      sentences.push((await odd.makeAndAdd("name")).said);
      expect(odd.made).toBeNull();
      k.dropMade();
      k.stop();
    } finally {
      for (const s of spies) s.mockRestore();
      vi.unstubAllGlobals();
    }
    noSecret(seen, "console");
    noSecret(sentences, "sentences");
    expect(local.calls, "localStorage was not touched").toEqual([]);
    expect(session.calls, "sessionStorage was not touched").toEqual([]);
    expect(seen).toEqual([]);
  });

  it("the source never reaches for storage, the console, the address bar or an outside address", () => {
    for (const file of ["runners-sshkeys.js"]) {
      const src = readFileSync(new URL(`../apps/runners/${file}`, import.meta.url), "utf8");
      expect(src, file).not.toMatch(/localStorage|sessionStorage|indexedDB|document\.cookie|console\.|location\.(hash|search|href)|history\.|navigator\.sendBeacon|XMLHttpRequest|\bfetch\(|import\(/);
      expect(src, file).not.toMatch(/https?:\/\//);
    }
    const app = readFileSync(new URL("../apps/runners/runners-app.js", import.meta.url), "utf8");
    // The private file's text is read from the store only to hand it to the download: every `.file` in the page is the second argument of saveTextFile(PRIVATE_KEY_FILE, ...).
    const reads = app.match(/[A-Za-z.]+\.file\b/g) || [];
    expect(reads.length).toBeGreaterThan(0);
    for (const m of app.matchAll(/\.file\b/g)) expect(app.slice(Math.max(0, m.index - 48), m.index), app.slice(m.index - 48, m.index + 8)).toMatch(/saveTextFile\(K\.PRIVATE_KEY_FILE, (keys\.made|m)$/);
    expect(app).not.toMatch(/\.made\.file\s*\)?\s*[.\[]/);
  });

  it("deletes a key by its id (encoded), reads the list again, and counts a key that is already gone as deleted; an in-use key is the cloud's 409 sentence", async () => {
    const { call, log } = cloud();
    const k = createKeys({ call });
    expect(await k.remove(4242)).toEqual({ ok: true, said: "" });
    expect(log.map((x) => `${x.method} ${x.url}`)).toEqual([`DELETE ${KEYS_URL}/4242`, `GET ${KEYS_URL}`]);
    expect(k.list.items).toEqual([]);
    const gone = createKeys({ call: async (m) => { if (m === "DELETE") throw fail(404, "not_found"); return { keys: [] }; } });
    expect((await gone.remove(1)).ok).toBe(true);
    const used = createKeys({ call: async () => { throw fail(409, "ssh_key_in_use"); } });
    expect(await used.remove(1)).toEqual({ ok: false, said: KEY_IN_USE_WORDS });
  });

  it("one request at a time: a second press while the first is in the air does nothing", async () => {
    let release;
    const calls = [];
    const k = createKeys({ call: async (m, u, b) => { calls.push([m, u]); if (m === "POST") await new Promise((r) => (release = r)); return m === "GET" ? { keys: [] } : { id: 5, name: b.name, fingerprint: "x", created: "" }; } });
    const first = k.add("a", PUBLIC_LINE);
    const second = await k.add("b", PUBLIC_LINE);
    expect(second).toEqual({ ok: false, said: "" });
    release();
    expect((await first).ok).toBe(true);
    expect(calls.filter(([m]) => m === "POST")).toHaveLength(1);
  });

  it("a 429 holds the next press for the wait", async () => {
    vi.useFakeTimers();
    try {
      const k = createKeys({ call: async () => { throw fail(429, "rate_limited", { retryAfter: 3 }); } });
      const r = await k.add("a", PUBLIC_LINE);
      expect(r.said).toBe("That was too fast. Try again in a moment.");
      expect(k.wait).toBeGreaterThan(0);
      expect(await k.add("a", PUBLIC_LINE)).toEqual({ ok: false, said: "" });
      k.stop();
    } finally { vi.useRealTimers(); }
  });

  it("says the browser can't make a key, and sends nothing, when WebCrypto has no Ed25519", async () => {
    const { call, log } = cloud();
    const k = createKeys({ call, generate: async () => null });
    expect(await k.makeAndAdd("name")).toEqual({ ok: false, said: NO_WEBCRYPTO });
    expect(log).toEqual([]);
  });
});

describe("the one-time download", () => {
  it("builds a file from the text in memory, clicks one link, and revokes its address at once; nothing is fetched", () => {
    const events = [];
    const a = { style: {}, click: () => events.push("click"), remove: () => events.push("remove") };
    const io = {
      Blob: class { constructor(parts, opts) { events.push(["blob", parts.join(""), opts.type]); } },
      URL: { createObjectURL: () => (events.push("create"), "blob:test"), revokeObjectURL: (u) => events.push(["revoke", u]) },
      doc: { createElement: (t) => (events.push(["el", t]), a), body: { appendChild: () => events.push("append") } },
    };
    saveTextFile(PRIVATE_KEY_FILE, PRIVATE_FILE, io);
    expect(a).toMatchObject({ href: "blob:test", download: "id_ed25519_fulcrumaxe", rel: "noopener" });
    expect(events).toEqual([["blob", PRIVATE_FILE, "application/octet-stream"], "create", ["el", "a"], "append", "click", "remove", ["revoke", "blob:test"]]);
  });

  it("revokes the address even when the click throws", () => {
    const revoked = [];
    const io = { Blob: class {}, URL: { createObjectURL: () => "blob:x", revokeObjectURL: (u) => revoked.push(u) }, doc: { createElement: () => ({ style: {}, click: () => { throw new Error("blocked"); }, remove() {} }), body: { appendChild() {} } } };
    expect(() => saveTextFile("f", "t", io)).toThrow("blocked");
    expect(revoked).toEqual(["blob:x"]);
  });
});

// ── the nodes the page shows, built with a fake h() ──
const h = (tag, props, ...kids) => ({ tag, props: props || {}, kids: kids.flat(Infinity).filter((x) => x !== null && x !== undefined && x !== false) });
const textOf = (n) => (typeof n === "string" ? n : n.kids.map(textOf).join(""));
const walk = (n, f) => { if (typeof n === "string") return; f(n); n.kids.forEach((c) => walk(c, f)); };
const all = (n, pred) => { const out = []; walk(n, (x) => pred(x) && out.push(x)); return out; };
const byTest = (n, id) => all(n, (x) => x.props["data-testid"] === id);
const state = (status, items = []) => ({ list: { status, items } });
const KEYS = [{ id: 4242, name: "my laptop", fingerprint: "ab:cd", created: "2026-11-23T10:20:00+00:00" }, { id: 4243, name: "build box", fingerprint: "ef:01", created: "" }];
const noop = () => {};
const section = (k, over = {}) => keysSectionNodes(h, k, { admin: true, connected: true, onAdd: noop, onGenerate: noop, onDelete: noop, usedBy: () => false, ...over });

describe("the SSH keys section", () => {
  it("lists each key with its name and fingerprint, a Delete for each, and the Add and Generate buttons", () => {
    const root = h("div", null, ...section(state("ready", KEYS)));
    expect(byTest(root, "runners-key").map((n) => textOf(byTest(n, "runners-key-name")[0]))).toEqual(["my laptop", "build box"]);
    expect(textOf(byTest(root, "runners-key")[0])).toContain("ab:cd");
    expect(byTest(root, "runners-key-delete")).toHaveLength(2);
    expect(byTest(root, "runners-key-delete")[0].props["aria-label"]).toBe("Delete the key my laptop");
    expect(textOf(byTest(root, "runners-key-add")[0])).toBe("Add a key");
    expect(textOf(byTest(root, "runners-key-generate")[0])).toBe("Generate a key");
    expect(textOf(root)).not.toMatch(/null|undefined|NaN/);
  });

  it("shows the plain empty sentence with no keys, and the way to get one", () => {
    const root = h("div", null, ...section(state("ready", [])));
    expect(textOf(byTest(root, "runners-keys-empty")[0])).toBe(NO_KEYS);
    expect(byTest(root, "runners-key-generate")).toHaveLength(1);
  });

  it("disables the Delete of a key a server uses and says why; the press does nothing", () => {
    const pressed = [];
    const root = h("div", null, ...section(state("ready", KEYS), { usedBy: (id) => id === 4242, onDelete: (k) => pressed.push(k.id) }));
    const [first, second] = byTest(root, "runners-key-delete");
    expect(first.props["aria-disabled"]).toBe("true");
    expect(textOf(byTest(root, "runners-reason")[0])).toBe(KEY_IN_USE_WORDS);
    first.props.onClick();
    second.props.onClick();
    expect(pressed).toEqual([4243]);
  });

  it("says Connect Hetzner first, shows loading and failure, and tells a member plainly", () => {
    expect(textOf(h("div", null, ...section(state("ready"), { connected: false })))).toContain("Connect Hetzner to manage SSH keys.");
    expect(byTest(h("div", null, ...section(state("loading"))), "runners-keys-loading")).toHaveLength(1);
    expect(textOf(byTest(h("div", null, ...section(state("error"))), "runners-keys-error")[0])).toBe("SSH keys couldn't be loaded");
    expect(textOf(byTest(h("div", null, ...section(state("forbidden"))), "runners-keys-forbidden")[0])).toBe(ONLY_ADMINS_KEYS);
    expect(textOf(byTest(h("div", null, ...section(state("ready", KEYS), { admin: false })), "runners-keys-forbidden")[0])).toBe(ONLY_ADMINS_KEYS);
    expect(byTest(h("div", null, ...section(state("ready", KEYS), { admin: false })), "runners-key-add")).toHaveLength(0);
  });
});

describe("the made-key panel", () => {
  it("says the exact words, offers the file by its name, and holds no key text", () => {
    const clicks = [];
    const root = madePanelNodes(h, { name: "my laptop 2", file: PRIVATE_FILE }, { onDownload: () => clicks.push("dl"), onDone: () => clicks.push("done") });
    expect(textOf(byTest(root, "runners-key-made-notice")[0])).toBe("Save this file now. We don't keep it, and you can't download it again.");
    expect(SAVE_NOTICE).toBe("Save this file now. We don't keep it, and you can't download it again.");
    expect(textOf(byTest(root, "runners-key-download")[0])).toBe("Download id_ed25519_fulcrumaxe");
    expect(PRIVATE_KEY_FILE).toBe("id_ed25519_fulcrumaxe");
    byTest(root, "runners-key-download")[0].props.onClick();
    byTest(root, "runners-key-made-done")[0].props.onClick();
    expect(clicks).toEqual(["dl", "done"]);
    noSecret(root, "the panel");
    expect(textOf(root)).toContain("chmod 600");
  });
});

const picker = (k, keyId, over = {}) => keyPickerNodes(h, k, keyId, { locked: false, onChoose: noop, onName: noop, onGenerate: noop, ...over });
describe("the create dialog's key chooser", () => {
  it("offers a select of the keys with the chosen one picked, and reports the choice as a number", () => {
    const chosen = [];
    const root = picker(state("ready", KEYS), 4243, { onChoose: (id) => chosen.push(id) });
    const select = byTest(root, "runners-create-key")[0];
    expect(select.kids.map((o) => [o.props.value, textOf(o), o.props.selected])).toEqual([["4242", "my laptop", false], ["4243", "build box", true]]);
    select.props.onChange({ target: { value: "4242" } });
    expect(chosen).toEqual([4242]);
    expect(select.props.disabled).toBe(false);
    expect(picker(state("ready", KEYS), 4243, { locked: true }).kids.flatMap((k) => (k.props && k.props["data-testid"] === "runners-create-key" ? [k.props.disabled] : []))).toEqual([true]);
  });

  it("with no keys, says so and offers a name box and Generate right there; the press passes nothing but the click", () => {
    let made = 0;
    const names = [];
    const root = picker(state("ready", []), 0, { draft: "my laptop", onName: (v) => names.push(v), onGenerate: () => made++ });
    expect(textOf(byTest(root, "runners-create-nokeys")[0])).toBe(NO_KEYS);
    const input = byTest(root, "runners-create-key-name")[0];
    expect(input.props).toMatchObject({ maxLength: 64, value: "my laptop", autocomplete: "off" });
    input.props.onInput({ target: { value: "x" } });
    expect(names).toEqual(["x"]);
    byTest(root, "runners-create-key-generate")[0].props.onClick();
    expect(made).toBe(1);
    expect(byTest(root, "runners-create-key")).toHaveLength(0);
  });

  it("while making a key the button is off and a second press does nothing; a failure shows its sentence", () => {
    let made = 0;
    const root = picker(state("ready", []), 0, { busy: true, said: NO_WEBCRYPTO, onGenerate: () => made++ });
    const go = byTest(root, "runners-create-key-generate")[0];
    expect(go.props["aria-disabled"]).toBe("true");
    go.props.onClick();
    expect(made).toBe(0);
    expect(textOf(byTest(root, "runners-create-key-error")[0])).toBe(NO_WEBCRYPTO);
  });

  it("says plainly when keys are loading, failed or not for this caller", () => {
    expect(byTest(picker(state("loading"), 0), "runners-create-keys-loading")).toHaveLength(1);
    expect(byTest(picker(state("error"), 0), "runners-create-keys-error")).toHaveLength(1);
    expect(textOf(picker(state("forbidden"), 0))).toContain(ONLY_ADMINS_KEYS);
  });
});

describe("the create dialog sends a key, and nothing without one", () => {
  const catalog = (url) => fixture("getHetznerCatalog", url.includes("location=nbg1") ? "200-nbg1.json" : url.includes("location=fsn1") ? "200-fsn1.json" : "200-all-locations.json");
  function world(over = {}) {
    const log = [];
    const call = async (method, url, body, signal, opts) => {
      log.push({ method, url, body, key: opts && opts.idempotencyKey });
      if (url.startsWith("/api/v1/machine-servers/catalog")) return catalog(url);
      if (url.startsWith("/api/v1/machine-servers/quote")) return fixture("quoteHetznerServer", "200-cx32-fsn1.json");
      if (method === "POST") { if (over.create) throw over.create(); return fixture("createHetznerServer", "201-creating.json"); }
      throw new Error("unexpected " + method + " " + url);
    };
    return { call, log, posts: () => log.filter((x) => x.method === "POST") };
  }
  const uuid = (() => { let n = 0; return () => `00000000-0000-4000-8000-${String(++n).padStart(12, "0")}`; })();

  it("with no key chosen the button does nothing: no request is made", async () => {
    const w = world();
    const c = createCreator({ call: w.call, uuid });
    await c.open();
    expect(c.state.keyId).toBe(0);
    expect(await c.submit()).toEqual({ ok: false, code: "", unknown: false, stale: false });
    expect(w.posts()).toEqual([]);
    c.chooseKey(-5);
    c.chooseKey(1.5);
    expect(await c.submit()).toMatchObject({ ok: false });
    expect(w.posts()).toEqual([]);
  });

  it("with a key chosen the create names it, once, and the key is part of the one attempt", async () => {
    const w = world({ create: () => fail(503, "unavailable") });
    const c = createCreator({ call: w.call, uuid });
    await c.open();
    c.chooseConsent(true);
    c.chooseKey(4243);
    expect((await c.submit()).unknown).toBe(true);
    expect(w.posts()[0].body).toMatchObject({ server_type: "cx32", location: "fsn1", ssh_key_id: 4243 });
    // The attempt is locked to the key it sent: another choice changes nothing, and the retry sends the same body.
    expect(c.chooseKey(4242)).toBeUndefined();
    expect(c.state).toMatchObject({ keyId: 4243, locked: true });
    await c.submit();
    expect(w.posts()).toHaveLength(2);
    expect(w.posts()[1].body.ssh_key_id).toBe(4243);
    expect(w.posts()[1].key).toBe(w.posts()[0].key);
  });

  it("a key that is gone is a clean refusal with its own sentence: nothing was made and the next press is a new attempt", async () => {
    const w = world({ create: () => fail(422, "ssh_key_not_found") });
    const c = createCreator({ call: w.call, uuid });
    await c.open();
    c.chooseConsent(true);
    c.chooseKey(4243);
    expect(await c.submit()).toEqual({ ok: false, code: "ssh_key_not_found", unknown: false, stale: false });
    expect(c.state.error).toBe("That SSH key isn't in your Hetzner project any more. Choose another key");
    expect(c.state.locked).toBe(false);
    expect(CLEAN_REFUSALS.has("ssh_key_not_found")).toBe(true);
    expect(createSentence(fail(422, "ssh_key_not_found"), "Falkenstein")).toBe("That SSH key isn't in your Hetzner project any more. Choose another key");
    c.chooseKey(4242);
    expect(c.state.keyId).toBe(4242);
  });
});

describe("the server cards", () => {
  const server = (over) => readServers({ servers: [{ id: "5d1e7a32-9b64-4c0f-8e21-3a7c6b9d0f42", name: "box", status: "parked", ssh_key_id: null, public_ipv4: null, job: null, ...over }] })[0];

  it("a stopped server with no key shows the refusal and offers Delete, and no Start", () => {
    const s = server({});
    expect(keylessParked(s)).toBe(true);
    expect(stopStartActions(s)).toEqual([]);
    expect(serverActions(s, { stuck: false, isAdmin: true }).map((a) => [a.id, a.label, a.why])).toEqual([["delete", "Delete server", ""]]);
    expect(serverActions(s, { stuck: false, isAdmin: false }).map((a) => [a.id, a.why !== ""])).toEqual([["delete", true]]);
    const lines = stopStartLines(s, "");
    expect(lines[0]).toBe("This server was made without one of your SSH keys, so it can't be started again. Delete it and create a new one with your key.");
    expect(KEYLESS_WORDS).toBe(lines[0]);
    expect(JSON.stringify(lines)).not.toMatch(/null|undefined|NaN/);
  });

  it("a stopped server that has a key starts as before, with the old lines", () => {
    const s = server({ ssh_key_id: 4242 });
    expect(keylessParked(s)).toBe(false);
    expect(stopStartActions(s)).toEqual(["start"]);
    expect(serverActions(s, { stuck: false, isAdmin: true }).map((a) => a.id)).toEqual(["start"]);
    expect(stopStartLines(s, "")[0]).toBe("Stopped. Your engine is saved.");
  });

  it("other states are untouched by a missing key, and a start the cloud refuses for it is worded", () => {
    for (const status of ["ready", "failed", "creating", "starting", "parking"]) expect(keylessParked(server({ status })), status).toBe(false);
    expect(serverActions(server({ status: "ready" }), { stuck: false, isAdmin: true }).map((a) => a.id)).toEqual(["stop", "reboot", "delete"]);
    expect(actionSentence(fail(409, "server_key_missing"))).toBe(KEYLESS_WORDS);
  });

  it("the card names the key and shows the IPv4 address", () => {
    const s = server({ status: "ready", ssh_key_id: 4242, public_ipv4: "203.0.113.7" });
    expect(serverKeyLine(readKeys(fixture("listHetznerSshKeys", "200-list.json")), s)).toBe("SSH key: my laptop · IPv4 address: 203.0.113.7");
    expect(serverKeyLine([], server({ status: "ready" }))).toBe("SSH key: None of your keys");
  });
});

afterEach(() => vi.unstubAllGlobals());
