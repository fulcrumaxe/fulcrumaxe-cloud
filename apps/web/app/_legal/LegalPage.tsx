/** @jsxRuntime automatic */
/** @jsxImportSource react */
import type { ReactNode } from "react";
import { hasLegalPlaceholders } from "../../lib/legal";

/** One shell for both legal pages. A draft banner shows while the owner's details are still placeholders. */
export function LegalPage({ title, updated, children }: { title: string; updated: string; children: ReactNode }) {
  return (
    <main>
      {hasLegalPlaceholders() ? (
        <p role="note" data-testid="legal-draft">
          Draft: the details marked [OWNER: ...] are still to be filled in.
        </p>
      ) : null}
      <h1>{title}</h1>
      <p>Last updated {updated}.</p>
      {children}
    </main>
  );
}
