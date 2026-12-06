import { createPool } from "@fx/db/src/pool";
import type { Pool } from "pg";

let cached: Pool | undefined;

/** The web tier's app_user login (the only role that may call app_usercontent_resolve), built on first use with a small pool. */
export function usercontentPool(): Pool {
  if (!cached) {
    const url = process.env.DATABASE_URL_APP_USER;
    if (!url) throw new Error("DATABASE_URL_APP_USER must be set");
    cached = createPool(url, { max: 3, idleTimeoutMillis: 10_000, connectionTimeoutMillis: 3_000 });
    cached.on("error", () => {
      // fx-swallow-ok: a dropped idle connection is replaced by the next request
    });
  }
  return cached;
}
