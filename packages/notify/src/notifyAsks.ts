import type { Pool } from "pg";
import { isAccountNotifyWindowOpen, listAsksDueForNotify } from "@fx/db/src/askNotify.js";
import { NOTIFY_OWED_LIMIT, listAskNotifyOwed, listEngineNotifyOwed, recordNotifyDelivery, type EngineNotifyKind, type NotifyOwed } from "@fx/db/src/engineNotify.js";
import { loadNotifyConfig } from "./config.js";
import { createResendTransport, type EmailMessage, type EmailTransport, type SendCode, type SendResult } from "./resend.js";
import { buildEmailText, type EngineMailItem, type MailRepoLinks } from "./template.js";
import { markVerifyTransaction } from "@fx/db/src/verifyMark.js";

/** One email per account per window. The window is read from the database (migrations 0932 and 1163), so concurrent or later invocations agree on it. */
export const NOTIFY_WINDOW_SECONDS = 15 * 60;
/** Resend takes at most 50 recipients on one message. */
const MAX_RECIPIENTS = 50;

export interface NotifyAsksDeps {
  /** The RECEIPT pool (app_user + receipt_writer_invoker): the only login that may call the notify definers. */
  pool: Pool;
  env?: Readonly<Record<string, string | undefined>>;
  warn: (line: string) => void;
  /** Test seam: builds the transport once the settings are known. The default is the Resend transport. */
  makeTransport?: (config: { apiKey: string }) => EmailTransport;
  windowSeconds?: number;
  /** Test seam for the hard bound on one send (default 10 s). */
  sendBoundMs?: number;
}

export interface NotifyAsksResult {
  /** Emails the provider accepted. */
  sent: number;
  /** Asks every owner and admin has now been dealt with for (first email or reminder recorded). */
  stamped: number;
  failed: number;
  disabled: boolean;
}

const EMPTY: NotifyAsksResult = { sent: 0, stamped: 0, failed: 0, disabled: false };

/**
 * Sends the emails the ask sweep and the engine events owe. What is owed is kept per person and per item (migration 1163, `notify_deliveries`): a person's row is written when THEIR
 * message is accepted by the provider (or refused for good), so a failure for one person never loses or repeats what another person already received, and a later tick sends only to
 * those still owed. Per account, inside one transaction holding a per-account advisory lock (so two overlapping ticks cannot both send): the shared 15-minute window is checked, people
 * with the same owed items share one message (counts and whole numbers only), and each row is written right after its send. A retryable provider failure keeps the rows already written,
 * leaves the rest owed and ends the account (the whole tick for a provider-wide condition). `proceed_recommended` asks are never emailed. With the key or sender unset nothing is sent or
 * stamped and exactly one fixed line is written. Never throws; lines carry counts and fixed codes only (no address, token, id or text).
 */
export async function notifyAsks(deps: NotifyAsksDeps): Promise<NotifyAsksResult> {
  const config = loadNotifyConfig(deps.env ?? process.env);
  if (!config.ok) {
    deps.warn(JSON.stringify({ event: "notify.email_disabled", reason: config.reason }));
    return { ...EMPTY, disabled: true };
  }
  const result = { ...EMPTY };
  try {
    const transport = (deps.makeTransport ?? createResendTransport)({ apiKey: config.apiKey });
    const byAccount = new Map<string, NotifyOwed[]>();
    const add = (rows: NotifyOwed[]) => {
      for (const r of rows) byAccount.set(r.accountId, [...(byAccount.get(r.accountId) ?? []), r]);
    };
    // The owed read first: it also stamps an ask nobody is owed any more, so the due list below does not show it.
    add(await listAskNotifyOwed(deps.pool));
    const askAccounts = new Set((await listAsksDueForNotify(deps.pool, 500)).filter((d) => d.timeoutOutcome !== "proceed_recommended").map((d) => d.accountId));
    // The engine kinds ride the same window and the same message. A failed read costs only the engine part of this tick; the asks still go.
    try {
      add(await listEngineNotifyOwed(deps.pool));
    } catch {
      // fx-swallow-ok: the next tick reads again; one fixed line says so
      deps.warn(JSON.stringify({ event: "notify.engine_read_failed", code: "error" }));
    }
    // An ask is due but no owner or admin is owed it: nobody to tell (as before, nothing is stamped; an address may be added).
    const noRecipients = [...askAccounts].filter((a) => !(byAccount.get(a) ?? []).some((r) => r.kind === "ask_first" || r.kind === "ask_reminder")).length;
    for (const accountId of byAccount.keys()) {
      const outcome = await notifyAccount(deps, transport, config, accountId, result);
      if (outcome === "stop") break;
    }
    if (noRecipients > 0) deps.warn(JSON.stringify({ event: "notify.no_recipients", accounts: noRecipients }));
    if (result.sent > 0) deps.warn(JSON.stringify({ event: "notify.sent", emails: result.sent, asks: result.stamped }));
  } catch {
    // fx-swallow-ok: the tick must not fail on mail; the next tick tries again for whoever is still owed
    result.failed += 1;
    deps.warn(JSON.stringify({ event: "notify.failed", code: "error" }));
  }
  return result;
}

