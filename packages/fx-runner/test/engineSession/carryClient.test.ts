import { createHash } from "node:crypto";
import { STATE_CARRY_CHUNK_SHA_HEADER, contentDigest } from "@fulcrumaxe/runner-protocol";
import { describe, expect, it } from "vitest";
import { createStateCarryClient } from "../../src/engineSession/carryClient.js";
import { generateRunnerKey } from "../../src/keys.js";

// D#845 MC-9b2: the runner's signed carry calls, against a fake fetch that records what it was sent (no network).
const JOB = "7a1d2c3e-4b5f-4a6b-8c7d-9e0f1a2b3c4d";
const ORIGIN = "https://cloud.fictional.invalid";
const sha = (b: Uint8Array): string => createHash("sha256").update(b).digest("hex");
interface Sent {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: Buffer | undefined;
}
function rig(answer: (call: number, sent: Sent) => Response | Promise<Response>) {
  const sent: Sent[] = [];
  const key = generateRunnerKey();
  const fetchFn = (async (url: string, init: RequestInit) => {
    const body = init.body === undefined || init.body === null ? undefined : Buffer.from(init.body as Uint8Array);
    sent.push({ method: String(init.method), url, headers: init.headers as Record<string, string>, body });
    return answer(sent.length, sent[sent.length - 1] as Sent);
  }) as unknown as typeof fetch;
  return { sent, key, client: createStateCarryClient({ origin: ORIGIN, key, now: () => new Date(), fetchFn }) };
}
const ok = (): Response => new Response(JSON.stringify({ recorded: true }), { status: 200, headers: { "content-type": "application/json" } });

describe("the signed carry calls", () => {
  it("sign every request over the exact body bytes, and send a chunk raw with its own sha256", async () => {
    const { sent, client, key } = rig(() => ok());
    const bytes = Buffer.from([0, 1, 2, 255, 254, 10, 13]);
    expect(await client.putChunk(JOB, 2, bytes)).toBe(true);
    expect(await client.begin(JOB, { bytes: 7, chunks: 1, sha256: sha(bytes) })).toBe(true);
    expect(await client.seal(JOB)).toBe(true);
    expect(await client.fail(JOB, "too_large")).toBe(true);
    expect(await client.imported(JOB)).toBe(true);
    expect(sent.map((s) => `${s.method} ${s.url.slice(ORIGIN.length)}`)).toEqual([
      `PUT /api/runner/machine-job/${JOB}/carry/chunk/2`,
      `POST /api/runner/machine-job/${JOB}/carry/begin`,
      `POST /api/runner/machine-job/${JOB}/carry/seal`,
      `POST /api/runner/machine-job/${JOB}/carry/fail`,
      `POST /api/runner/machine-job/${JOB}/carry/imported`,
    ]);
    expect(sent[0]?.body?.equals(bytes)).toBe(true);
    expect(sent[0]?.headers[STATE_CARRY_CHUNK_SHA_HEADER]).toBe(sha(bytes));
    expect(sent[0]?.headers["content-type"]).toBe("application/octet-stream");
    for (const s of sent) {
      expect(s.headers["content-digest"]).toBe(contentDigest(s.body));
      expect(s.headers["signature-input"]).toContain(key.jkt);
      expect(s.headers["signature"]).toBeTruthy();
    }
    expect(JSON.parse((sent[3] as Sent).body?.toString("utf8") ?? "")).toEqual({ code: "too_large" });
    expect(new Set(sent.map((s) => /nonce="([^"]+)"/.exec(s.headers["signature-input"] ?? "")?.[1])).size).toBe(sent.length); // a fresh nonce each time
  });

  it("tries an upload three times (the same index with the same sha256 is a no-op for the cloud) and then gives up; the others are tried once", async () => {
    const down = rig(() => new Response("{}", { status: 503 }));
    expect(await down.client.putChunk(JOB, 0, Buffer.from("x"))).toBe(false);
    expect(down.sent).toHaveLength(3);
    const flaky = rig((n) => (n < 3 ? new Response("{}", { status: 502 }) : ok()));
    expect(await flaky.client.putChunk(JOB, 0, Buffer.from("x"))).toBe(true);
    expect(flaky.sent).toHaveLength(3);
    expect(await down.client.seal(JOB)).toBe(false);
    expect(down.sent).toHaveLength(4);
    const thrown = rig(() => {
      throw new Error("could not connect to 10.0.0.1");
    });
    expect(await thrown.client.begin(JOB, { bytes: 1, chunks: 1, sha256: "0".repeat(64) })).toBe(false);
  });

  it("takes a chunk once and only when its bytes match the sha256 the cloud named; a mismatch, a missing header and a refusal are all undefined, with no retry", async () => {
    const chunk = Buffer.from("the team's notes");
    const good = rig(() => new Response(chunk, { status: 200, headers: { [STATE_CARRY_CHUNK_SHA_HEADER]: sha(chunk) } }));
    expect((await good.client.take(JOB, 1))?.equals(chunk)).toBe(true);
    expect(good.sent).toHaveLength(1);
    expect(good.sent[0]).toMatchObject({ method: "GET", url: `${ORIGIN}/api/runner/machine-job/${JOB}/carry/chunk/1` });
    expect(good.sent[0]?.headers["content-digest"]).toBe(contentDigest(Buffer.alloc(0)));
    const wrong = rig(() => new Response(chunk, { status: 200, headers: { [STATE_CARRY_CHUNK_SHA_HEADER]: sha(Buffer.from("other")) } }));
    expect(await wrong.client.take(JOB, 0)).toBeUndefined();
    const bare = rig(() => new Response(chunk, { status: 200 }));
    expect(await bare.client.take(JOB, 0)).toBeUndefined();
    const refused = rig(() => new Response("{}", { status: 409 }));
    expect(await refused.client.take(JOB, 0)).toBeUndefined();
    expect(refused.sent).toHaveLength(1);
  });

  it("refuses a reply bigger than a chunk is allowed to be, and a 200 that is not the protocol's answer", async () => {
    const huge = Buffer.alloc(4 * 1024 * 1024 + 1, 1);
    const big = rig(() => new Response(huge, { status: 200, headers: { [STATE_CARRY_CHUNK_SHA_HEADER]: sha(huge) } }));
    expect(await big.client.take(JOB, 0)).toBeUndefined();
    const odd = rig(() => new Response(JSON.stringify({ recorded: false }), { status: 200 }));
    expect(await odd.client.seal(JOB)).toBe(false);
    const html = rig(() => new Response("<html>", { status: 200 }));
    expect(await html.client.seal(JOB)).toBe(false);
  });
});
