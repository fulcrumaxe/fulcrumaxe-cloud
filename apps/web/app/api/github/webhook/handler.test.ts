import { createHmac } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import type { AppCredentialsSource, GithubWebhookDbDeps, HandleWebhookResult } from "@fx/github";
import { MAX_GITHUB_WEBHOOK_BODY_BYTES, defaultGithubWebhookDeps, githubWebhookHandler, type GithubWebhookHandlerDeps } from "./handler";
import { setPendingHooks } from "@fx/core/src/pendingWork";
import { setIntakeAllowlistForTests } from "../../../../lib/github/intakeTrust";

// The production deps build their pools with createPool; a pool that records its statements lets the wiring tests below see the SQL the marks run.
const recorded = vi.hoisted(() => ({ statements: [] as Array<{ sql: string; params: unknown[] }> }));
const siblingWake = vi.hoisted(() => ({ calls: [] as unknown[] }));
vi.mock("../../../../lib/siblingConflictWake", () => ({ wakeSiblingConflicts: async (_pool: unknown, event: unknown) => void siblingWake.calls.push(event) }));
vi.mock("@fx/db/src/pool", () => {
  const client = {
    query: async (sql: string, params: unknown[] = []) => {
      recorded.statements.push({ sql, params });
      return { rows: [], rowCount: /INSERT INTO repo_instruction_files/.test(sql) ? 1 : 0 };
    },
    release: () => undefined,
  };
  return { createPool: () => ({ connect: async () => client, query: client.query }) };
});

/**
 * Route-layer plumbing only: raw body threading, HMAC verification
 * (D#2 H13a body criterion 1), header extraction, unhandled-event
 * acknowledgment, and status/body passthrough. The real event-mapping,
 * tenant-resolution and database-write logic is @fx/github's own
 * (packages/github/test/eventMapper.test.ts and .pg.test.ts) -- this file
 * stays a thin translation test, matching
 * apps/web/app/api/stripe/webhook/handler.test.ts's own pattern of
 * injecting a fake `handle` rather than standing up a second Postgres
 * harness here.
 */
const SECRET = "test-github-webhook-secret";

