/**
 * The legal-entity details the Terms and Privacy pages print. They are the owner's to supply, so each comes from its own setting.
 * Production requires all four (apps/web/env-manifest.ts, so the build gate refuses a production build without them); everywhere else
 * a missing one prints a flagged "[OWNER: ...]" placeholder so a draft page can never be mistaken for a finished one.
 */
export interface LegalDetails {
  entityName: string;
  postalAddress: string;
  governingLaw: string;
  jurisdiction: string;
}

const PLACEHOLDERS: LegalDetails = {
  entityName: "[OWNER: legal entity name]",
  postalAddress: "[OWNER: postal address]",
  governingLaw: "[OWNER: governing law]",
  jurisdiction: "[OWNER: courts and jurisdiction]",
};

const pick = (value: string | undefined, fallback: string): string => (value && value.trim() !== "" ? value.trim() : fallback);

export function legalDetails(): LegalDetails {
  return {
    entityName: pick(process.env.FX_LEGAL_ENTITY_NAME, PLACEHOLDERS.entityName),
    postalAddress: pick(process.env.FX_LEGAL_ADDRESS, PLACEHOLDERS.postalAddress),
    governingLaw: pick(process.env.FX_LEGAL_GOVERNING_LAW, PLACEHOLDERS.governingLaw),
    jurisdiction: pick(process.env.FX_LEGAL_JURISDICTION, PLACEHOLDERS.jurisdiction),
  };
}

/** True while any value is still the placeholder. */
export function hasLegalPlaceholders(d: LegalDetails = legalDetails()): boolean {
  return Object.values(d).some((v) => v.startsWith("[OWNER:"));
}

/** The links the site footer carries on every page. */
export const LEGAL_FOOTER_LINKS = [
  { label: "Terms", href: "/terms" },
  { label: "Privacy", href: "/privacy" },
] as const;