type AccountOutcome = "done" | "skipped" | "stop";

async function notifyAccount(
  deps: NotifyAsksDeps,
  transport: EmailTransport,
  config: { from: string; appOrigin: string },
  accountId: string,
  result: NotifyAsksResult,
): Promise<AccountOutcome> {
  const client = await deps.pool.connect();
  try {
    await client.query("BEGIN");
    await markVerifyTransaction(client);
    const lock = await client.query<{ ok: boolean }>("SELECT pg_try_advisory_xact_lock(hashtext($1)) AS ok", [`notify-asks:${accountId}`]);
    if (lock.rows[0]?.ok !== true) return await end(client, "skipped");
    if (!(await isAccountNotifyWindowOpen(client, accountId, deps.windowSeconds ?? NOTIFY_WINDOW_SECONDS))) return await end(client, "skipped");

    // What is owed is read again here, for this account only, under its lock: a person removed or demoted since the tick began is not in it, and a delivery by an overlapping tick is.
    const owed = [...(await listAskNotifyOwed(client, NOTIFY_OWED_LIMIT, accountId)), ...(await listEngineNotifyOwed(client, NOTIFY_OWED_LIMIT, accountId))];
    if (owed.length === 0) {
      await client.query("COMMIT");
      return "skipped";
    }
    // One entry per person: what that person is owed. People owed exactly the same share one message.
    const people = new Map<string, { email: string; items: NotifyOwed[] }>();
    for (const o of owed) (people.get(o.userId) ?? people.set(o.userId, { email: o.email, items: [] }).get(o.userId)!).items.push(o);
    const groups = new Map<string, { to: Array<{ userId: string; email: string }>; items: NotifyOwed[] }>();
    for (const [userId, p] of [...people].sort(([, x], [, y]) => x.email.localeCompare(y.email))) {
      const key = p.items.map((i) => `${i.kind}:${i.ref}`).sort().join("|");
      (groups.get(key) ?? groups.set(key, { to: [], items: p.items }).get(key)!).to.push({ userId, email: p.email });
    }

    const askPairs = new Map<string, { total: number; done: number }>();
    for (const o of owed) if (o.kind === "ask_first" || o.kind === "ask_reminder") askPairs.set(`${o.kind}:${o.ref}`, { total: (askPairs.get(`${o.kind}:${o.ref}`)?.total ?? 0) + 1, done: 0 });
    let stoppedBy: SendCode | null = null;
    send: for (const g of groups.values()) {
      const first = g.items.filter((i) => i.kind === "ask_first").length;
      const reminder = g.items.filter((i) => i.kind === "ask_reminder").length;
      const engineKinds = [...new Set(g.items.map((i) => i.kind).filter((k): k is EngineNotifyKind => k !== "ask_first" && k !== "ask_reminder"))].sort();
      const engine: EngineMailItem[] = engineKinds.map((kind) => {
        const of = g.items.filter((i) => i.kind === kind);
        return { kind, count: of.length, nums: of.flatMap((i) => (i.num === null ? [] : [i.num])) };
      });
      const text = buildEmailText({ appOrigin: config.appOrigin, first, reminder, engine, links: repoLinks(g.items) });
      for (let i = 0; i < g.to.length; i += MAX_RECIPIENTS) {
        const chunk = g.to.slice(i, i + MAX_RECIPIENTS);
        const sent = await sendWithin(transport, deps.sendBoundMs ?? SEND_BOUND_MS, { from: config.from, to: chunk.map((c) => c.email), subject: text.subject, text: text.text });
        if (!sent.ok && sent.code !== "rejected") {
          result.failed += 1;
          deps.warn(JSON.stringify({ event: "notify.send_failed", code: sent.code }));
          // These people stay owed (no row); rows already written for earlier messages are kept, so nothing is sent twice and nothing is lost.
          stoppedBy = sent.code;
          break send;
        }
        if (!sent.ok) {
          // A 4xx the provider will not change its mind about (a malformed recipient, say): written as handled so it is not retried forever, counted, said once. It delivered nothing, so it does not open the window.
          result.failed += 1;
          deps.warn(JSON.stringify({ event: "notify.send_rejected", code: "rejected" }));
        } else {
          result.sent += 1;
        }
        for (const c of chunk) {
          for (const item of g.items) {
            if (!(await recordNotifyDelivery(client, accountId, c.userId, item.kind, item.ref, sent.ok))) continue;
            const pair = askPairs.get(`${item.kind}:${item.ref}`);
            if (pair) pair.done += 1;
          }
        }
      }
    }
    for (const p of askPairs.values()) if (p.done === p.total) result.stamped += 1;
    await client.query("COMMIT");
    return stoppedBy !== null && retryWholeTick(stoppedBy) ? "stop" : stoppedBy !== null ? "skipped" : "done";
  } catch {
    // fx-swallow-ok: rolled back below; the failure is counted and one fixed line is written, the next tick retries
    await client.query("ROLLBACK").catch(() => undefined);
    result.failed += 1;
    deps.warn(JSON.stringify({ event: "notify.failed", code: "error" }));
    return "skipped";
  } finally {
    client.release();
  }
}