function sign(body: string, secret: string = SECRET): string {
  return `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
}

// H13e-2: the delivery's target-id header picks the App; the existing tests run as the `team` App.
const TEAM_APP_ID = "111";

/** A source with only the `team` kind configured, as the deployment had before H13e. */
function teamOnlyCredentials(secret: string = SECRET): AppCredentialsSource {
  return (kind) => {
    if (kind !== "team") throw new Error("not_configured");
    return { appId: TEAM_APP_ID, privateKeyPem: "unused", webhookSecret: secret };
  };
}

function fakeDeps(overrides: Partial<GithubWebhookHandlerDeps> = {}): GithubWebhookHandlerDeps {
  return { appCredentials: teamOnlyCredentials(), appUserPool: {} as never, platformOpsPool: {} as never, hooks: {}, ...overrides };
}

function requestWithBody(
  body: string,
  opts: { signature?: string | null; event?: string | null; delivery?: string | null; extraHeaders?: Record<string, string> } = {},
): NextRequest {
  const headers = new Headers({ "x-github-hook-installation-target-id": TEAM_APP_ID, ...opts.extraHeaders });
  if (opts.signature !== null) headers.set("x-hub-signature-256", opts.signature ?? sign(body));
  if (opts.event !== null) headers.set("x-github-event", opts.event ?? "issues");
  if (opts.delivery !== null) headers.set("x-github-delivery", opts.delivery ?? "11111111-1111-1111-1111-111111111111");
  return new NextRequest("https://example.test/api/github/webhook", { method: "POST", headers, body });
}

function neverCalled(): ReturnType<typeof vi.fn> {
  return vi.fn(async (): Promise<HandleWebhookResult> => {
    throw new Error("must never be called for a rejected request");
  });
}

describe("POST /api/github/webhook", () => {
  it("verifies the HMAC and calls handle with the parsed event/payload/deliveryId", async () => {
    const body = JSON.stringify({ action: "opened", issue: { number: 1 } });
    const handle = vi.fn(async (_deps: GithubWebhookDbDeps, eventName, payload, deliveryId): Promise<HandleWebhookResult> => {
      expect(eventName).toBe("issues");
      expect(payload).toEqual(JSON.parse(body));
      expect(deliveryId).toBe("delivery-abc");
      return { handled: true, result: { applied: "skipped", reason: "test" } };
    });

    const req = requestWithBody(body, { signature: sign(body), event: "issues", delivery: "delivery-abc" });
    const res = await githubWebhookHandler(req, fakeDeps(), handle);

    expect(handle).toHaveBeenCalledTimes(1);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ handled: true, result: { applied: "skipped", reason: "test" } });
  });

  it("rejects a missing signature header with 401 BEFORE reading the body, and never calls handle", async () => {
    const handle = neverCalled();
    const res = await githubWebhookHandler(requestWithBody('{"action":"opened"}', { signature: null }), fakeDeps(), handle);
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: "missing_signature" });
    expect(handle).not.toHaveBeenCalled();
  });

  it("rejects a bad signature with 401 (body criterion 1) and never calls handle", async () => {
    const handle = neverCalled();
    const body = JSON.stringify({ action: "opened" });
    const req = requestWithBody(body, { signature: sign(body, "wrong-secret"), event: "issues", delivery: "d1" });
    const res = await githubWebhookHandler(req, fakeDeps(), handle);
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: "invalid_signature" });
    expect(handle).not.toHaveBeenCalled();
  });

  // D#483 S4-d: an outsider's issue would be written as a proposal, so a delivery that does not verify must reach nothing: not the handler, not the
  // database pools, not the permission lookup, not the repository read.
  it("S4-d: a forged, tampered or unsigned issues.opened is refused with 401 before the handler, the pools, the permission lookup or the repository read", async () => {
    const touched = vi.fn();
    const trap = new Proxy({}, { get: () => touched }) as never;
    const lookup = vi.fn(async () => null);
    const loop = vi.fn(async () => false);
    const deps = fakeDeps({ appUserPool: trap, platformOpsPool: trap, issueAuthorPermission: lookup, repoHasEngineLoop: loop });
    const handle = neverCalled();
    const body = JSON.stringify({ action: "opened", issue: { number: 9, title: "t", body: "b", user: { login: "stranger" }, author_association: "OWNER" }, installation: { id: 1 }, repository: { id: 2, full_name: "a/b" } });
    const tampered = body.replace('"number":9', '"number":10');
    expect(tampered).not.toBe(body);
    const attempts: Array<[string, NextRequest]> = [
      ["wrong secret", requestWithBody(body, { signature: sign(body, "an-attackers-secret"), event: "issues" })],
      ["signed, then altered", requestWithBody(tampered, { signature: sign(body), event: "issues" })],
      ["no digest prefix", requestWithBody(body, { signature: sign(body).replace("sha256=", ""), event: "issues" })],
      ["empty digest", requestWithBody(body, { signature: "sha256=", event: "issues" })],
      ["unsigned", requestWithBody(body, { signature: null, event: "issues" })],
    ];
    for (const [, req] of attempts) {
      const res = await githubWebhookHandler(req, deps, handle);
      expect(res.status).toBe(401);
    }
    expect(handle).not.toHaveBeenCalled();
    expect(touched).not.toHaveBeenCalled();
    expect(lookup).not.toHaveBeenCalled();
    expect(loop).not.toHaveBeenCalled();
  });

  // H2-5 (the one authorized assertion change): an unconfigured kind's webhooks now get a generic 401, not a 500.
  it("rejects when the webhook secret is not configured, with a generic 401 that doesn't name the secret, and never calls handle", async () => {
    const handle = neverCalled();
    const body = JSON.stringify({ action: "opened" });
    const req = requestWithBody(body, { signature: sign(body), event: "issues", delivery: "d1" });
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const logged = vi.spyOn(console, "warn").mockImplementation(() => {});
    const noApps: AppCredentialsSource = () => {
      throw new Error("not_configured");
    };
    const res = await githubWebhookHandler(req, fakeDeps({ appCredentials: noApps }), handle);
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: "invalid_signature" });
    expect(handle).not.toHaveBeenCalled();
    const output = JSON.stringify([...errors.mock.calls, ...logged.mock.calls]);
    expect(output).not.toContain("WEBHOOK_SECRET");
    expect(output).not.toContain(SECRET);
    errors.mockRestore();
    logged.mockRestore();
  });

  it("rejects missing X-GitHub-Event or X-GitHub-Delivery headers with 400, and never calls handle", async () => {
    const handle = neverCalled();
    const body = JSON.stringify({ action: "opened" });
    const noEvent = requestWithBody(body, { signature: sign(body), event: null, delivery: "d1" });
    expect((await githubWebhookHandler(noEvent, fakeDeps(), handle)).status).toBe(400);
    const noDelivery = requestWithBody(body, { signature: sign(body), event: "issues", delivery: null });
    expect((await githubWebhookHandler(noDelivery, fakeDeps(), handle)).status).toBe(400);
    expect(handle).not.toHaveBeenCalled();
  });

  it("rejects invalid JSON with 400, and never calls handle", async () => {
    const handle = neverCalled();
    const body = "{not json";
    const req = requestWithBody(body, { signature: sign(body), event: "issues", delivery: "d1" });
    expect((await githubWebhookHandler(req, fakeDeps(), handle)).status).toBe(400);
    expect(handle).not.toHaveBeenCalled();
  });

  it("acknowledges an out-of-scope event type (e.g. star) with 200 and never calls handle", async () => {
    const handle = neverCalled();
    const body = JSON.stringify({ action: "created" });
    const req = requestWithBody(body, { signature: sign(body), event: "star", delivery: "d1" });
    const res = await githubWebhookHandler(req, fakeDeps(), handle);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ handled: false, reason: "unhandled_event_type" });
    expect(handle).not.toHaveBeenCalled();
  });

  describe("per-App verification (H13e-2)", () => {
    const APPS = { team: "111", team_readonly: "222", sitekit: "333" } as const;
    const secretOf = (kind: keyof typeof APPS) => `secret-for-${kind}-`.padEnd(40, "x");
    const three: AppCredentialsSource = (kind) => {
      if (kind !== "team" && kind !== "team_readonly" && kind !== "sitekit") throw new Error("unknown");
      return { appId: APPS[kind], privateKeyPem: "unused", webhookSecret: secretOf(kind) };
    };
    const kinds = Object.keys(APPS) as (keyof typeof APPS)[];
    const body = JSON.stringify({ action: "opened" });

    for (const sender of kinds) {
      it(`accepts a delivery from ${sender} signed with its own secret and hands its kind to handle`, async () => {
        const handle = vi.fn(async (..._args: unknown[]): Promise<HandleWebhookResult> => ({ handled: false, reason: "x" }));
        const req = requestWithBody(body, {
          signature: sign(body, secretOf(sender)),
          extraHeaders: { "x-github-hook-installation-target-id": APPS[sender] },
        });
        const res = await githubWebhookHandler(req, fakeDeps({ appCredentials: three }), handle);
        expect(res.status).toBe(200);
        expect(handle.mock.calls[0]?.[4]).toBe(sender);
      });
      for (const claimed of kinds.filter((k) => k !== sender)) {
        it(`rejects a body signed by ${sender} that claims ${claimed}'s App id`, async () => {
          const handle = neverCalled();
          const req = requestWithBody(body, {
            signature: sign(body, secretOf(sender)),
            extraHeaders: { "x-github-hook-installation-target-id": APPS[claimed] },
          });
          const res = await githubWebhookHandler(req, fakeDeps({ appCredentials: three }), handle);
          expect(res.status).toBe(401);
          expect(handle).not.toHaveBeenCalled();
        });
      }
    }

    // Reading the body needs a reader on the stream, and an HMAC needs the body: an unlocked stream proves neither happened.
    it("401s a missing, unknown or non-decimal target id without reading the body or computing an HMAC", async () => {
      for (const id of [null, "999", "0111", "111.0", "abc"]) {
        const headers = new Headers({ "x-hub-signature-256": sign(body, secretOf("team")) });
        if (id !== null) headers.set("x-github-hook-installation-target-id", id);
        const req = new NextRequest("https://example.test/api/github/webhook", { method: "POST", headers, body });
        const res = await githubWebhookHandler(req, fakeDeps({ appCredentials: three }), neverCalled());
        expect(res.status, String(id)).toBe(401);
        expect(req.body?.locked, String(id)).toBe(false);
        expect(req.bodyUsed, String(id)).toBe(false);
      }
    });
  });

  describe("body-size cap", () => {
    it("rejects an oversized body with 413 via content-length, and never calls handle", async () => {
      const handle = neverCalled();
      const bigBody = "x".repeat(MAX_GITHUB_WEBHOOK_BODY_BYTES + 1);
      const req = requestWithBody(bigBody, {
        signature: sign(bigBody),
        event: "issues",
        delivery: "d1",
        extraHeaders: { "content-length": String(bigBody.length) },
      });
      expect((await githubWebhookHandler(req, fakeDeps(), handle)).status).toBe(413);
      expect(handle).not.toHaveBeenCalled();
    });

    it("rejects an oversized body even without a content-length header (streamed check)", async () => {
      const handle = neverCalled();
      const bigBody = "y".repeat(MAX_GITHUB_WEBHOOK_BODY_BYTES + 1);
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(bigBody));
          controller.close();
        },
      });
      const req = new NextRequest("https://example.test/api/github/webhook", {
        method: "POST",
        headers: {
          "x-github-hook-installation-target-id": TEAM_APP_ID,
          "x-hub-signature-256": sign(bigBody),
          "x-github-event": "issues",
          "x-github-delivery": "d1",
        },
        body: stream,
        // `duplex: "half"` is required by undici for a streamed body but is missing from Next's RequestInit type.
        duplex: "half",
        // eslint-disable-next-line @typescript-eslint/no-explicit-any -- see comment above
      } as any);
      expect((await githubWebhookHandler(req, fakeDeps(), handle)).status).toBe(413);
      expect(handle).not.toHaveBeenCalled();
    });
  });
});

