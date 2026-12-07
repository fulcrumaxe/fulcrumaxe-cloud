import type { Pool } from "pg";
import { artifactTurn, type ModelCallCtx } from "@fx/model-call";
import { PgBundleStore } from "@fx/db/src/appBlobs.js";
import { AppCatalog, appCatalogCode } from "@fx/db/src/appCatalog.js";
import { withTenant } from "@fx/db/src/withTenant.js";
import { ARTIFACT_SKILL, ARTIFACT_SKILL_VERSION } from "./skill.js";
import { ARTIFACT_MAX_BYTES, validateArtifact, type ArtifactCheck } from "./validate.js";

const MAX_REQUEST_CHARS = 2000;
/** About 256 KB of text is at most this many output tokens; the model is held to it so a runaway answer is cut off rather than billed. */
const MAX_OUTPUT_TOKENS = 64_000;

type Usage = { inputTokens: number; outputTokens: number } | null;
export type ValidArtifact = Extract<ArtifactCheck, { ok: true }>;

export interface GenerateInput {
  /** What the user asked for, in their words. */
  request: string;
  /** The artifact's name as shown in the workspace (checked against the manifest rules). */
  name: string;
  /** Script or stylesheet hosts the caller explicitly allows; empty by default. */
  declaredHosts?: readonly string[];
}
export type GenerateResult = { kind: "ok"; check: ValidArtifact; usage: Usage; skillVersion: string } | { kind: "refused"; code: string; detail: string; usage: Usage };

/** A model reply longer than this is refused before anything reads it: the page cap plus room for the fence and a little talk around it. */
export const MAX_REPLY_CHARS = ARTIFACT_MAX_BYTES + 4096;
const FENCE = "```";
const FENCE_INFO_RE = /^(?:html)?[ \t]*\r?\n/i;

/**
 * The model's answer is one fenced html block; anything else around it is dropped, a missing block is a refusal. Linear: the input length is capped first, and the
 * fences are found with `indexOf` (no lazy match that re-scans to the end for each unclosed fence). A reply over `MAX_REPLY_CHARS` gives null.
 */
export function extractHtml(text: string): string | null {
  if (text.length > MAX_REPLY_CHARS) return null;
  for (let open = text.indexOf(FENCE); open !== -1; open = text.indexOf(FENCE, open + 1)) {
    const info = FENCE_INFO_RE.exec(text.slice(open + FENCE.length, open + FENCE.length + 64));
    if (info === null) continue;
    const start = open + FENCE.length + info[0].length;
    const close = text.indexOf("\n" + FENCE, start);
    // No closing fence after this opening means none after any later one either.
    if (close === -1) break;
    return text.slice(start, close).replace(/\r$/, "");
  }
  return /^\s*(?:<!doctype html|<html)/i.test(text) ? text : null;
}

/**
 * Chat request to a validated bundle. The model call goes through `artifactTurn`: the account's own AI Gateway key, the training opt-out on the request, one request, no retry.
 * Nothing is saved here. A model failure throws the model-call error unchanged (key removed, over budget, no provider): the caller shows which, and the artifact keeps its last good version.
 */
export async function generateArtifact(ctx: ModelCallCtx, input: GenerateInput): Promise<GenerateResult> {
  const request = input.request.trim();
  if (request === "" || request.length > MAX_REQUEST_CHARS) return { kind: "refused", code: "bad_request", detail: `the request must be 1 to ${MAX_REQUEST_CHARS} characters`, usage: null };
  const turn = await artifactTurn(ctx, { role: "artifact-builder", system: ARTIFACT_SKILL, user: request, maxOutputTokens: MAX_OUTPUT_TOKENS, timeoutMs: 120_000 });
  if (turn.text.length > MAX_REPLY_CHARS) return { kind: "refused", code: "too_large", detail: `the model reply is over the ${ARTIFACT_MAX_BYTES} byte page limit`, usage: turn.usage };
  const html = extractHtml(turn.text);
  if (html === null) return { kind: "refused", code: "no_page", detail: "the model did not return a page", usage: turn.usage };
  const check = validateArtifact(html, input.name, { declaredHosts: input.declaredHosts ?? [], description: `Made by chat (skill ${ARTIFACT_SKILL_VERSION})` });
  if (!check.ok) return { kind: "refused", code: check.code, detail: check.detail, usage: turn.usage };
  return { kind: "ok", check, usage: turn.usage, skillVersion: ARTIFACT_SKILL_VERSION };
}

export type SaveResult = { kind: "saved"; appId: string; versionId: string } | { kind: "refused"; code: string };

/**
 * Saves a validated artifact as a front-end-only app through the existing catalogue: blob store, `app_create` (the plan limit applies), `app_version_create` as the account user.
 * One transaction, so a refusal (`app_limit_reached`, ...) leaves nothing behind. The version is PENDING like every other: approving and installing stay the owner's, in the shell.
 */
export async function saveArtifact(pool: Pool, accountId: string, userId: string, check: ValidArtifact, limit: number): Promise<SaveResult> {
  try {
    return await withTenant(pool, accountId, userId, async (client) => {
      await new PgBundleStore(client).put(check.bytes, check.files[0]!.contentType);
      const cat = new AppCatalog(client);
      const appId = await cat.create(check.manifest.name, userId, limit);
      const versionId = await cat.createVersion(appId, userId, { version: check.manifest.version, manifest: check.manifest, bundleSha256: check.versionHash, files: check.files });
      return { kind: "saved" as const, appId, versionId };
    });
  } catch (e) {
    const code = appCatalogCode(e);
    if (code) return { kind: "refused", code };
    throw e;
  }
}
