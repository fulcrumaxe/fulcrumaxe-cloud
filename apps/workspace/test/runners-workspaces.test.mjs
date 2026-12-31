import { webcrypto } from "node:crypto";
import { describe, expect, it } from "vitest";
import { WS_BILLED, WS_MAY_RUN, WS_PUBLIC_RISK, cardLines, createForm, formNodes, removeAnywayWords, removedWords, unreachedRefusal, unreachedRow } from "../apps/runners/runners-workspaces.js";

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
    for (const code of ["credential_changed", "hetzner_unauthorized", "server_not_in_token_project"]) expect([unreachedRow(code), unreachedRefusal(code)]).toEqual([true, true]);
    expect([unreachedRow("hetzner_unavailable"), unreachedRefusal("hetzner_unavailable"), unreachedRefusal("projects_placed"), unreachedRefusal("server_deleting")]).toEqual([false, true, false, false]);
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