// D#2 H17e: the installer record is written only for a VERIFIED installation delivery.
describe("installation deliveries record the installer (H17e)", () => {
  function recordingPool() {
    const queries: string[] = [];
    const client = {
      query: vi.fn(async (sql: string) => {
        queries.push(sql);
        return { rows: [{ installer_gh_user_id: "7001" }], rowCount: 1 };
      }),
      release: vi.fn(),
    };
    return { pool: { connect: async () => client } as never, queries };
  }
  const created = JSON.stringify({ action: "created", installation: { id: 42 }, sender: { id: 7001 } });
  const handle = () => vi.fn(async (): Promise<HandleWebhookResult> => ({ handled: false, reason: "inert_app_kind" }));

  it("a forged installation.created (bad signature) reaches neither the database nor handle", async () => {
    const { pool, queries } = recordingPool();
    const h = neverCalled();
    const req = requestWithBody(created, { signature: sign(created, "wrong-secret"), event: "installation" });
    const res = await githubWebhookHandler(req, fakeDeps({ platformOpsPool: pool }), h);
    expect(res.status).toBe(401);
    expect(queries).toEqual([]);
    expect(h).not.toHaveBeenCalled();
  });

  it("a delivery aimed at an unconfigured App (unknown target id) is refused and records nothing", async () => {
    const { pool, queries } = recordingPool();
    const req = requestWithBody(created, { event: "installation", extraHeaders: { "x-github-hook-installation-target-id": "999" } });
    expect((await githubWebhookHandler(req, fakeDeps({ platformOpsPool: pool }), neverCalled())).status).toBe(401);
    expect(queries).toEqual([]);
  });

  it("a verified installation.created records the installer, then still goes to handle", async () => {
    const { pool, queries } = recordingPool();
    const h = handle();
    const res = await githubWebhookHandler(requestWithBody(created, { event: "installation" }), fakeDeps({ platformOpsPool: pool }), h);
    expect(res.status).toBe(200);
    expect(queries.some((q) => q.includes("INSERT INTO installation_installers"))).toBe(true);
    expect(h).toHaveBeenCalledTimes(1);
  });

  it("other events never touch the installer record", async () => {
    const { pool, queries } = recordingPool();
    await githubWebhookHandler(requestWithBody(created, { event: "issues" }), fakeDeps({ platformOpsPool: pool }), handle());
    expect(queries).toEqual([]);
  });
});

