import type { Pool } from "pg";
import { ModelCallError, type ModelCallCtx } from "@fx/model-call";
import { PgBundleStore } from "@fx/db/src/appBlobs.js";
import { AppCatalog, appCatalogCode } from "@fx/db/src/appCatalog.js";
import { withTenant } from "@fx/db/src/withTenant.js";
import { editArtifact, type EditRefusal } from "./edit.js";
import { generateArtifact, saveArtifact, type ValidArtifact } from "./generate.js";
import { ARTIFACT_ENTRY, validateArtifact } from "./validate.js";

type Usage = { inputTokens: number; outputTokens: number } | null;

/** Why a model call could not run, and the sentence the generate button shows. */
export type ModelUnavailable = "no_key" | "over_budget" | "key_rejected" | "no_training_provider" | "model_failed" | "wrong_key_kind";
export const MODEL_UNAVAILABLE_TEXT: Record<ModelUnavailable, string> = {
  no_key: "No model key is connected, so changes by chat are off. Connect your AI Gateway key to turn them on. Your page is unchanged.",
  over_budget: "Your AI Gateway budget has run out, so changes by chat are paused until it is topped up. Your page is unchanged.",
  key_rejected: "The gateway rejected your model key. Replace the key to turn changes by chat back on. Your page is unchanged.",
  no_training_provider: "No provider can run this model without keeping your prompts for training, so no call was made. Your page is unchanged.",
  wrong_key_kind: "Changes by chat need an AI Gateway key, and the key connected here is for another provider. Connect an AI Gateway key in Settings to turn them on. Your page is unchanged.",
  model_failed: "The model could not be reached, so nothing changed. Try again in a moment. Your page is unchanged.",
};

/** Names a thrown model-call failure. Null means it is not one of the known model failures and must be rethrown. */
export function explainModelFailure(e: unknown): ModelUnavailable | null {
  if (e instanceof ModelCallError) {
    if (e.code === "credits_exhausted") return "over_budget";
    if (e.code === "key_rejected") return "key_rejected";
    if (e.code === "no_training_provider") return "no_training_provider";
    if (e.code === "unsupported_provider" || e.code === "subscription_credential") return "wrong_key_kind";
    if (e.code === "timeout" || e.code === "fetch_failed" || e.code === "http_error" || e.code === "empty_reply") return "model_failed";
    return null;
  }
  // The account has no stored connection (core's NotFoundError, thrown before any request is built).
  if (e instanceof Error && e.name === "NotFoundError" && /no connection/.test(e.message)) return "no_key";
  return null;
}

/** True when `userId` is a member of `accountId`, read as that user through the tenant scope (the save path below trusts its caller; this does not). */
export async function isAccountMember(pool: Pool, accountId: string, userId: string): Promise<boolean> {
  return withTenant(pool, accountId, userId, async (client) => {
    const r = await client.query("SELECT 1 FROM account_members WHERE account_id = $1 AND user_id = $2", [accountId, userId]);
    return (r.rowCount ?? 0) > 0;
  });
}

export interface CurrentVersion {
  versionId: string;
  version: string;
  status: "pending" | "approved";
  name: string;
  html: string;
}

/** The newest version of an app (the pending one when there is one) and its page, read through the catalogue and the blob store as the account user. Null when the app is not this account's. */
export async function loadCurrent(pool: Pool, accountId: string, userId: string, appId: string): Promise<CurrentVersion | null> {
  return withTenant(pool, accountId, userId, async (client) => {
    const row = (await new AppCatalog(client).list()).find((r) => r.appId === appId);
    if (!row) return null;
    const blob = await new PgBundleStore(client).read(row.versionId, ARTIFACT_ENTRY);
    if (!blob) return null;
    return { versionId: row.versionId, version: row.version, status: row.status, name: row.name, html: new TextDecoder().decode(blob.bytes) };
  });
}

/** The next manifest version label: patch + 1 of a `x.y.z` label, otherwise 1.0.1. */
export function nextVersion(prev: string): string {
  const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(prev);
  return m ? `${m[1]}.${m[2]}.${Number(m[3]) + 1}` : "1.0.1";
}

/**
 * Saves a validated page as a NEW pending version of an existing artifact, through the catalogue like `saveArtifact` (same blob store, same `app_version_create`, as the account user).
 * The database keeps one pending version per app, so this replaces the previous pending one; the approved version, if any, is untouched. A refusal saves nothing.
 */