/** The repos a message's items belong to, each with the items that have a card of their own (an ask, a command). Ids only. */
function repoLinks(items: readonly NotifyOwed[]): MailRepoLinks[] {
  const byRepo = new Map<string, Array<{ kind: "ask" | "command"; id: string }>>();
  for (const i of items) {
    if (i.repoId === null) continue;
    const list = byRepo.get(i.repoId) ?? byRepo.set(i.repoId, []).get(i.repoId)!;
    if (i.kind === "ask_first" || i.kind === "ask_reminder") list.push({ kind: "ask", id: i.ref });
    else if (i.kind === "command_not_confirmed") list.push({ kind: "command", id: i.ref });
  }
  return [...byRepo].map(([repoId, list]) => ({ repoId, items: list }));
}

/** The hard bound on holding the account's transaction open for the provider call. */
export const SEND_BOUND_MS = 10_000;

async function sendWithin(transport: EmailTransport, boundMs: number, message: EmailMessage): Promise<SendResult> {
  let timer: NodeJS.Timeout | undefined;
  const bound = new Promise<SendResult>((resolve) => {
    timer = setTimeout(() => resolve({ ok: false, code: "timeout" }), boundMs);
  });
  try {
    return await Promise.race([transport.send(message), bound]);
  } finally {
    clearTimeout(timer);
  }
}

const retryWholeTick = (code: SendCode): boolean => code === "rate_limited" || code === "auth" || code === "blocked";

async function end(client: { query: (sql: string) => Promise<unknown> }, outcome: AccountOutcome): Promise<AccountOutcome> {
  await client.query("ROLLBACK");
  return outcome;
}
