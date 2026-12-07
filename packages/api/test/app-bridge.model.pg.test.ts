import { createHash, randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { AppBridgeStore } from '@fx/db/src/appBridge.js';
import type { AppManifest } from '../../app-manifest/src/manifest.js';
import { AppCatalog } from '@fx/db/src/appCatalog.js';
import { PgBundleStore } from '@fx/db/src/appBlobs.js';
import { ARTIFACT_MODEL } from '@fx/model-call';
import { captureReports } from '../../model-connection/test/helpers/captureReports.js';
import { handleApiRequest } from '../src/handler.js';
import { modelCallDeps } from '../src/appBridge/model.js';
import { MODEL_CALLS_PER_DAY, MODEL_CALLS_PER_MINUTE, MODEL_MAX_INPUT_BYTES, MODEL_MAX_OUTPUT_TOKENS } from '../src/appBridge/modelCaps.js';
import { assistantDeps } from '../src/routes/assistant.js';
import { ROUTES } from '../src/routes/index.js';
import { startWorld, type Person } from './helpers/assistantWorld.js';

const sha = (s: string): string => createHash('sha256').update(s).digest('hex');
/** Every 12-character slice of a secret: a partial leak is a leak. */
const slices = (s: string) => Array.from({ length: s.length - 11 }, (_, i) => s.slice(i, i + 12));
const CANARY_PROMPT = 'canary-prompt-text-5d1f0c2a-do-not-log-this';

/** D#934 AR-04: the `model.call` bridge op, through the real dispatcher on real Postgres, with the strict gateway fake on a real TLS connection. */
describe('apps bridge: model.call [pg]', () => {
  let w: Awaited<ReturnType<typeof startWorld>>;
  beforeAll(async () => {
    w = await startWorld();
    modelCallDeps.kek = assistantDeps.kek;
    modelCallDeps.platformOpsPool = w.ops;
    modelCallDeps.fetchImpl = (...a: Parameters<typeof fetch>) => w.providers.transport(...a);
    w.providers.ai_gateway.chat.requireNoTraining = true;
  });
  afterEach(() => {
    w.reset();
    w.providers.ai_gateway.chat.requireNoTraining = true;
  });
  afterAll(async () => {
    delete modelCallDeps.kek;
    delete modelCallDeps.platformOpsPool;
    delete modelCallDeps.fetchImpl;
    await w.stop();
  });

  const chat = () => w.providers.ai_gateway.chat;
  const answer = (text = 'hello from the model', usage: unknown = { prompt_tokens: 21, completion_tokens: 9, total_tokens: 30 }) =>
    chat().replies.push({ kind: 'json', body: { id: 'gen_01', object: 'chat.completion', model: ARTIFACT_MODEL, choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }], ...(usage === null ? {} : { usage }) } });

  async function install(p: Person, scopes: string[]): Promise<{ installId: string; hash: string; appId: string }> {
    await w.admin.query(`SELECT set_config('app.account_id', $1, false)`, [p.accountId]);
    try {
      const tag = randomUUID();
      const text = `<html>${tag}</html>`;
      await new PgBundleStore(w.admin).put(new TextEncoder().encode(text), 'text/html; charset=utf-8');
      const cat = new AppCatalog(w.admin);
      const appId = await cat.create(`Chat ${tag.slice(0, 8)}`, p.userId, 99);
      const manifest = { manifest_version: 1, name: 'Chat', version: '1.0.0', entry: 'index.html', scopes } as AppManifest;
      const hash = sha(`bundle ${tag}`);
      await cat.createVersion(appId, p.userId, { version: '1.0.0', manifest, bundleSha256: hash, files: [{ path: 'index.html', sha256: sha(text), contentType: 'text/html; charset=utf-8' }] });
      await cat.install(appId, p.userId, hash, scopes);
      const { rows } = await w.admin.query<{ id: string }>(`SELECT id FROM app_installs WHERE app_id = $1`, [appId]);
      return { installId: rows[0]!.id, appId, hash };
    } finally {
      await w.admin.query(`SELECT set_config('app.account_id', '', false)`);
    }
  }
  const call = async (p: Person, i: { installId: string; hash: string }, args: Record<string, unknown>) => {
    const res = await handleApiRequest(
      new Request(`http://localhost/api/v1/app-installs/${i.installId}/calls`, { method: 'POST', headers: { 'content-type': 'application/json', cookie: p.cookie }, body: JSON.stringify({ op: 'model.call', args, bundle_sha256: i.hash }) }),
      w.app,
      w.ops,
      ROUTES,
    );
    const text = await res.text();
    return { status: res.status, text, json: JSON.parse(text) as { result?: { text: string; usage: { input_tokens: number; output_tokens: number } | null }; error?: { code: string } } };
  };
  const rows = async (p: Person) => (await w.admin.query(`SELECT op, phase, outcome, error_code, target_id FROM app_bridge_calls WHERE account_id = $1 AND op = 'model.call' AND phase = 'final' ORDER BY id`, [p.accountId])).rows;
  /** Reservation rows (what each call leaves before its request), `ageHours` old. */
  const fill = async (p: Person, i: { installId: string; appId: string; hash: string }, n: number, ageHours = 1) =>
    w.admin.query(
      `INSERT INTO app_bridge_calls (account_id, user_id, install_id, app_id, bundle_sha256, op, phase, outcome, at) SELECT $1, $2, $3, $4, $5, 'model.call', 'dispatched', 'started', now() - make_interval(hours => $6::int) FROM generate_series(1, $7)`,
      [p.accountId, p.userId, i.installId, i.appId, i.hash, ageHours, n],
    );

  it('a call goes out once, on the account key, with the training opt-out, and the answer carries the text and token counts', async () => {
    const p = await w.person();
    const i = await install(p, ['model:call']);
    answer();
    const r = await call(p, i, { prompt: CANARY_PROMPT, system: 'be brief', max_tokens: 100_000 });
    expect(r.status).toBe(200);
    expect(r.json.result).toEqual({ text: 'hello from the model', usage: { input_tokens: 21, output_tokens: 9 } });
    expect(chat().calls).toHaveLength(1);
    const c = chat().calls[0]!;
    expect(c.refusal).toBeNull();
    expect(c.headers['authorization']).toBe(`Bearer ${p.key}`);
    const body = JSON.parse(c.bodyText) as Record<string, unknown>;
    expect(body.providerOptions).toEqual({ gateway: { disallowPromptTraining: true } });
    expect(body.model).toBe(ARTIFACT_MODEL);
    expect(body.max_tokens).toBe(MODEL_MAX_OUTPUT_TOKENS);
    await expect(rows(p)).resolves.toEqual([{ op: 'model.call', phase: 'final', outcome: 'ok', error_code: null, target_id: 'in:21 out:9' }]);
  });

  it('a reply with no usage is answered with usage null, never zero', async () => {
    const p = await w.person();
    const i = await install(p, ['model:call']);
    answer('text', null);
    expect((await call(p, i, { prompt: 'hi' })).json.result).toEqual({ text: 'text', usage: null });
  });

  it('with no key connected the call is refused and nothing is sent', async () => {
    const p = await w.person({ provider: null });
    const i = await install(p, ['model:call']);
    const r = await call(p, i, { prompt: 'hi' });
    expect([r.status, r.json.error?.code]).toEqual([409, 'no_model_key']);
    expect(chat().calls).toHaveLength(0);
  });

  it('a key of another kind is refused as wrong_key_kind and nothing is sent', async () => {
    const p = await w.person({ provider: 'anthropic' });
    const i = await install(p, ['model:call']);
    const r = await call(p, i, { prompt: 'hi' });
    expect([r.status, r.json.error?.code]).toEqual([409, 'wrong_key_kind']);
    expect(w.calls()).toBe(0);
  });

  it('a gateway that refuses an unflagged body would refuse it: the fake only accepts the opt-out, and the body that leaves has it', async () => {
    const p = await w.person();
    const i = await install(p, ['model:call']);
    answer();
    await call(p, i, { prompt: 'hi' });
    // The strict fake answers 400 to a body without the flag; the call above succeeded, so the flag was on the wire. A mutation that drops it fails this test (checked by hand).
    expect(chat().calls.every((c) => c.refusal === null)).toBe(true);
    expect(chat().calls).toHaveLength(1);
  });

  it('a key that is not scoped (scope not approved) is refused and nothing is sent', async () => {
    const p = await w.person();
    const i = await install(p, ['runs:read']);
    const r = await call(p, i, { prompt: 'hi' });
    expect([r.status, r.json.error?.code]).toEqual([403, 'scope_not_approved:model:call']);
    expect(chat().calls).toHaveLength(0);
  });

  it('an oversize or malformed request is refused before anything is charged or sent', async () => {
    const p = await w.person();
    const i = await install(p, ['model:call']);
    expect((await call(p, i, { prompt: 'x'.repeat(MODEL_MAX_INPUT_BYTES) + 'y' })).json.error?.code).toBe('input_too_large');
    expect((await call(p, i, { prompt: 'é'.repeat(MODEL_MAX_INPUT_BYTES / 2 + 1) })).json.error?.code).toBe('input_too_large');
    for (const bad of [{}, { prompt: '' }, { prompt: 5 }, { prompt: 'a', extra: 1 }, { prompt: 'a', max_tokens: 0 }, { prompt: 'a', max_tokens: 1.5 }, { prompt: 'a', system: 7 }]) {
      expect((await call(p, i, bad)).json.error?.code).toBe('invalid_request');
    }
    expect(chat().calls).toHaveLength(0);
    answer();
    expect((await call(p, i, { prompt: 'x'.repeat(MODEL_MAX_INPUT_BYTES) })).status).toBe(200); // exactly at the limit is fine
  });

  it('after the per-minute limit the next call is refused and no request is made', async () => {
    const p = await w.person();
    const i = await install(p, ['model:call']);
    for (let n = 0; n < MODEL_CALLS_PER_MINUTE; n++) {
      answer();
      expect((await call(p, i, { prompt: 'hi' })).status).toBe(200);
    }
    answer();
    const r = await call(p, i, { prompt: 'hi' });
    expect([r.status, r.json.error?.code]).toEqual([429, 'model_minute_limit']);
    expect(chat().calls).toHaveLength(MODEL_CALLS_PER_MINUTE);
  });

  it('after the daily limit the next call is refused and no request is made; final rows do not count, reservations older than a day do not', async () => {
    const p = await w.person();
    const i = await install(p, ['model:call']);
    await fill(p, i, 30, 25); // a day old: not counted
    await w.admin.query(`INSERT INTO app_bridge_calls (account_id, user_id, install_id, app_id, bundle_sha256, op, phase, outcome) SELECT $1, $2, $3, $4, $5, 'model.call', 'final', 'ok' FROM generate_series(1, 30)`, [p.accountId, p.userId, i.installId, i.appId, i.hash]);
    await fill(p, i, MODEL_CALLS_PER_DAY - 1);
    answer();
    expect((await call(p, i, { prompt: 'hi' })).status).toBe(200); // the 20th
    answer();
    const r = await call(p, i, { prompt: 'hi' });
    expect([r.status, r.json.error?.code]).toEqual([429, 'model_daily_limit']);
    expect(chat().calls).toHaveLength(1);
  });

  it('ten parallel calls at 19 of 20 send exactly one request (the reservation is atomic)', async () => {
    const p = await w.person();
    const i = await install(p, ['model:call']);
    await fill(p, i, MODEL_CALLS_PER_DAY - 1);
    for (let n = 0; n < 10; n++) answer();
    // Widen the gap between the count and the insert inside the reservation (a test-only trigger), so a reservation without its lock would let every caller through.
    await w.admin.query(`CREATE OR REPLACE FUNCTION public.test_slow_reservation() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.phase = 'dispatched' AND NEW.op = 'model.call' THEN PERFORM pg_sleep(0.15); END IF; RETURN NEW; END $$`);
    await w.admin.query(`CREATE TRIGGER test_slow_reservation BEFORE INSERT ON app_bridge_calls FOR EACH ROW EXECUTE FUNCTION public.test_slow_reservation()`);
    let out: Awaited<ReturnType<typeof call>>[];
    try {
      out = await Promise.all(Array.from({ length: 10 }, () => call(p, i, { prompt: 'hi' })));
    } finally {
      await w.admin.query(`DROP TRIGGER test_slow_reservation ON app_bridge_calls`);
      await w.admin.query(`DROP FUNCTION public.test_slow_reservation()`);
    }
    expect(out.filter((r) => r.status === 200)).toHaveLength(1);
    expect(out.filter((r) => r.json.error?.code === 'model_daily_limit')).toHaveLength(9);
    expect(chat().calls).toHaveLength(1);
    expect(await w.admin.query(`SELECT count(*)::int AS n FROM app_bridge_calls WHERE account_id = $1 AND op = 'model.call' AND phase = 'dispatched'`, [p.accountId]).then((r) => r.rows[0].n)).toBe(MODEL_CALLS_PER_DAY);
  });

  it('a reinstall does not reset the daily count', async () => {
    const p = await w.person();
    const i = await install(p, ['model:call']);
    await fill(p, i, MODEL_CALLS_PER_DAY);
    await w.admin.query(`SELECT set_config('app.account_id', $1, false)`, [p.accountId]);
    let again: string;
    try {
      const cat = new AppCatalog(w.admin);
      await cat.uninstall(i.appId, p.userId);
      again = await cat.install(i.appId, p.userId, i.hash, ['model:call']);
    } finally {
      await w.admin.query(`SELECT set_config('app.account_id', '', false)`);
    }
    expect(again).not.toBe(i.installId);
    answer();
    const r = await call(p, { ...i, installId: again }, { prompt: 'hi' });
    expect([r.status, r.json.error?.code]).toEqual([429, 'model_daily_limit']);
    expect(chat().calls).toHaveLength(0);
  });

  it('if the reservation cannot be written nothing is sent', async () => {
    const p = await w.person();
    const i = await install(p, ['model:call']);
    const spy = vi.spyOn(AppBridgeStore.prototype, 'reserveModelCall').mockRejectedValue(new Error('db down'));
    try {
      answer();
      const r = await call(p, i, { prompt: 'hi' });
      expect([r.status, r.json.error?.code]).toEqual([503, 'audit_unavailable']);
      expect(chat().calls).toHaveLength(0);
    } finally {
      spy.mockRestore();
    }
  });

  it('a gateway failure is a fixed answer, is recorded as an error that counts, and a refusing gateway is named', async () => {
    const p = await w.person();
    const i = await install(p, ['model:call']);
    chat().replies.push({ kind: 'status', status: 500, errorType: 'api_error', message: 'upstream broke' });
    const r = await call(p, i, { prompt: 'hi' });
    expect([r.status, r.json.error?.code]).toEqual([502, 'provider_error']);
    expect(r.text).not.toContain('upstream broke');
    chat().replies.push({ kind: 'status', status: 400, errorType: 'invalid_request_error', message: 'No providers that disallow prompt training available for model: x' });
    expect((await call(p, i, { prompt: 'hi' })).json.error?.code).toBe('no_training_provider');
    expect((await rows(p)).map((r) => [r.outcome, r.error_code])).toEqual([['error', 'provider_error'], ['error', 'no_training_provider']]); // both were sent, so both are error rows
    expect(await w.admin.query(`SELECT count(*)::int AS n FROM app_bridge_calls WHERE account_id = $1 AND op = 'model.call' AND phase = 'dispatched'`, [p.accountId]).then((r) => r.rows[0].n)).toBe(2); // each left a reservation
  });

  it('the key and the prompt appear in no response, record, log or error report, even when the gateway echoes them', async () => {
    const reports = captureReports();
    const p = await w.person({ tag: 'canarykey' });
    const i = await install(p, ['model:call']);
    const seen: string[] = [];
    answer(`echo ${p.key}`);
    seen.push((await call(p, i, { prompt: CANARY_PROMPT })).text);
    chat().replies.push({ kind: 'status', status: 500, errorType: 'api_error', message: `broke for ${p.key} on ${CANARY_PROMPT}` });
    seen.push((await call(p, i, { prompt: CANARY_PROMPT })).text);
    chat().replies.push({ kind: 'status', status: 401, errorType: 'authentication_error', message: `bad ${p.key}` });
    seen.push((await call(p, i, { prompt: CANARY_PROMPT })).text);
    seen.push(JSON.stringify((await w.admin.query(`SELECT * FROM app_bridge_calls WHERE account_id = $1`, [p.accountId])).rows), reports.everything());
    const hay = seen.join('\n');
    for (const s of slices(p.key)) expect(hay.includes(s), `a slice of the key leaked: ${s}`).toBe(false);
    for (const s of slices(CANARY_PROMPT)) expect(hay.includes(s), `a slice of the prompt leaked: ${s}`).toBe(false);
  });
});