// D#6 DB-IDLE R1: the reconciler runs on a slow slot grid unless marked, so a verified installation change marks it.
describe("installation deliveries mark the reconciler pending", () => {
  const created = JSON.stringify({ action: "created", installation: { id: 42 }, sender: { id: 7001 } });
  const handle = () => vi.fn(async (): Promise<HandleWebhookResult> => ({ handled: false, reason: "inert_app_kind" }));
  const pool = { connect: async () => ({ query: vi.fn(async () => ({ rows: [{ installer_gh_user_id: "7001" }], rowCount: 1 })), release: vi.fn() }) } as never;
  afterEach(() => setPendingHooks(null));

  function install() {
    const written = new Map<string, number>();
    const kept: Array<Promise<unknown>> = [];
    setPendingHooks({
      store: { get: async (k) => written.get(k) ?? null, set: async (k, v) => void written.set(k, v), delete: async (k) => void written.delete(k) },
      keepAlive: (p) => void kept.push(p),
    });
    return { written, settled: () => Promise.all(kept) };
  }

  it("a verified installation delivery sets the reconcile marker", async () => {
    const { written, settled } = install();
    await githubWebhookHandler(requestWithBody(created, { event: "installation" }), fakeDeps({ platformOpsPool: pool }), handle());
    await settled();
    expect(written.has("pending:reconcile")).toBe(true);
  });

  it("a forged delivery and other events set nothing", async () => {
    const { written, settled } = install();
    await githubWebhookHandler(requestWithBody(created, { signature: sign(created, "wrong-secret"), event: "installation" }), fakeDeps({ platformOpsPool: pool }), neverCalled());
    await githubWebhookHandler(requestWithBody(created, { event: "issues" }), fakeDeps({ platformOpsPool: pool }), handle());
    await settled();
    expect(written.size).toBe(0);
  });
});

