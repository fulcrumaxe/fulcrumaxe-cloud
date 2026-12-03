import { SURFACES } from "@fx/features/src/surfaces.js";
import type { AccountLookup, AuditRow, SettingRow, SurfacesPageData } from "../../lib/surfaces";
import { ChangeForm } from "./ChangeForm";

/**
 * The Surfaces page, as plain markup. Every value that came from the database or from the address bar is a React text child, so
 * the browser gets it escaped; nothing here builds HTML from a string.
 */

const ACTION_LABELS: Record<string, string> = {
  "surface.environment_set": "Set for the environment",
  "surface.environment_cleared": "Setting removed for the environment",
  "surface.account_set": "Set for one account",
  "surface.account_cleared": "Setting removed for one account",
};

const labelOf = (key: string | null): string => (key === null ? "" : (SURFACES.find((s) => s.key === key)?.label ?? key));
const onOff = (v: boolean): string => (v ? "on" : "off");

/** `2026-12-03T14:05:00.000Z` becomes `2026-12-03 14:05 UTC`. */
export const formatWhen = (isoString: string): string => (/^\d{4}-\d\d-\d\dT\d\d:\d\d/.test(isoString) ? `${isoString.slice(0, 10)} ${isoString.slice(11, 16)} UTC` : isoString);

export type AccountView =
  | { kind: "none" }
  | { kind: "invalid"; typed: string }
  | { kind: "unknown"; accountId: string }
  | { kind: "found"; lookup: AccountLookup };

export interface SurfacesViewProps {
  data: SurfacesPageData;
  account: AccountView;
}

function EnvironmentSection({ rows }: { rows: SettingRow[] }) {
  return (
    <section aria-labelledby="env-heading">
      <h2 id="env-heading">This environment</h2>
      <p>A surface with no setting here follows its default, shown in the last column. A change reaches every running instance within 30 seconds. Turning a surface off stops new starts only; work already running finishes.</p>
      <table>
        <thead>
          <tr>
            <th scope="col">Surface</th>
            <th scope="col">State here</th>
            <th scope="col">Changed</th>
            <th scope="col">Reason</th>
            <th scope="col">Change</th>
            <th scope="col">Default (production / staging / dev)</th>
          </tr>
        </thead>
        <tbody>
          {SURFACES.map((s) => {
            const row = rows.find((r) => r.surfaceKey === s.key);
            return (
              <tr key={s.key}>
                <th scope="row">
                  {s.label}
                  <br />
                  <small>{s.description}</small>
                </th>
                <td>{s.alwaysOn === true ? "Always on" : row ? row.state : "No setting"}</td>
                <td>{row ? `${row.changedByName ?? "A staff member"}, ${formatWhen(row.changedAt)}` : ""}</td>
                <td>{row ? row.reason : ""}</td>
                <td>
                  {s.alwaysOn === true ? (
                    "Cannot be changed"
                  ) : (
                    <ChangeForm scope="environment" surfaceKey={s.key} surfaceLabel={s.label} hasSetting={row !== undefined} />
                  )}
                </td>
                <td>
                  {onOff(s.defaults.production)} / {onOff(s.defaults.staging)} / {onOff(s.defaults.dev)}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </section>
  );
}

function AccountSection({ account }: { account: AccountView }) {
  return (
    <section aria-labelledby="account-heading">
      <h2 id="account-heading">One account</h2>
      <p>Paste an account id to see its overrides. An override beats this environment&apos;s setting for that account only.</p>
      <form method="get" action="/surfaces">
        <label>
          Account id{" "}
          <input type="text" name="account" defaultValue={account.kind === "invalid" ? account.typed : account.kind === "none" ? "" : account.kind === "unknown" ? account.accountId : account.lookup.accountId} size={40} />
        </label>{" "}
        <button type="submit">Look up</button>
      </form>
      {account.kind === "invalid" ? <p role="alert">That is not an account id. It looks like 8-4-4-4-12 hexadecimal characters.</p> : null}
      {account.kind === "unknown" ? <p role="alert">No account has that id.</p> : null}
      {account.kind === "found" ? <AccountTable lookup={account.lookup} /> : null}
    </section>
  );
}

function AccountTable({ lookup }: { lookup: AccountLookup }) {
  return (
    <>
      <p>
        Account <code>{lookup.accountId}</code>
        {lookup.overrides.length === 0 ? " has no overrides yet." : ` has ${lookup.overrides.length} override${lookup.overrides.length === 1 ? "" : "s"}.`}
      </p>
      <table>
        <thead>
          <tr>
            <th scope="col">Surface</th>
            <th scope="col">Override</th>
            <th scope="col">Changed</th>
            <th scope="col">Reason</th>
            <th scope="col">Change</th>
          </tr>
        </thead>
        <tbody>
          {SURFACES.map((s) => {
            const row = lookup.overrides.find((r) => r.surfaceKey === s.key);
            return (
              <tr key={s.key}>
                <th scope="row">{s.label}</th>
                <td>{s.alwaysOn === true ? "Always on" : row ? row.state : "No override"}</td>
                <td>{row ? `${row.changedByName ?? "A staff member"}, ${formatWhen(row.changedAt)}` : ""}</td>
                <td>{row ? row.reason : ""}</td>
                <td>
                  {s.alwaysOn === true ? (
                    "Cannot be changed"
                  ) : (
                    <ChangeForm scope="account" accountId={lookup.accountId} surfaceKey={s.key} surfaceLabel={s.label} hasSetting={row !== undefined} />
                  )}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </>
  );
}

function changeText(r: AuditRow): string {
  if (r.action.endsWith("_cleared")) return r.previous ? `was ${r.previous}, setting removed` : "setting removed";
  return r.previous ? `${r.previous} to ${r.state ?? ""}` : `set to ${r.state ?? ""}`;
}

function AuditSection({ rows }: { rows: AuditRow[] }) {
  return (
    <section aria-labelledby="audit-heading">
      <h2 id="audit-heading">Recent changes</h2>
      {rows.length === 0 ? (
        <p>No surface has been changed yet.</p>
      ) : (
        <table>
          <thead>
            <tr>
              <th scope="col">When</th>
              <th scope="col">Who</th>
              <th scope="col">What</th>
              <th scope="col">Surface</th>
              <th scope="col">Account</th>
              <th scope="col">Change</th>
              <th scope="col">Reason</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.id}>
                <td>{formatWhen(r.createdAt)}</td>
                <td>{r.staffName ?? "A staff member"}</td>
                <td>{ACTION_LABELS[r.action] ?? r.action}</td>
                <td>{labelOf(r.surfaceKey)}</td>
                <td>{r.accountId ? <code>{r.accountId}</code> : "Whole environment"}</td>
                <td>{changeText(r)}</td>
                <td>{r.reason}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}

export function SurfacesView({ data, account }: SurfacesViewProps) {
  return (
    <main>
      <h1>Surfaces</h1>
      <p>
        <a href="/">Back to the console</a>
      </p>
      <EnvironmentSection rows={data.environment} />
      <AccountSection account={account} />
      <AuditSection rows={data.audit} />
    </main>
  );
}
