import type { EnvelopeRaiser } from "@fx/core/src/decisions/envelopeRaise.js";
import { weekRenewedAskSql } from "@fx/core/src/decisions/spendAskState.js";
import { auditEnvelopeChanged, currentEnvelope, EnvelopeWriteError, itemEnvelopeId, writeEnvelopeVersion } from "@fx/spend";
import type { EnvelopeScope } from "@fx/spend";

/** What a version written again with the same amount carries over from the one it repeats. */
async function keptTerms(client: Parameters<EnvelopeRaiser>[0], accountId: string, envelopeId: string, version: number) {
  const row = (await client.query<{ estimate_usd: string | null; margin_pct: string | null }>("SELECT estimate_usd, margin_pct FROM approval_envelopes WHERE account_id = $1 AND id = $2 AND version = $3", [accountId, envelopeId, version])).rows[0];
  return { keepAmount: true, estimateUsd: row?.estimate_usd == null ? null : Number(row.estimate_usd), marginPct: row?.margin_pct == null ? null : Number(row.margin_pct) };
}

/**
 * Applies a "raise the limit" answer on the answer's own transaction (the person's session, so the new version's author is that person and the write policy
 * requires an owner or admin).
 *
 * - Bound to the question: it writes only while the item's envelope is still at the version the ask was raised for (the `envelope_pause_asks` row). A limit
 *   lowered, voided or raised since then makes the old question stale (`stale`), so an old ask can never put a limit back.
 * - A limit that already reaches the shown figure is `already_covered`, whatever its version: the amount does not change, and the answer closes the question so the item goes on.
 *   When that limit is still the version the question was asked under, the same amount is written again as the next version: the version is marked as asked, so without
 *   it the next real refusal would raise no question and the item would wait with nothing to answer.
 * - The write is pinned to that version (`fromVersion`), so an edit that commits between the check and the write collides on the version key and is `conflict`, never overwritten.
 * - It writes exactly the limit the person was shown, never more, through the settings writer, so the account's monthly budget cap applies
 *   (`over_account_budget` rolls the answer back and keeps the ask open).
 * - It writes the same `envelope.changed` audit row a settings edit writes (both versions, both amounts; the actor is the session's).
 * - Losing the race for the next version to a settings edit is `conflict`, not a crash.
 */
export const createItemEnvelopeRaiser = (isOperatorAccount: (accountId: string) => boolean): EnvelopeRaiser => async (client, facts) => {
  const envelopeId = await itemEnvelopeId(client, facts.accountId, facts.workItemId);
  const current = envelopeId === null ? null : await currentEnvelope(client, facts.accountId, envelopeId);
  if (envelopeId === null || current === null) return "no_envelope";
  const asked = (
    await client.query<{ envelope_version: number }>("SELECT envelope_version FROM envelope_pause_asks WHERE account_id = $1 AND ask_id = $2 AND work_item_id = $3 AND envelope_id = $4", [facts.accountId, facts.askId, facts.workItemId, envelopeId])
  ).rows[0];
  if (!asked) return "stale";
  const covered = current.amountUsd >= facts.limitUsd;
  const row = (await client.query<{ scope: EnvelopeScope; repo_id: string | null }>("SELECT scope, repo_id FROM approval_envelopes WHERE account_id = $1 AND id = $2 AND version = $3", [facts.accountId, envelopeId, current.version])).rows[0];
  if (!row) return "no_envelope";
  // The week's limit is the account's own setting, with its own confirmation: an answer about one item never raises it, and a limit changed to less than the
  // figure is still "raise it where it is set". A question from an earlier week has had its renewal: the answer closes it, writes no limit, and the item is tried again.
  if (!covered && row.scope === "weekly_autostart") {
    const renewed = await client.query(`SELECT 1 FROM decision_asks a WHERE a.account_id = $1 AND a.id = $2 AND ${weekRenewedAskSql("a")}`, [facts.accountId, facts.askId]);
    return renewed.rows.length > 0 ? "already_covered" : "weekly_limit";
  }
  if (asked.envelope_version !== current.version) return covered ? "already_covered" : "stale";
  const amountUsd = covered ? current.amountUsd : facts.limitUsd;
  const keep = covered ? await keptTerms(client, facts.accountId, envelopeId, current.version) : {};
  let written: { version: number };
  try {
    written = await writeEnvelopeVersion(client, { accountId: facts.accountId, envelopeId, scope: row.scope, repoId: row.repo_id, amountUsd, ...keep, fromVersion: current.version, operator: isOperatorAccount(facts.accountId) });
  } catch (err) {
    if (err instanceof EnvelopeWriteError && err.code === "over_account_budget") return "over_account_budget";
    if (err instanceof EnvelopeWriteError && err.code === "version_conflict") return "conflict";
    throw err;
  }
  await auditEnvelopeChanged(client, {
    envelope_id: envelopeId,
    scope: row.scope,
    repo_id: row.repo_id,
    from_version: current.version,
    to_version: written.version,
    from: current.amountUsd,
    to: amountUsd,
  });
  return covered ? "already_covered" : "raised";
};

/** The raiser for a caller that has no operator setting to read (the tests): an account is then not an operator, the stricter reading for money. The composition root uses the factory. */
export const raiseItemEnvelope: EnvelopeRaiser = createItemEnvelopeRaiser(() => false);
