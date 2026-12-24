import type { Pool } from "pg";
import { reportError } from "@fx/telemetry";

/** What one cleanup of a sandbox's saved copies did, for the record (migration 1250). Ids and the name only: nothing the provider or a repository wrote. */
export interface SnapshotCleanupNote {
  name: string;
  /** The copies a delete was answered for. */
  removed: readonly string[];
  /** Copies proven to be the sandbox's own that a replacement leaves behind. */
  leftover: readonly string[];
  /** Null outside a replacement; else whether the replacement's cleanup succeeded. */
  replaced: boolean | null;
}

/** Replacements in a row whose cleanup failed, at which the alert is raised. Raised once: at exactly this count. */
export const REPLACE_FAILURES_ALERT = 3;

export function snapshotCleanupRecord(pool: Pool): (note: SnapshotCleanupNote) => Promise<void> {
  return async (note) => {
    if (note.replaced === null && note.removed.length === 0) return;
    const { rows } = await pool.query<{ failures: number; work_item_id: string | null }>("SELECT failures, work_item_id FROM sandbox_snapshots_note($1, $2::text[], $3::text[], $4)", [note.name, note.removed, note.leftover, note.replaced]);
    const failures = rows[0]?.failures;
    if (note.replaced === false && failures === REPLACE_FAILURES_ALERT) {
      console.warn(JSON.stringify({ event: "sandbox.snapshots_alert", name: note.name, work_item_id: rows[0]?.work_item_id ?? null, failures }));
      reportError(new Error("sandbox replacement: saved copies not removed several times in a row"), { stage: "sandbox.snapshots", code: "sandbox_snapshots_not_deleted" });
    }
  };
}