export async function saveArtifactVersion(pool: Pool, accountId: string, userId: string, appId: string, check: ValidArtifact): Promise<{ kind: "saved"; versionId: string } | { kind: "refused"; code: string }> {
  try {
    return await withTenant(pool, accountId, userId, async (client) => {
      await new PgBundleStore(client).put(check.bytes, check.files[0]!.contentType);
      const versionId = await new AppCatalog(client).createVersion(appId, userId, { version: check.manifest.version, manifest: check.manifest, bundleSha256: check.versionHash, files: check.files });
      return { kind: "saved" as const, versionId };
    });
  } catch (e) {
    const code = appCatalogCode(e);
    if (code) return { kind: "refused", code };
    throw e;
  }
}

export type ChatTurnResult =
  | { kind: "saved"; appId: string; versionId: string; version: string; /** The page as it was before this turn; the chat keeps it so the turn can be undone. Null for the first turn. */ previousHtml: string | null; usage: Usage; created: boolean }
  | { kind: "refused"; code: EditRefusal | string; detail: string; usage: Usage }
  | { kind: "unavailable"; reason: ModelUnavailable; text: string };

export interface ChatTurnInput {
  /** Null on the first turn: the page is built and a new artifact made. Otherwise the artifact being changed. */
  appId: string | null;
  request: string;
  /** The artifact's name; used for a new artifact, and for the manifest of an edit. */
  name: string;
  /** The plan's app limit (plan data), used only when a new artifact is made. */
  limit: number;
}

/**
 * The workspace chat entry point: one turn. First turn builds and creates the artifact; every later turn asks the editor for anchored edits, applies them to the saved bytes and saves
 * a new pending version. Anything that does not produce a valid page (no key, over budget, a missing or ambiguous anchor, a failed check) saves nothing: the last good version stays.
 */
export async function chatTurn(pool: Pool, ctx: ModelCallCtx, accountId: string, userId: string, input: ChatTurnInput): Promise<ChatTurnResult> {
  try {
    if (!(await isAccountMember(pool, accountId, userId))) return { kind: "refused", code: "app_not_found", detail: "there is no such artifact", usage: null };
    if (input.appId === null) {
      const g = await generateArtifact(ctx, { request: input.request, name: input.name });
      if (g.kind !== "ok") return { kind: "refused", code: g.code, detail: g.detail, usage: g.usage };
      const s = await saveArtifact(pool, accountId, userId, g.check, input.limit);
      if (s.kind === "refused") return { kind: "refused", code: s.code, detail: "the artifact was not saved", usage: g.usage };
      return { kind: "saved", appId: s.appId, versionId: s.versionId, version: g.check.manifest.version, previousHtml: null, usage: g.usage, created: true };
    }
    const cur = await loadCurrent(pool, accountId, userId, input.appId);
    if (cur === null) return { kind: "refused", code: "app_not_found", detail: "there is no such artifact", usage: null };
    const e = await editArtifact(ctx, { request: input.request, html: cur.html, name: cur.name, version: nextVersion(cur.version) });
    if (e.kind !== "ok") return { kind: "refused", code: e.code, detail: e.detail, usage: e.usage };
    const s = await saveArtifactVersion(pool, accountId, userId, input.appId, e.check);
    if (s.kind === "refused") return { kind: "refused", code: s.code, detail: "the new version was not saved", usage: e.usage };
    return { kind: "saved", appId: input.appId, versionId: s.versionId, version: e.check.manifest.version, previousHtml: cur.html, usage: e.usage, created: false };
  } catch (err) {
    const reason = explainModelFailure(err);
    if (reason === null) throw err;
    return { kind: "unavailable", reason, text: MODEL_UNAVAILABLE_TEXT[reason] };
  }
}

/**
 * Undo one turn: saves the page as it was before the turn (`previousHtml` from that turn's result) as a new pending version. Undo is itself a version, so it can be undone too, and it makes
 * no model call. The page is checked again like any other, so the chat client cannot use it to save something the validator would refuse.
 */
export async function undoTurn(pool: Pool, accountId: string, userId: string, appId: string, previousHtml: string): Promise<{ kind: "saved"; versionId: string; version: string } | { kind: "refused"; code: string }> {
  if (!(await isAccountMember(pool, accountId, userId))) return { kind: "refused", code: "app_not_found" };
  const cur = await loadCurrent(pool, accountId, userId, appId);
  if (cur === null) return { kind: "refused", code: "app_not_found" };
  const version = nextVersion(cur.version);
  const check = validateArtifact(previousHtml, cur.name, { description: "Restored by undo", version });
  if (!check.ok) return { kind: "refused", code: check.code };
  const s = await saveArtifactVersion(pool, accountId, userId, appId, check);
  return s.kind === "saved" ? { kind: "saved", versionId: s.versionId, version } : s;
}
