import { webcrypto } from "node:crypto";
import { describe, expect, it } from "vitest";
import { WS_BILLED, WS_MAY_RUN, WS_PUBLIC_RISK, cardLines, createForm, formNodes, removeAnywayWords, removedWords, stuckDeleting, unreachedRefusal, unreachedRow, WS_ADDRESS_WAITING, WS_CERTIFICATE_WAIT, WS_NO_CERTIFICATE, WS_WHAT_TO_DO, addressWaiting } from "../apps/runners/runners-workspaces.js";
import { isStuck, readServer, readServerMore, serverActions, serverLines } from "../apps/runners/runners-fleet.js";

/** D#6: the choice between a public address and private only, in the create dialog and on the card. */
const h = (tag, props, ...kids) => ({ tag, props: props || {}, kids: kids.flat(Infinity).filter(Boolean) });
const walk = (node, out = []) => {
  if (typeof node === "string") out.push({ text: node });
  else {
    out.push(node);
    node.kids.forEach((k) => walk(k, out));
  }
  return out;
};
const show = (form, publicOffered) => {
  const all = walk(formNodes(h, form, { locked: false, publicOffered, onPeople() {}, onNetwork() {}, keyInput: h("input", { "data-testid": "runners-ws-key" }) }));
  return {
    text: all.map((n) => n.text || "").join(" "),
    node: (id) => all.find((n) => n.props && n.props["data-testid"] === id),
  };
};

describe("the create dialog", () => {
  it("refuses the public address until it is offered, and says so", () => {
    const form = createForm({ cryptoApi: webcrypto });
    const page = show(form, false);
    expect(form.network).toBe("tailscale");
    expect(page.node("runners-ws-net-tunnel").props.disabled).toBe(true);
    expect(page.text).toContain("A public address isn't available here yet.");
    expect(page.text).not.toContain(WS_PUBLIC_RISK);
    expect(page.node("runners-ws-key")).toBeDefined();
  });

  it("offers it first where it is offered, with its sentence and no Tailscale key", async () => {
    const form = createForm({ cryptoApi: webcrypto, publicOffered: true });
    const page = show(form, true);
    expect(page.node("runners-ws-net-tunnel").props).toMatchObject({ checked: true, disabled: false });
    expect(page.text).toContain(WS_PUBLIC_RISK);
    expect(page.node("runners-ws-key")).toBeUndefined();
    form.saved = true;
    expect((await form.body()).workspaces).toEqual({ network: "tunnel", owner_code_sha256: expect.stringMatching(/^[0-9a-f]{64}$/), people: 1 });
    form.network = "tailscale";
    expect(await form.body()).toBeNull();
    form.key = "tskey-auth-kTESTONLY11CNTRL-onlyfortests";
    expect((await form.body()).workspaces).toMatchObject({ network: "tailscale", tailscale_auth_key: form.key });
  });
});

describe("what a card says about money", () => {
  const failed = { state: "failed", name: "fx-1", created: "2026-12-31T00:00:00Z" };
  const said = (more) => cardLines({ ...failed, ...more }, 0).map((l) => l.text);
  it("says running and billed only for a server Hetzner made, and may be running where we do not know", () => {
    expect(said({ failureCode: "hetzner_resource_unavailable" })).toEqual([]);
    expect(said({ failureCode: "workspaces_silent", number: "7" })).toEqual([WS_BILLED]);
    expect(said({ failureCode: "server_missing", number: "7" })).toEqual([]);
    expect(said({ failureCode: "cleanup_failed" })).toEqual([WS_MAY_RUN]);
    expect(said({ failureCode: "server_not_in_token_project", number: "7" })).toEqual([WS_MAY_RUN]);
  });
});

