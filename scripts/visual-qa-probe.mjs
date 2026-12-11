#!/usr/bin/env node
// Visual QA live probe: ONE real call to the AI Gateway with the account's own key, to record what the gateway really answers.
//
//   AI_GATEWAY_API_KEY=<the staging account's ai_gateway key> node scripts/visual-qa-probe.mjs
//
// It sends one request with `providerOptions.gateway.disallowPromptTraining: true` (and never `zeroDataRetention`), a 1x1 PNG and a one-line question, to the
// model Visual QA uses, then prints (a) the HTTP status, (b) the provider-metadata object of the reply exactly as received (this is the shape
// packages/visual-qa/src/privacy.ts reads: confirm or correct its assumed `gateway.routing.finalProvider` / `attempts[]`), (c) the usage counts, and
// (d) for a refusal, the gateway's own message. The key is read from the environment only and is redacted from everything printed. The output goes in the PR.
//
// It spends a few cents at most (one tiny request). It is run by hand by the Team Lead, never by CI or a test; `--print-request` prints the request
// (key redacted) and sends nothing.

const MODEL = 'deepseek/deepseek-v4-flash-vision-exp';
const URL_ = 'https://ai-gateway.vercel.sh/v1/chat/completions';
const PNG_1X1 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==';

const key = process.env.AI_GATEWAY_API_KEY ?? '';
const printOnly = process.argv.includes('--print-request');
if (!printOnly && key === '') {
  console.error('Set AI_GATEWAY_API_KEY to the staging account\'s ai_gateway key (it is never printed).');
  process.exit(2);
}

const redact = (text) => (key === '' ? text : String(text).split(key).join('[key redacted]'));
const body = {
  model: MODEL,
  max_tokens: 200,
  messages: [{ role: 'user', content: [{ type: 'text', text: 'Describe this image in one short sentence.' }, { type: 'image_url', image_url: { url: `data:image/png;base64,${PNG_1X1}` } }] }],
  providerOptions: { gateway: { disallowPromptTraining: true } },
};

if (printOnly) {
  console.log(redact(JSON.stringify({ url: URL_, headers: { Authorization: 'Bearer [key redacted]' }, body }, null, 2)));
  process.exit(0);
}

const res = await fetch(URL_, { method: 'POST', headers: { Authorization: `Bearer ${key}`, 'content-type': 'application/json', 'user-agent': 'fulcrumaxe-cloud/visual-qa-probe 0.1' }, body: JSON.stringify(body), redirect: 'error' });
const text = await res.text();
let json = null;
try {
  json = JSON.parse(text);
} catch {
  // not JSON: printed raw below
}
console.log(`HTTP ${res.status}`);
if (json === null) {
  console.log(redact(text).slice(0, 2000));
} else if (res.ok) {
  console.log('completion:', redact(JSON.stringify(json.choices?.[0]?.message ?? null)));
  console.log('usage:', redact(JSON.stringify(json.usage ?? null)));
  console.log('provider metadata (as received):', redact(JSON.stringify(json.choices?.[0]?.message?.provider_metadata ?? json.choices?.[0]?.message?.providerMetadata ?? json.provider_metadata ?? json.providerMetadata ?? null, null, 2)));
  console.log('other top-level keys:', Object.keys(json).join(', '));
} else {
  console.log('refusal or error (as received):', redact(JSON.stringify(json, null, 2)).slice(0, 2000));
}
console.log('response headers with a routing or provider name:', redact(JSON.stringify([...res.headers].filter(([k]) => /provider|gateway|route|model/i.test(k)))));
