import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { opsPool } from "../../lib/db";
import { requireStaff } from "../../lib/requireStaff";
import { isAccountId, lookupAccount, readSurfacesPage } from "../../lib/surfaces";
import { SurfacesView, type AccountView } from "./SurfacesView";

export const dynamic = "force-dynamic";

/** Staff only: the redirect to sign-in comes before any read. `?account=<id>` looks one account up. */
export default async function SurfacesPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const pool = opsPool();
  const staff = await requireStaff(await headers(), pool);
  if (!staff) redirect("/login");
  const raw = (await searchParams).account;
  const typed = (Array.isArray(raw) ? raw[0] : raw)?.trim() ?? "";
  const data = await readSurfacesPage(pool, staff.staffId);
  let account: AccountView = { kind: "none" };
  if (typed !== "") {
    if (!isAccountId(typed)) account = { kind: "invalid", typed: typed.slice(0, 80) };
    else {
      const lookup = await lookupAccount(pool, staff.staffId, typed);
      account = lookup ? { kind: "found", lookup } : { kind: "unknown", accountId: typed };
    }
  }
  return <SurfacesView data={data} account={account} />;
}
