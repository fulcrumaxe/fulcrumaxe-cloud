// apps/workspace/test/wallpaper-gen.test.mjs
//
// The generated-wallpaper rules and words (shell/core/wallpaper-gen.js): the built-ins are unchanged, a `gen:<uuid>` resolves, a wallpaper that
// is gone never leaves the desktop unstyled, undo swaps, and every server answer maps to fixed words that carry no code, null or undefined.
// The dialog itself and the pixel checks run in e2e/wallpaper-gen.spec.ts against the built page.

import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import {
  DEFAULT_WALLPAPER, WORDS, afterApply, afterGone, afterUndo, dateLabel, deleteWallpaper, failureWords, focusAfterDelete, generate,
  genWallpaper, imageUrl, isGenId, labelFor, loadLibrary,
} from "../shell/core/wallpaper-gen.js";

// The built-in table, read from the desktop's own source (the desktop module needs a page to load).
const DESKTOP_SRC = readFileSync(new URL("../shell/core/desktop.js", import.meta.url), "utf8");
const TABLE = /const WALLPAPERS = \[([\s\S]*?)\n  \];/.exec(DESKTOP_SRC)[1];
const BUILTIN_WALLPAPERS = [...TABLE.matchAll(/\{ id: '([^']+)',\s*label: '([^']+)'/g)].map((m) => ({ id: m[1], label: m[2] }));

const A = "gen:11111111-1111-4111-8111-111111111111";
const B = "gen:22222222-2222-4222-8222-222222222222";

describe("the wallpaper kinds (criterion 1)", () => {
  it("keeps exactly the 4 built-ins, in order", () => {
    expect(BUILTIN_WALLPAPERS.map((w) => w.id)).toEqual(["matrix", "solid", "grid", "circuit"]);
    expect(BUILTIN_WALLPAPERS.map((w) => w.label)).toEqual(["Matrix Rain", "Solid Dark", "Dot Grid", "Circuit"]);
    expect(DEFAULT_WALLPAPER).toBe("matrix");
  });

  it("resolves gen:<uuid> to an image wallpaper on the account's image route, and nothing else", () => {
    expect(genWallpaper(A, "a misty lake")).toEqual({ id: A, type: "image", label: "a misty lake", url: "/api/v1/account/wallpapers/11111111-1111-4111-8111-111111111111/image" });
    expect(isGenId(A)).toBe(true);
    for (const bad of ["gen:", "gen:../../x", "gen:11111111-1111-4111-8111-11111111111", "matrix", "", null, undefined, "gen:11111111-1111-4111-8111-111111111111/../x"]) {
      expect(isGenId(bad)).toBe(false);
      expect(genWallpaper(bad)).toBeNull();
    }
    expect(imageUrl("a b")).toBe("/api/v1/account/wallpapers/a%20b/image");
  });
});

describe("previous, undo and a missing image (criteria 1 and 5)", () => {
  it("records the previous one on every apply, and swaps on undo so the undo is undoable", () => {
    let st = { current: "matrix", previous: null };
    st = afterApply(st, A);
    expect(st).toEqual({ current: A, previous: "matrix" });
    st = afterApply(st, B);
    expect(st).toEqual({ current: B, previous: A });
    st = afterUndo(st);
    expect(st).toEqual({ current: A, previous: B });
    st = afterUndo(st);
    expect(st).toEqual({ current: B, previous: A });
    expect(afterUndo({ current: "matrix", previous: null })).toBeNull();
  });

  it("applying what is already active changes nothing", () => {
    expect(afterApply({ current: A, previous: "solid" }, A)).toEqual({ current: A, previous: "solid" });
  });

  it("a gone active wallpaper goes back to the previous one, else matrix, and is forgotten", () => {
    expect(afterGone({ current: B, previous: A }, B)).toEqual({ current: A, previous: null });
    expect(afterGone({ current: B, previous: null }, B)).toEqual({ current: "matrix", previous: null });
    expect(afterGone({ current: B, previous: B }, B)).toEqual({ current: "matrix", previous: null });
    expect(afterGone({ current: "solid", previous: A }, A)).toEqual({ current: "solid", previous: null });
    expect(afterGone({ current: "solid", previous: "grid" }, A)).toEqual({ current: "solid", previous: "grid" });
  });

  it("never yields an id that is not a known kind", () => {
    const known = (id) => BUILTIN_WALLPAPERS.some((w) => w.id === id) || isGenId(id);
    for (const st of [{ current: A, previous: B }, { current: B, previous: null }, { current: A, previous: A }]) {
      const out = afterGone(st, st.current);
      expect(known(out.current)).toBe(true);
    }
  });
});

describe("labels and dates (never null or undefined)", () => {
  it("cuts a prompt to 40 characters with an ellipsis and never splits a code point", () => {
    expect(labelFor("a quiet misty lake at dawn")).toBe("a quiet misty lake at dawn");
    const long = labelFor("x".repeat(100));
    expect(Array.from(long)).toHaveLength(40);
    expect(long.endsWith("…")).toBe(true);
    expect(Array.from(labelFor("\u{1F30A}".repeat(60)))).toHaveLength(40);
  });
  it("says Untitled wallpaper for anything empty", () => {
    for (const v of ["", "   ", "\n\t", null, undefined, 5]) expect(labelFor(v)).toBe("Untitled wallpaper");
  });
  it("gives an empty date for a bad value, not Invalid Date", () => {
    expect(dateLabel("2026-12-09T10:00:00.000Z")).toMatch(/2026/);
    for (const v of ["", "nope", null, undefined]) expect(dateLabel(v)).toBe("");
  });
});

describe("the words for every answer (criterion 3)", () => {
  const CODES = [
    [409, "needs_gateway_key", WORDS.noKey], [409, "key_rejected", WORDS.keyRejected], [409, "credits_exhausted", WORDS.credits],
    [502, "zdr_unavailable", WORDS.zdr], [502, "wallpaper_zdr_unconfirmed", WORDS.zdrUnconfirmed], [504, "wallpaper_timeout", WORDS.timeout], [422, "wallpaper_refused", WORDS.refused],
    [502, "wallpaper_image_invalid", WORDS.invalidImage], [500, "wallpaper_storage_failed", WORDS.storage], [409, "wallpaper_busy", WORDS.busy],
    [409, "wallpaper_library_full", WORDS.full], [409, "unpriced_model", WORDS.unpriced], [502, "wallpaper_failed", WORDS.failed],
    [502, "wallpaper_gateway_busy", WORDS.gatewayBusy], [502, "wallpaper_gateway_error", WORDS.gatewayError], [502, "wallpaper_gateway_rejected", WORDS.gatewayRejected],
    [502, "wallpaper_unreachable", WORDS.unreachable], [502, "wallpaper_bad_reply", WORDS.badReply],
    [502, "prompt_step_failed", WORDS.promptStep], [422, "invalid_prompt", WORDS.prompt],
  ];
  it.each(CODES)("%i %s says the fixed words", (status, code, words) => {
    expect(failureWords(status, code, null).text).toBe(words);
  });
  it("matches the sentences the server owns", () => {
    expect(WORDS.noKey).toBe("Connect an AI Gateway key in the Model Key app to generate wallpapers.");
    expect(WORDS.zdr).toBe("No provider can serve this with zero data retention right now, so nothing was sent. Try again later.");
    expect(WORDS.zdrUnconfirmed).toBe("The image was made but not kept, because zero data retention could not be confirmed for it. Your gateway key was charged for this attempt. Try again later.");
    expect(WORDS.zdrUnconfirmed).not.toContain("nothing was sent");
    expect(WORDS.promptStep).toBe("Could not come up with an idea just now. Type your own, or try again.");
    expect(WORDS.storage).toContain("Your gateway key was charged");
  });
  it("names the minutes from Retry-After, at least 1", () => {
    expect(failureWords(429, "rate_limited", "600").text).toBe("You have reached the wallpaper limit for now. Try again in 10 minutes.");
    expect(failureWords(429, "rate_limited", "61").text).toContain("in 2 minutes");
    expect(failureWords(429, "rate_limited", null).text).toContain("in 1 minutes");
    expect(failureWords(429, "rate_limited", "soon").text).toContain("in 1 minutes");
  });
  it("offers the Model Key button for a key problem, the library for a full one, and hides Surprise me for an unpriced model", () => {
    expect(failureWords(409, "needs_gateway_key").action).toBe("model-key");
    expect(failureWords(409, "key_rejected").action).toBe("model-key");
    expect(failureWords(409, "wallpaper_library_full").action).toBe("library");
    expect(failureWords(409, "unpriced_model").unpriced).toBe(true);
    expect(failureWords(409, "wallpaper_busy").unpriced).toBeUndefined();
  });
  it("falls back to the generic words for an unknown code, and never prints a code", () => {
    for (const [status, code] of [[500, "brand_new_code"], [418, ""], [403, "forbidden"], [503, undefined]]) {
      const out = failureWords(status, code, null).text;
      expect(out).toBe(WORDS.failed);
    }
    expect(failureWords(401, "unauthenticated").text).toBe(WORDS.signIn);
    for (const [, , words] of CODES) expect(words).not.toMatch(/undefined|null|[a-z]+_[a-z_]+/);
  });
});

describe("the calls", () => {
  const res = (status, body, headers = {}) => ({ ok: status >= 200 && status < 300, status, headers: { get: (k) => headers[k] ?? null }, json: async () => body });

  it("generate sends the prompt only in the body, with credentials, and never echoes server text", async () => {
    const fetchSpy = vi.fn(async () => res(201, { id: "11111111-1111-4111-8111-111111111111", prompt: "a lake", prompt_source: "typed" }));
    const out = await generate({ prompt: "a lake" }, fetchSpy);
    expect(out).toMatchObject({ ok: true, id: A, prompt: "a lake" });
    const [url, init] = fetchSpy.mock.calls[0];
    expect(url).toBe("/api/v1/account/wallpapers/generate");
    expect(init.credentials).toBe("include");
    expect(init.method).toBe("POST");
    expect(JSON.stringify(init.headers)).not.toContain("lake");
    expect(url).not.toContain("lake");
    expect(JSON.parse(init.body)).toEqual({ prompt: "a lake" });
  });

  it("generate turns a refusal into fixed words, a network failure into the network words", async () => {
    const refused = await generate({ prompt: "x" }, async () => res(409, { error: { code: "needs_gateway_key", message: "SECRET provider text", request_id: "r" } }));
    expect(refused).toEqual({ ok: false, text: WORDS.noKey, action: "model-key" });
    const limited = await generate({ prompt: "x" }, async () => res(429, { error: { code: "rate_limited", message: "m" } }, { "Retry-After": "300" }));
    expect(limited.text).toContain("in 5 minutes");
    const down = await generate({ prompt: "x" }, async () => { throw new TypeError("Failed to fetch"); });
    expect(down).toEqual({ ok: false, text: WORDS.network });
    const html = await generate({ prompt: "x" }, async () => ({ ok: false, status: 502, headers: { get: () => null }, json: async () => { throw new Error("not json"); } }));
    expect(html.text).toBe(WORDS.failed);
  });

  it("generate without an id in a 2xx is a failure, not a broken preview", async () => {
    const out = await generate({ prompt: "x" }, async () => res(201, {}));
    expect(out.ok).toBe(false);
    expect(out.text).toBe(WORDS.failed);
  });

  it("loadLibrary maps rows to labels and dates and drops anything without a real uuid", async () => {
    const body = { limit: 10, wallpapers: [
      { id: "11111111-1111-4111-8111-111111111111", label: "a quiet misty lake at dawn, soft light and mountains", created_at: "2026-12-09T10:00:00Z" },
      { id: "not-a-uuid", label: "x", created_at: "2026-12-09T10:00:00Z" },
      { id: "22222222-2222-4222-8222-222222222222", label: "", created_at: "garbage" },
    ] };
    const out = await loadLibrary(async () => res(200, body));
    expect(out.ok).toBe(true);
    expect(out.items.map((i) => i.id)).toEqual([A, B]);
    expect(Array.from(out.items[0].label).length).toBeLessThanOrEqual(40);
    expect(out.items[1]).toMatchObject({ label: "Untitled wallpaper", date: "" });
    expect(await loadLibrary(async () => res(500, {}))).toEqual({ ok: false });
    expect(await loadLibrary(async () => { throw new Error("x"); })).toEqual({ ok: false });
  });

  // As the server does (apps/web/lib/shell/csrf.ts): a mutation without the JSON content type is refused, whether or not it has a body.
  const server = (status, body) => async (_url, init = {}) => {
    const type = String((init.headers && init.headers["Content-Type"]) || "");
    if (!["GET", "HEAD"].includes(init.method || "GET") && !type.startsWith("application/json")) return res(403, { error: { code: "csrf_rejected" } });
    return res(status, body);
  };

  it("deleteWallpaper is accepted by a server that refuses a mutation without the JSON content type, and counts an already-missing image as gone", async () => {
    expect(await deleteWallpaper("u", server(204, null))).toBe(true);
    expect(await deleteWallpaper("u", server(404, {}))).toBe(true);
    expect(await deleteWallpaper("u", server(500, {}))).toBe(false);
    expect(await deleteWallpaper("u", async () => { throw new Error("x"); })).toBe(false);
  });

  it("deleteWallpaper aborts at exactly the given timeout, not before and not by some other means, when the server never answers", async () => {
    vi.useFakeTimers();
    try {
      let gotSignal = false;
      let aborted = false;
      const neverAnswers = (_url, init) => new Promise((_resolve, reject) => {
        gotSignal = !!init.signal;
        if (!init.signal) return; // left pending: a fake that never answers must never settle on its own
        init.signal.addEventListener("abort", () => { aborted = true; reject(new DOMException("aborted", "AbortError")); });
      });
      const settled = deleteWallpaper("u", neverAnswers, 1000);
      await vi.advanceTimersByTimeAsync(999);
      expect(gotSignal).toBe(true);
      expect(aborted).toBe(false); // one ms before the deadline: not yet
      await vi.advanceTimersByTimeAsync(1);
      expect(aborted).toBe(true); // the deadline itself: now
      expect(await settled).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("the library row's delete-confirm words (criterion 1)", () => {
  it("has the exact new sentences, alongside the unchanged failure sentence", () => {
    expect(WORDS.deleteConfirm).toBe("Delete for good?");
    expect(WORDS.deleteForGood).toBe("Delete for good");
    expect(WORDS.keep).toBe("Keep");
    expect(WORDS.deleting).toBe("Deleting...");
    expect(WORDS.deleted).toBe("Deleted.");
    expect(WORDS.deleteFailed).toBe("Could not delete that wallpaper. Try again.");
  });
});

describe("focusAfterDelete (criterion 9)", () => {
  it("returns the following row's id for a middle row", () => {
    expect(focusAfterDelete([A, B, "solid"], B)).toBe("solid");
  });
  it("returns the new last row's id when the last row is deleted", () => {
    expect(focusAfterDelete([A, B, "solid"], "solid")).toBe(B);
  });
  it("returns null when the only row is deleted", () => {
    expect(focusAfterDelete([A], A)).toBeNull();
  });
  it("returns null for an id that is not in the list", () => {
    expect(focusAfterDelete([A, B], "solid")).toBeNull();
  });
});