// CRON-OBS-1: repositories added to an installation wake the reconciler like an installation change does.
describe("installation_repositories deliveries mark the reconciler pending", () => {
  const added = JSON.stringify({ action: "added", installation: { id: 42 }, sender: { id: 7001 }, repositories_added: [{ id: 5, name: "r", full_name: "o/r" }] });
  const removed = JSON.stringify({ action: "removed", installation: { id: 42 }, sender: { id: 7001 }, repositories_removed: [{ id: 5, name: "r", full_name: "o/r" }] });
  const handle = () => vi.fn(async (): Promise<HandleWebhookResult> => ({ handled: false, reason: "inert_app_kind" }));
  afterEach(() => setPendingHooks(null));

  function install() {
    const written = new Map<string, number>();
    const kept: Array<Promise<unknown>> = [];
    setPendingHooks({
      store: { get: async (k) => written.get(k) ?? null, set: async (k, v) => void written.set(k, v), delete: async (k) => void written.delete(k) },
      keepAlive: (p) => void kept.push(p),
    });
    return { written, settled: () => Promise.all(kept) };
  }

  it("a verified repositories-added delivery sets the reconcile marker and still reaches handle", async () => {
    const { written, settled } = install();
    const h = handle();
    await githubWebhookHandler(requestWithBody(added, { event: "installation_repositories" }), fakeDeps(), h);
    await settled();
    expect(written.has("pending:reconcile")).toBe(true);
    expect(h).toHaveBeenCalledTimes(1);
  });

  it("repositories-removed, a forged delivery and an unrelated event with the same body set nothing", async () => {
    const { written, settled } = install();
    await githubWebhookHandler(requestWithBody(removed, { event: "installation_repositories" }), fakeDeps(), handle());
    await githubWebhookHandler(requestWithBody(added, { signature: sign(added, "wrong-secret"), event: "installation_repositories" }), fakeDeps(), neverCalled());
    await githubWebhookHandler(requestWithBody(added, { event: "issues" }), fakeDeps(), handle());
    await settled();
    expect(written.size).toBe(0);
  });
});

