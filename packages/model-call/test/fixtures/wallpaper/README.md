# Recorded gateway fixture slot (wallpaper image model)

`recorded-reply.json` is NOT in the tree until the Team Lead records it, after the PR merges: one real call to `google/gemini-nano-banana-3` on the owner's staging gateway key
(a few cents, owner ruling 7), then redacted. Until it exists, `test/wallpaperTurn.test.ts` runs its replay test as skipped and the strict fake answers
in the documented, hand-shaped form (`wallpaperReply` in `test/helpers/visionGateway.ts`).

Shape of the file:

```json
{
  "request_headers_seen": ["authorization", "content-type", "user-agent"],
  "reply": { "status": 200, "json": { "choices": [{ "message": { "images": [{ "image_url": { "url": "data:image/png;base64,..." } }] } }], "usage": {} } },
  "zdr_refusal": { "status": 400, "json": { "error": { "type": "no_zdr_providers_available", "message": "<the exact wording>" } } }
}
```

Redact the key and the request id. If the image is over 1 MiB, keep the envelope and replace the image with a real 256 px PNG from the same run. `zdr_refusal` is optional;
when present, the test checks `isNoZdrAnswer` matches it (the matcher is already exact: it keys on `error.type`).