describe("remove it here anyway", () => {
  it("is offered for what cannot be reached, and names the server and its number without saying it is deleted", () => {
    for (const code of ["credential_changed", "hetzner_unauthorized", "server_not_in_token_project", "hetzner_unavailable", "hetzner_server_error"]) expect([unreachedRow(code), unreachedRefusal(code)], code).toEqual([true, true]);
    for (const code of ["hetzner_locked", "hetzner_rate_limit_exceeded", "hetzner_invalid_input", "hetzner_forbidden", "hetzner_refused", "projects_placed", "server_deleting"]) expect([unreachedRow(code), unreachedRefusal(code)], code).toEqual([false, false]);
    expect([stuckDeleting({ state: "deleting", statusAt: "2026-12-31T00:00:00Z" }, Date.parse("2026-12-31T00:31:00Z")), stuckDeleting({ state: "deleting", statusAt: "2026-12-31T00:00:00Z" }, Date.parse("2026-12-31T00:29:00Z"))]).toEqual([true, false]);
    const refusedCard = (over) => cardLines({ state: "failed", name: "fx-1", created: "2026-12-31T00:00:00Z", failureCode: "hetzner_forbidden", number: "4711", boot: null, ...over }, 0).map((l) => l.text).join(" ");
    expect(refusedCard({})).toContain("comes after a day only for a locked or protected server");
    expect(refusedCard({})).toContain("enter one that may write, or remove the token");
    // A wait for the certificate is said after 20 minutes, offers "Try again" and is not "not heard from"; a failed kit check doesn't talk about certificates.
    const at = (min) => new Date(Date.parse("2026-12-31T00:00:00Z") + min * 60000).toISOString();
    const waiting = (more) => ({ state: "registering", name: "fx-1", created: at(0), address: "https://w1.example.test", number: "4711", boot: { group: "address", failed: false, at: at(0) }, ...more });
    const linesAt = (s, min) => cardLines(s, Date.parse(at(min))).map((l) => l.text);
    expect(linesAt(waiting(), 10)).toEqual([WS_CERTIFICATE_WAIT]);
    expect(linesAt(waiting(), 180)).toEqual([WS_ADDRESS_WAITING]);
    // A failed ask is said at once, with why, when it is asked again and until when the server waits. Only a refusal is called one, and "over" promises no further ask.
    const wait = (why) => readServerMore({ status: "registering", address_wait: { why, next_at: at(90), ends_at: at(72 * 60) } }).addressWait;
    const said = (why, min = 1) => linesAt(waiting({ addressWait: wait(why) }), min).join(" ");
    expect(said("refused")).toContain("Cloudflare refused the last request");
    expect(said("no_answer")).toContain("didn't answer");
    expect(said("no_answer")).not.toContain("refused");
    expect(said("limit")).toContain("all the certificate orders it may in a day");
    for (const why of ["refused", "no_answer", "limit"]) expect(said(why), why).toMatch(/ask again by ourselves at \w{3}[ ,]+\d\d:\d\d [AP]M\. The server waits until \w{3}/);
    expect(said("refused", 100)).toContain("ask again by ourselves in a few minutes");
    expect(said("over")).toContain("before this server stops waiting");
    expect(said("over")).not.toContain("by ourselves");
    expect("addressWait" in readServerMore({ status: "registering", address_wait: { why: "other", next_at: at(1), ends_at: at(2) } })).toBe(false);
    expect([addressWaiting(waiting(), Date.parse(at(19))), addressWaiting(waiting(), Date.parse(at(20)))]).toEqual([false, true]);
    expect(serverActions(waiting(), { stuck: true, isAdmin: true, waiting: true }).map((a) => a.label)).toEqual(["Try again", "Cancel and delete"]);
    // After the wait the hour counts from the last step.
    expect(linesAt(waiting({ boot: { group: "setup", failed: false, at: at(170) } }), 180)).toEqual([]);
    const failedAt = (group) => linesAt(waiting({ state: "failed", failureCode: "workspaces_step_failed", boot: { group, failed: true, at: at(0) } }), 0);
    expect(failedAt("address")).toContain(WS_NO_CERTIFICATE);
    expect(failedAt("check")).toContain(WS_WHAT_TO_DO.check);
    expect(failedAt("check")).not.toContain(WS_NO_CERTIFICATE);
    // Given up while it still waited: setup never ran, so only the certificate is named.
    const gaveUp = waiting({ state: "failed", failureCode: "workspaces_unreachable" });
    expect(linesAt(gaveUp, 24 * 60)).toContain(WS_NO_CERTIFICATE);
    const why = (stage) => readServer({ id: "1", status: "failed", failure_code: "workspaces_unreachable", boot: { stage, status: "started" } }).why;
    expect(why("ws-address")).toBe("");
    expect(why("ws-done")).toContain("public address");
    // Once setup runs the certificate is no longer talked about, and the step's time is its own, not the status's.
    for (const group of ["setup", "check", "done"]) expect(linesAt(waiting({ boot: { group, failed: false, at: at(0) } }), 5)).toEqual([]);
    const long = { state: "registering", statusAt: at(0), boot: { group: "setup", failed: false, at: at(360) } };
    expect(isStuck(long, Date.parse(at(362)))).toBe(false);
    expect(serverLines(long, false, Date.parse(at(362))).join(" ")).toContain("This step started 2");
    // A create that failed with the same code made no server: there is nothing to remove.
    expect(refusedCard({ number: "" })).not.toContain("may only read");
    expect(removeAnywayWords({ name: "fx-1" }, "stuck")[0]).toBe("Deleting this server has not finished. It may still be running and cost money there.");
    expect(removeAnywayWords({ name: "fx-1" }, "refused")[0]).toContain("Hetzner refused to delete this server");
    expect(removeAnywayWords({ name: "fx-1", failureCode: "hetzner_protected" }, "refused")[0]).toContain("Turn delete protection off in the Hetzner Console");
    const words = [...removeAnywayWords({ name: "fx-1", number: "4711" }), removedWords({ name: "fx-1", number: "4711" })].join(" ");
    expect(words).toContain("We could not reach this server at Hetzner. It may still be running and cost money there.");
    expect(words).toContain("fx-1 (number 4711) may still be running");
    expect(words).not.toMatch(/has been deleted|was deleted/);
  });
});

describe("the card of a ready server", () => {
  const ready = { state: "ready", name: "fx-1", created: "2026-12-31T00:00:00Z" };
  it("points at the public address where there is one, and at the tailnet where not", () => {
    expect(cardLines({ ...ready, address: "https://w1.example.test" }, 0)[0].text).toBe("Open https://w1.example.test/setup");
    expect(cardLines(ready, 0)[0].text).toContain("Tailscale");
  });
});