// D#845 ON-13a4: a merged install pull request moves its setup to the finish phase; the reconciler is woken so the finish step runs on the next tick.
describe("a merged install pull request marks the reconciler pending", () => {
  const body = JSON.stringify({ action: "closed", installation: { id: 42 }, sender: { id: 7001 }, repository: { id: 5, name: "r", full_name: "o/r" } });
  const reply = (applied: string, outcome?: string) => vi.fn(async (): Promise<HandleWebhookResult> => ({ handled: true, result: { applied, ...(outcome === undefined ? {} : { outcome }) } as never }));
  afterEach(() => setPendingHooks(null));

  function install() {
    const written = new Map<string, number>();
    const kept: Array<Promise<unknown>> = [];
    setPendingHooks({
      store: { get: async (k) => written.get(k) ?? null, set: async (k, v) => void written.set(k, v), delete: async (k) => void written.delete(k) },
      keepAlive: (p) => void kept.push(p),
    });
    return { written, settled: () => Promise.all(kept) };
  }

  it("sets the marker when the delivery finished a setup, and for nothing else: not a close that failed or only recorded, not another applied kind", async () => {
    const hit = install();
    await githubWebhookHandler(requestWithBody(body, { event: "pull_request" }), fakeDeps(), reply("setup_install_pr_closed", "finished"));
    await hit.settled();
    expect(hit.written.has("pending:reconcile")).toBe(true);
    for (const [applied, outcome] of [["setup_install_pr_closed", "failed"], ["setup_install_pr_closed", "recorded"], ["skipped", undefined]] as const) {
      const miss = install();
      await githubWebhookHandler(requestWithBody(body, { event: "pull_request" }), fakeDeps(), reply(applied, outcome));
      await miss.settled();
      expect(miss.written.size, `${applied} ${outcome}`).toBe(0);
    }
  });

  // D#845 Ruling 122: the merge finishes the setup right after the delivery is answered; the marker above stays the backstop.
  it("finishes the setup right away when the delivery finished one, and for nothing else", async () => {
    const afterSetupFinished = vi.fn();
    const hit = install();
    await githubWebhookHandler(requestWithBody(body, { event: "pull_request" }), fakeDeps({ afterSetupFinished }), reply("setup_install_pr_closed", "finished"));
    await hit.settled();
    expect(afterSetupFinished).toHaveBeenCalledOnce();
    for (const [applied, outcome] of [["setup_install_pr_closed", "failed"], ["setup_install_pr_closed", "recorded"], ["engine_update_pr_closed", "finished"], ["skipped", undefined]] as const) {
      const miss = install();
      await githubWebhookHandler(requestWithBody(body, { event: "pull_request" }), fakeDeps({ afterSetupFinished }), reply(applied, outcome));
      await miss.settled();
    }
    expect(afterSetupFinished).toHaveBeenCalledOnce();
  });

  // Bug 54: the restart of a merged engine update is issued in the same request; the reconcile tick is the backstop.
  it("issues the restart right away, for the update's own account and repo, when the delivery merged an engine update, and for nothing else", async () => {
    const afterEngineUpdateMerged = vi.fn();
    const merged = vi.fn(async (): Promise<HandleWebhookResult> => ({ handled: true, result: { applied: "engine_update_pr_closed", outcome: "finished", accountId: "acct-1", repoId: "repo-1" } as never }));
    const hit = install();
    const res = await githubWebhookHandler(requestWithBody(body, { event: "pull_request" }), fakeDeps({ afterEngineUpdateMerged }), merged);
    await hit.settled();
    expect(res.status).toBe(200);
    expect(afterEngineUpdateMerged).toHaveBeenCalledOnce();
    expect(afterEngineUpdateMerged).toHaveBeenCalledWith("acct-1", "repo-1");
    // the tenant ids stay internal: the answer to the sender has neither key
    expect(await res.json()).toEqual({ handled: true, result: { applied: "engine_update_pr_closed", outcome: "finished" } });
    for (const [applied, outcome] of [["engine_update_pr_closed", "failed"], ["engine_update_pr_closed", "recorded"], ["setup_install_pr_closed", "finished"], ["skipped", undefined]] as const) {
      const miss = install();
      await githubWebhookHandler(requestWithBody(body, { event: "pull_request" }), fakeDeps({ afterEngineUpdateMerged }), reply(applied, outcome));
      await miss.settled();
    }
    expect(afterEngineUpdateMerged).toHaveBeenCalledOnce();
  });

  it("answers 200 and still marks the reconciler when issuing the restart throws (the tick finds it due)", async () => {
    const afterEngineUpdateMerged = vi.fn(() => { throw new Error("issuer down"); });
    const merged = vi.fn(async (): Promise<HandleWebhookResult> => ({ handled: true, result: { applied: "engine_update_pr_closed", outcome: "finished", accountId: "acct-1", repoId: "repo-1" } as never }));
    const hit = install();
    const res = await githubWebhookHandler(requestWithBody(body, { event: "pull_request" }), fakeDeps({ afterEngineUpdateMerged }), merged);
    await hit.settled();
    expect(res.status).toBe(200);
    expect(afterEngineUpdateMerged).toHaveBeenCalledOnce();
    expect(hit.written.has("pending:reconcile")).toBe(true);
  });

  it("logs one coded line for a delivery of an install branch, handled or not, and none for other branches", async () => {
    const lines: string[] = [];
    const spy = vi.spyOn(console, "log").mockImplementation((l: unknown) => void lines.push(String(l)));
    const withRef = (ref: string, merged: boolean) => JSON.stringify({ action: "closed", installation: { id: 42 }, sender: { id: 7001 }, repository: { id: 5, name: "r", full_name: "o/r" }, pull_request: { merged, head: { ref } } });
    try {
      install();
      await githubWebhookHandler(requestWithBody(withRef("fx/engine-install-1.2.3", true), { event: "pull_request" }), fakeDeps(), reply("setup_install_pr_closed", "finished"));
      await githubWebhookHandler(requestWithBody(withRef("fx/engine-install-1.2.3", true), { event: "pull_request" }), fakeDeps(), vi.fn(async (): Promise<HandleWebhookResult> => ({ handled: false, reason: "unknown_tenant" })));
      await githubWebhookHandler(requestWithBody(withRef("feature/x", true), { event: "pull_request" }), fakeDeps(), reply("skipped"));
    } finally {
      spy.mockRestore();
    }
    const mine = lines.filter((l) => l.includes("onboarding.install_pr_webhook")).map((l) => JSON.parse(l));
    expect(mine).toEqual([
      { event: "onboarding.install_pr_webhook", action: "closed", merged: true, handled: true, applied: "setup_install_pr_closed", outcome: "finished" },
      { event: "onboarding.install_pr_webhook", action: "closed", merged: true, handled: false, applied: "unknown_tenant", outcome: null },
    ]);
  });

  it("answers the delivery 200 and keeps the marker when the immediate finish throws", async () => {
    const hit = install();
    const res = await githubWebhookHandler(requestWithBody(body, { event: "pull_request" }), fakeDeps({ afterSetupFinished: () => { throw new Error("boom"); } }), reply("setup_install_pr_closed", "finished"));
    await hit.settled();
    expect(res.status).toBe(200);
    expect(hit.written.has("pending:reconcile")).toBe(true);
  });

  it("sets the marker when the delivery merged an engine update (it waits for its restart), and not for one that failed or only recorded", async () => {
    const hit = install();
    await githubWebhookHandler(requestWithBody(body, { event: "pull_request" }), fakeDeps(), reply("engine_update_pr_closed", "finished"));
    await hit.settled();
    expect(hit.written.has("pending:reconcile")).toBe(true);
    for (const outcome of ["failed", "recorded"]) {
      const miss = install();
      await githubWebhookHandler(requestWithBody(body, { event: "pull_request" }), fakeDeps(), reply("engine_update_pr_closed", outcome));
      await miss.settled();
      expect(miss.written.size, outcome).toBe(0);
    }
  });
});

