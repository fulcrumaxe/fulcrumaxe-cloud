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
  /**
   * The rows are read through a definer read function that scopes them to the caller's account (the table has no privilege for `app_user`).
   * `from` is that function call, `accountColumn` a column the function returns (checked a second time by the same `WHERE`), and `table` the real table the coverage test needs.
   */
  viaFunction?: true;
  /** A SQL expression that is unique per row of this entry, by which the rows are paged and ordered (compared as text, byte order). */
  orderBy: string;
}

/** A column name that must never appear in a manifest entry (D#454 SE7). */
export const FORBIDDEN_COLUMN = /secret|hash|ciphertext|nonce|^wrapped_|^kek_|password|token_|_token$|email|_sealed|_ct$|sha256|fingerprint|user_code/i;

/**
 * Named content digests that are not secrets, keyed `<entry key>.<column>`: `bundle_sha256` is the public hash of an uploaded app bundle, and the owner approves it by name.
 * It matches `FORBIDDEN_COLUMN` (sha256) and is let through only by being listed here; the rule itself is not loosened.
 */
export const ALLOWED_DIGEST_COLUMNS: ReadonlySet<string> = new Set(["app_versions.bundle_sha256"]);

/** True when an entry may not list this output column: it matches `FORBIDDEN_COLUMN` and is not a named content digest. */
export const isForbiddenColumn = (entryKey: string, column: string): boolean => FORBIDDEN_COLUMN.test(column) && !ALLOWED_DIGEST_COLUMNS.has(`${entryKey}.${column}`);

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
  { ...own("work_item_closings", ["transition_id", "work_item_id", "reason", "closed_by", "closed_at"]), orderBy: "transition_id" },
  own("machine_licences", ["id", "kind", "people_included", "servers_included", "source", "granted_at", "expires_at", "revoked_at", "revoked_cause", "replaces_id"]),
  // The account's own licence purchases as started: what was asked for and how it ended. No price and no provider id.
  { ...own("machine_checkouts", ["kind", "people_included", "licence_id", "ended_as", "created_at"]), orderBy: "created_at" },
  // The account's own servers that took a place of a licence. Not the licence text made for each: an admin may download this file, and only an owner is given a text. The file says so in its `notes`.
  { ...own("machine_licence_installations", ["licence_id", "installation", "kind", "people", "updates_until", "created_at"]), orderBy: "created_at" },
  own("agent_runs",["id", "work_item_id", "role", "runtime", "status", "model", "tokens_in", "tokens_out", "usd", "head_sha", "execution_mode", "created_at", "started_at", "ended_at"]),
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
  // The app records: read through definer functions (migration 1179) because `app_user` has no privilege on the tables. `manifest` is the app's own strict-schema declaration (names and labels of the
  // secrets it asks for, never a value) and `files` lists path, size and content digest. `app_blob_refs` stays out: its listing duplicates `files`.
  { key: "apps", table: "apps", from: "app_export_apps()", columns: ["id", "name", "created_by", "created_at"], accountColumn: "account_id", viaFunction: true, orderBy: "id" },
  {
    key: "app_versions",
    table: "app_versions",
    from: "app_export_versions()",
    columns: ["id", "app_id", "version", "manifest", "bundle_sha256", "files", "status", "source_repo_id", "source_commit", "source_path", "created_by", "created_at", "decided_by", "decided_at"],
    accountColumn: "account_id",
    viaFunction: true,
    orderBy: "id",
  },
  { key: "app_installs", table: "app_installs", from: "app_export_installs()", columns: ["id", "app_id", "version_id", "installed_by", "installed_at"], accountColumn: "account_id", viaFunction: true, orderBy: "id" },
  // The marketplace records the person made (migration 1217), read through definer functions. `check_report` is machine output staff triage from and is not exported.
  { key: "publisher_terms_acceptances", table: "publisher_terms_acceptances", from: "app_export_publisher_terms()", columns: ["terms_version", "accepted_by", "accepted_at"], accountColumn: "account_id", viaFunction: true, orderBy: "terms_version" },
  { key: "app_listings", table: "app_listings", from: "app_export_listings()", columns: ["id", "app_id", "name", "backend_kind", "created_at"], accountColumn: "account_id", viaFunction: true, orderBy: "id" },
  {
    key: "app_submissions",
    table: "app_submissions",
    from: "app_export_submissions()",
    columns: ["id", "listing_id", "version_id", "state", "terms_version", "publisher_domains", "submitted_by", "created_at", "decided_at"],
    accountColumn: "account_id",
    viaFunction: true,
    orderBy: "id",
  },
  // Generated wallpapers (D#955): the prompt and size of each saved image. The bytes (a bytea column) and their digest are never listed; the export file says so in its `notes`.
  own("account_wallpapers", ["id", "prompt", "prompt_source", "width", "height", "created_at"], "wallpapers"),
  // What a person answered about the points a post-merge check left to them (D#6), with the note they typed.
  { ...own("verify_person_answers", ["verify_row_id", "point", "merge_sha", "answer", "note", "answered_by", "answered_at"]), orderBy: "verify_row_id::text || ':' || lpad(point::text, 4, '0')" },
  { key: "audit_trail",table: "", from: "", columns: [], accountColumn: "", orderBy: "", audit: true },
];

/** The bare column name a manifest column leaves the database under. */
export const outputName = (column: string): string => column.slice(column.lastIndexOf(".") + 1);
