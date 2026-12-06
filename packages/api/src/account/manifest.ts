/**
 * PH-3.13 H6a (D#454 item 6): the one list of what "Download my data" contains. Each entry names a table, the columns that
 * leave, and how its rows are found. Nothing is read that is not named here, so a new column never reaches an export by
 * accident. Tables that are left out are in `test/helpers/excludedTables.ts` (a test fixture: the static guard on this folder forbids some table names here); the tests fail when a table is in neither.
 *
 * Never listed, whatever the table: a column whose name matches `FORBIDDEN_COLUMN` (secrets, hashes, ciphertext, nonces,
 * wrapped or key-encryption values), wrapped keys, token hashes, signing secrets, sessions, rate-limit rows, invitee emails
 * and anything of another account. Model-key and token entries carry connection metadata only. No column of type `bytea` is ever
 * listed (the test reads each entry's real column types).
 */
export interface ExportEntry {
  /** The key the rows come out under in the file. */
  key: string;
  /** The table that holds the rows (what the coverage test checks). */
  table: string;
  /** `FROM` clause: the table, plus a join when a column comes from a second table. The first alias-free name is `table`. */
  from: string;
  /** Output column names. Each is `name` or `alias.name`; only the part after the dot reaches the file. */
  columns: readonly string[];
  /** Column the account's rows are matched on, spelled as it appears in `from`. */
  accountColumn: string;
  /** The account's audit trail: read page by page through `listAuditLog` (the tenant-scoped read function), never by SQL from here. The other fields are then unused. */
  audit?: true;
  /** A SQL expression that is unique per row of this entry, by which the rows are paged and ordered (compared as text, byte order). */
  orderBy: string;
}

/** A column name that must never appear in a manifest entry (D#454 SE7). */
export const FORBIDDEN_COLUMN = /secret|hash|ciphertext|nonce|^wrapped_|^kek_|password|token_|_token$|email|_sealed|_ct$|sha256|fingerprint|user_code/i;

const own = (table: string, columns: readonly string[], key = table): ExportEntry => ({
  key,
  table,
  from: table,
  columns,
  accountColumn: "account_id",
  orderBy: "id",
});

export const EXPORT_MANIFEST: readonly ExportEntry[] = [
  { ...own("accounts", [
    "id", "plan", "status", "created_at", "updated_at", "deleted_at", "share_public_figures", "model_budget_usd_month",
    "compute_cap_usd_month", "terms_accepted_at", "terms_policy_version", "stripe_cancel_at_period_end", "stripe_current_period_end",
  ]), accountColumn: "id" },
  // Members by sign-in name and role only: no email, no id of the GitHub account.
  {
    key: "members",
    table: "account_members",
    from: "account_members m JOIN users u ON u.id = m.user_id",
    columns: ["m.id", "m.user_id", "u.github_login", "m.role", "m.created_at"],
    accountColumn: "m.account_id",
    orderBy: "m.id",
  },
  own("installations", ["id", "gh_installation_id", "app_kind", "created_at"]),
  own("repos", ["id", "installation_id", "gh_repo_id", "gh_owner", "gh_name", "product", "settings", "execution_mode", "created_at", "updated_at"]),
  own("model_connections", ["id", "provider", "status", "backend", "credential_kind", "last_validated_at", "created_at", "updated_at"]),
  own("run_limits", ["id", "role", "max_run_minutes", "max_model_calls", "per_run_usd", "max_turns", "silence_minutes", "auto_resume", "created_at", "updated_at"]),
  own("discussions", ["id", "number", "repo_id", "kind", "title", "visibility", "root_work_item_id", "created_at", "closed_at", "deleted_at"]),
  own("discussion_comments", ["id", "discussion_id", "reply_to_id", "author_kind", "author_user_id", "author_gh_login", "role", "body", "created_at", "edited_at", "deleted_at"]),
  own("work_items", ["id", "repo_id", "kind", "gh_number", "state", "stage", "title", "priority", "discussion_id", "parent_id", "created_at", "updated_at"]),
  own("agent_runs", ["id", "work_item_id", "role", "runtime", "status", "model", "tokens_in", "tokens_out", "usd", "head_sha", "execution_mode", "created_at", "started_at", "ended_at"]),
  own("run_events", ["id", "run_id", "seq", "kind", "payload", "created_at"]),
  own("ledger", ["id", "kind", "source", "usd", "run_id", "budget", "reason", "created_at"]),
  own("memory_entries", ["id", "scope", "scope_ref", "kind", "body", "why", "author_kind", "provenance", "status", "created_by", "approved_by", "approved_at", "expires_at", "deleted_at", "version", "supersedes_id", "created_at", "updated_at"]),
  own("interview_sessions", ["id", "created_by", "status", "manifest_id", "manifest_version", "repo_id", "answers", "followups", "spent_usd", "turn_count", "project_discussion_id", "started_at", "finished_at", "updated_at"]),
  own("project_drafts", ["id", "repo_id", "source", "prd_md", "roadmap", "version", "status", "approved_by", "approved_at", "final_at", "created_at", "from_public"]),
  own("spec_versions", ["id", "work_item_id", "version", "body", "frontmatter", "source_path", "created_by_kind", "created_by_user_id", "erased_at", "created_at"]),
  { ...own("discussion_revisions", ["discussion_id", "rev", "body", "author_kind", "author_user_id", "erased_at", "created_at"]), orderBy: "discussion_id::text || ':' || lpad(rev::text, 10, '0')" },
  own("proposals", ["id", "repo_id", "gh_number", "discussion_number", "title", "summary", "state", "provenance", "origin", "estimate_usd", "decided_by_user_id", "decided_at", "reject_note", "created_at", "updated_at"]),
  { ...own("plan_milestones", ["repo_id", "key", "title", "position", "removed_at", "created_at"]), orderBy: "repo_id::text || ':' || key" },
  own("plan_tasks", ["id", "repo_id", "task_key", "milestone_key", "discussion_number", "title", "planned_prs", "status", "is_leaf", "parent_key", "owner_process", "removed_at", "created_at", "updated_at"]),
  own("role_settings", ["id", "repo_id", "role", "mode", "model", "created_at", "updated_at"]),
  own("action_rules", ["id", "repo_id", "version", "rules", "rule_count", "changed_by", "created_at"]),
  own("decision_settings", ["id", "repo_id", "decision_type", "disposition", "preset", "version", "changed_by", "created_at"]),
  { key: "audit_trail", table: "", from: "", columns: [], accountColumn: "", orderBy: "", audit: true },
];

/** The bare column name a manifest column leaves the database under. */
export const outputName = (column: string): string => column.slice(column.lastIndexOf(".") + 1);
