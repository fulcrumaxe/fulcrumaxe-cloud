import { createHash, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { APP_RELAY_ANSWER_PATH, APP_RELAY_CLAIM_PATH } from "@fulcrumaxe/runner-protocol";
import { seedAccount, type SeedRefs } from "@fx/db/test/helpers/seed.js";
import { HELLO_PATH, appRelayAnswerRun, appRelayClaimRun, runnerHello } from "../src/index.js";
import { harness, newKey, registerKey, respond, signed, type Harness, type TestKey } from "./helpers.js";

/** [pg] Forge FA-15 (migration 1188): the runner's relay claim and answer routes, against the real definers, forced row security and real Ed25519 signatures. */
describe("app relay, runner routes [pg]", () => {
  let h: Harness;
  beforeAll(async () => {
    h = await harness();
  });
  afterAll(() => h.close());

  const sha = (s: string) => createHash("sha256").update(s).digest("hex");
  const manifest = { manifest_version: 1, name: "Board", version: "1.0.0", entry: "index.html", scopes: ["backend:call"], backend: { runtime: "node22", entry: "server-dist/main.js", secrets: [], egress: [], egress_from_secret: [] } };
  interface Rig { who: SeedRefs; runnerId: string; key: TestKey; installId: string }
  async function rig(o: { capable?: boolean; join?: Rig } = {}): Promise<Rig> {
    const who = o.join?.who ?? (await seedAccount(h.admin, randomUUID()));
    const key = newKey();
    const runnerId = await registerKey(h.admin, who.accountId, who.userId, key);
    const hello = await respond(() => runnerHello(h.deps(), signed(key, HELLO_PATH, { protocol_version: 22, binary_version: "0.5.0", model_auth_present: true, isolation: "host_sandbox", capabilities: o.capable === false ? [] : ["app_backend_v1"], facts: { os: "linux", arch: "x64", mem_gb_bucket: 16, cpus: 8, sandbox_engine: "os_sandbox" } })));
    expect(hello.status, JSON.stringify(hello.body)).toBe(200);
    const [appId, versionId, installId] = [randomUUID(), randomUUID(), randomUUID()];
    await h.admin.query("INSERT INTO apps (id, account_id, name) VALUES ($1, $2, 'Board')", [appId, who.accountId]);
    await h.admin.query(`INSERT INTO app_versions (id, account_id, app_id, version, manifest, bundle_sha256, files, status, decided_at) VALUES ($1, $2, $3, '1.0.0', $4, $5, '[{"path":"a"}]', 'approved', now())`, [versionId, who.accountId, appId, JSON.stringify(manifest), sha("b")]);
    await h.admin.query("INSERT INTO app_installs (id, account_id, app_id, version_id) VALUES ($1, $2, $3, $4)", [installId, who.accountId, appId, versionId]);
    await h.admin.query("INSERT INTO app_backends (install_id, account_id, runner_id, generation, desired) VALUES ($1, $2, $3, 2, 'running')", [installId, who.accountId, runnerId]);
    return { who, runnerId, key, installId };
  }
  const queue = async (r: Rig): Promise<string> =>
    (await h.admin.query<{ id: string }>(
      `INSERT INTO app_relay_calls (account_id, install_id, runner_id, generation, user_id, method, path, request_body, token, expires_at) VALUES ($1, $2, $3, 2, $4, 'POST', '/a%2Fb', convert_to('{"x":1}', 'UTF8'), 'the-token', now() + interval '30 seconds') RETURNING id`,
      [r.who.accountId, r.installId, r.runnerId, r.who.userId],
    )).rows[0]!.id;
  const claim = (key: TestKey) => respond(() => appRelayClaimRun(h.deps(), signed(key, APP_RELAY_CLAIM_PATH, {})));
  const answer = (key: TestKey, id: string, body: unknown, o: { rawBody?: Buffer } = {}) => respond(() => appRelayAnswerRun(h.deps(), signed(key, APP_RELAY_ANSWER_PATH(id), body, o), id));
  const code = (res: { body: unknown }) => (res.body as { error?: { code?: string } }).error?.code;

  it("hands a call over once with its token (no-store), and the answer reaches the row", async () => {
    const r = await rig();
    const id = await queue(r);
    const res = await claim(r.key);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.headers).toMatchObject({ "cache-control": "no-store" });
    expect(res.body).toEqual({ calls: [{ call_id: id, install_id: r.installId, generation: 2, method: "POST", path: "/a%2Fb", body_base64: Buffer.from('{"x":1}').toString("base64"), token: "the-token" }] });
    expect((await claim(r.key)).body).toEqual({ calls: [] });
    const ok = await answer(r.key, id, { status: 200, content_type: "text/plain", body_base64: Buffer.from("hi").toString("base64") });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(ok.body).toEqual({ recorded: true });
    expect((await h.admin.query("SELECT state, answer_status, encode(answer_body, 'escape') AS body FROM app_relay_calls WHERE id = $1", [id])).rows[0]).toEqual({ state: "answered", answer_status: 200, body: "hi" });
    expect(code(await answer(r.key, id, { status: 500 }))).toBe("not_found");
  });

  it("is another machine's call 404 to every other runner of the account and of other accounts, and a runner without the capability is 404 at the claim", async () => {
    const r = await rig();
    const sameAccount = await rig({ join: r });
    const other = await rig();
    const plain = await rig({ capable: false });
    const id = await queue(r);
    await claim(r.key);
    for (const k of [sameAccount.key, other.key]) {
      expect(code(await answer(k, id, { status: 200 }))).toBe("not_found");
      expect((await claim(k)).body).toEqual({ calls: [] });
    }
    expect(code(await claim(plain.key))).toBe("not_found");
  });

  it("refuses anything outside the closed message with 400, takes a 4 MiB answer, and refuses a body past that cap with 413", async () => {
    const r = await rig();
    const id = await queue(r);
    await claim(r.key);
    for (const bad of [{}, { status: 200, error: "backend_crashed" }, { error: "boom" }, { status: 200, extra: 1 }, { status: 99 }, { error: "backend_crashed", body_base64: "AA==" }]) {
      expect((await answer(r.key, id, bad)).status, JSON.stringify(bad)).toBe(400);
    }
    const four = Buffer.alloc(4 * 1024 * 1024, 97).toString("base64");
    expect((await answer(r.key, id, { status: 200, body_base64: four })).status).toBe(200);
    const id2 = await queue(r);
    await claim(r.key);
    expect((await answer(r.key, id2, { status: 200 }, { rawBody: Buffer.alloc(6 * 1024 * 1024, 32) })).status).toBe(413);
  });

  it("does not look at an unsigned call, and a call id that is not a uuid is 404 only after the signature", async () => {
    const r = await rig();
    const unsigned = await respond(() => appRelayClaimRun(h.deps(), { method: "POST", headers: {}, body: Buffer.from("{}") }));
    expect(unsigned.status).toBe(401);
    expect(code(await answer(r.key, "not-a-uuid", { status: 200 }))).toBe("not_found");
  });
});