describe("the intake allowlist source (D#31 AUTHOR-CHECK-WIRE)", () => {
  it("is the shared one: no list configured means the deps carry none, a configured list is passed through", () => {
    vi.stubEnv("DATABASE_URL_APP_USER", "postgres://u:p@127.0.0.1:1/none");
    vi.stubEnv("DATABASE_URL_PLATFORM_OPS", "postgres://u:p@127.0.0.1:1/none");
    try {
      expect(defaultGithubWebhookDeps().allowlist).toBeUndefined();
      setIntakeAllowlistForTests(["Alice"]);
      expect(defaultGithubWebhookDeps().allowlist).toEqual(["Alice"]);
    } finally {
      setIntakeAllowlistForTests();
      vi.unstubAllEnvs();
    }
  });
});

// D#483 S4-c2: the discoveries a delivery queued are drained by the proposal-verify tick, which the delivery wakes through its pending-work marker.
describe("the webhook's discovery hook", () => {
  it("is wired in the production deps, and marks the proposal-verify tick pending when called", async () => {
    vi.stubEnv("DATABASE_URL_APP_USER", "postgres://u:p@127.0.0.1:1/none");
    vi.stubEnv("DATABASE_URL_PLATFORM_OPS", "postgres://u:p@127.0.0.1:1/none");
    const written = new Map<string, number>();
    setPendingHooks({ store: { get: async (k) => written.get(k) ?? null, set: async (k, v) => void written.set(k, v), delete: async (k) => void written.delete(k) } });
    try {
      const hook = defaultGithubWebhookDeps().onDiscoveryQueued;
      expect(hook).toBeTypeOf("function");
      await hook!("00000000-0000-4000-8000-000000000001", []);
      expect(written.has("pending:proposal-verify-sweep")).toBe(true);
    } finally {
      setPendingHooks(null);
      vi.unstubAllEnvs();
    }
  });
});

