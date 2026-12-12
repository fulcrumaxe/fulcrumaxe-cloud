/** @jsxRuntime automatic */
/** @jsxImportSource react */
import type { ReactNode } from "react";
import { hasLegalPlaceholders } from "../../lib/legal";

/** One shell for the legal pages. A draft banner shows while the owner's details are still placeholders; a versioned page prints its id. */
export function LegalPage({ title, updated, version, children }: { title: string; updated: string; version?: string; children: ReactNode }) {
  return (
    <main>
      {hasLegalPlaceholders() ? (
        <p role="note" data-testid="legal-draft">
          Draft: the details marked [OWNER: ...] are still to be filled in.
        </p>
      ) : null}
      <h1>{title}</h1>
      <p>Last updated {updated}.</p>
      {version ? <p data-testid="legal-version">Version {version}, in effect from {updated}.</p> : null}
      {children}
    </main>
  );
}