// D#601 MEM-5b: the production deps mark the repo instruction files. The SQL and the payload rules are repoInstructionWake.test.ts and the pg suite; this pins the
// wiring in defaultGithubWebhookDeps: a default-branch push that changed CLAUDE.md marks it, and a connect (discovery queued) marks both files.
describe("the webhook's repo instruction file marks", () => {
  const ACCOUNT = "11111111-1111-4111-8111-111111111111";
  const REPO = "22222222-2222-4222-8222-222222222222";
  const pushEvent = (modified: string[]) => ({
    accountId: ACCOUNT,
    repoId: REPO,
    eventName: "push" as const,
    payload: { ref: "refs/heads/main", repository: { full_name: "acme/widgets", default_branch: "main" }, commits: [{ added: [], modified, removed: [] }] },
  });
  const marks = () => recorded.statements.filter((s) => /INSERT INTO repo_instruction_files/.test(s.sql));

  async function withDeps(run: (deps: GithubWebhookHandlerDeps) => Promise<void>): Promise<void> {
    vi.stubEnv("DATABASE_URL_APP_USER", "postgres://u:p@127.0.0.1:1/none");
    vi.stubEnv("DATABASE_URL_PLATFORM_OPS", "postgres://u:p@127.0.0.1:1/none");
    const written = new Map<string, number>();
    setPendingHooks({ store: { get: async (k) => written.get(k) ?? null, set: async (k, v) => void written.set(k, v), delete: async (k) => void written.delete(k) } });
    recorded.statements.length = 0;
    try {
      await run(defaultGithubWebhookDeps());
    } finally {
      setPendingHooks(null);
      vi.unstubAllEnvs();
    }
  }

  it("a push to the default branch that changed CLAUDE.md marks that file for the repository, through onRepoEvent", async () => {
    await withDeps(async (deps) => {
      await deps.onRepoEvent!(pushEvent(["CLAUDE.md"]) as never);
    });
    expect(marks()).toHaveLength(1);
    expect(marks()[0]!.params).toEqual([ACCOUNT, [REPO], ["CLAUDE.md"], 60]);
  });

  it("a push that changed neither file marks nothing", async () => {
    await withDeps(async (deps) => {
      await deps.onRepoEvent!(pushEvent(["src/a.ts"]) as never);
    });
    expect(marks()).toEqual([]);
  });

  it("a queued discovery (a connect) marks both files of the repositories it queued", async () => {
    await withDeps(async (deps) => {
      await deps.onDiscoveryQueued!(ACCOUNT, [{ id: "33333333-3333-4333-8333-333333333333", repoId: REPO }]);
    });
    expect(marks()).toHaveLength(1);
    expect(marks()[0]!.params).toEqual([ACCOUNT, [REPO], ["CLAUDE.md", "AGENTS.md"], 60]);
  });
});

// A merge wakes the repository's other open pull requests that now conflict: the production deps run that wake on every repo event (its rules are siblingConflictWake.test.ts).
describe("the webhook's sibling conflict wake", () => {
  it("runs through onRepoEvent with the event as delivered, beside the other wakes", async () => {
    vi.stubEnv("DATABASE_URL_APP_USER", "postgres://u:p@127.0.0.1:1/none");
    vi.stubEnv("DATABASE_URL_PLATFORM_OPS", "postgres://u:p@127.0.0.1:1/none");
    siblingWake.calls.length = 0;
    try {
      const event = { accountId: "11111111-1111-4111-8111-111111111111", repoId: "22222222-2222-4222-8222-222222222222", eventName: "pull_request" as const, payload: { action: "closed", repository: { full_name: "acme/widgets", default_branch: "main" }, pull_request: { number: 826, merged: true, base: { ref: "main" } } } };
      await defaultGithubWebhookDeps().onRepoEvent!(event as never).catch(() => undefined);
      expect(siblingWake.calls).toEqual([event]);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

// D#893: the wakes of the merge queue, gate re-ask, sibling conflicts, plane parity and instruction import belong to the pipeline. The delivery says whether the account has
// that surface; with it off only the twin parity wake runs (it is shared engine plumbing).
describe("the webhook's repo wakes follow the pipeline surface", () => {
  const event = (pipelineOn?: boolean) => ({
    accountId: "11111111-1111-4111-8111-111111111111",
    repoId: "22222222-2222-4222-8222-222222222222",
    eventName: "push" as const,
    payload: { ref: "refs/heads/main", repository: { full_name: "acme/widgets", default_branch: "main" }, commits: [{ added: [], modified: ["CLAUDE.md"], removed: [] }] },
    ...(pipelineOn === undefined ? {} : { pipelineOn }),
  });
  async function wake(e: ReturnType<typeof event>): Promise<void> {
    vi.stubEnv("DATABASE_URL_APP_USER", "postgres://u:p@127.0.0.1:1/none");
    vi.stubEnv("DATABASE_URL_PLATFORM_OPS", "postgres://u:p@127.0.0.1:1/none");
    siblingWake.calls.length = 0;
    recorded.statements.length = 0;
    try {
      await defaultGithubWebhookDeps().onRepoEvent!(e as never).catch(() => undefined);
    } finally {
      vi.unstubAllEnvs();
    }
  }
  const instructionMarks = () => recorded.statements.filter((s) => /INSERT INTO repo_instruction_files/.test(s.sql));

  it("surface off: no queue, sibling or instruction wake runs", async () => {
    await wake(event(false));
    expect(siblingWake.calls).toEqual([]);
    expect(instructionMarks()).toEqual([]);
  });

  it("surface on: the wakes run as before", async () => {
    await wake(event(true));
    expect(siblingWake.calls).toHaveLength(1);
    expect(instructionMarks()).toHaveLength(1);
  });

  it("no flag (a caller that does not say): the wakes run as before", async () => {
    await wake(event());
    expect(siblingWake.calls).toHaveLength(1);
  });
});
