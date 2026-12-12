/** @jsxRuntime automatic */
/** @jsxImportSource react */
import { readFileSync } from "node:fs";
import path from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { NO_REFUNDS_STATEMENT, noRefundsCheckoutLine, privacyUrlFromEnv, termsUrlFromEnv } from "@fx/billing";
import { PUBLISHER_SUBMISSION_LIMITS, PUBLISHER_TERMS_EFFECTIVE_DATE, PUBLISHER_TERMS_PATH, PUBLISHER_TERMS_VERSION } from "@fx/app-manifest";
import PrivacyPage, { dynamic as privacyDynamic } from "../app/privacy/page";
import PublisherTermsPage, { dynamic as publisherDynamic } from "../app/publisher-terms/page";
import TermsPage, { dynamic as termsDynamic } from "../app/terms/page";
import { Footer } from "@fx/design/react";
import { ENV_MANIFEST } from "../env-manifest";
import { evaluateEnv } from "../lib/env/check";
import { LEGAL_FOOTER_LINKS, hasLegalPlaceholders } from "../lib/legal";
import { completeEnv } from "./support/envFixtures";

const LEGAL_NAMES = ["FX_LEGAL_ENTITY_NAME", "FX_LEGAL_ADDRESS", "FX_LEGAL_GOVERNING_LAW", "FX_LEGAL_JURISDICTION"];

afterEach(() => vi.unstubAllEnvs());

describe("Terms and Privacy pages", () => {
  it("are read per request, so a setting change shows without a rebuild", () => {
    expect(termsDynamic).toBe("force-dynamic");
    expect(privacyDynamic).toBe("force-dynamic");
  });

  it("the terms state the subscription, renewal and no-refund wording exactly as checkout does", () => {
    const html = renderToStaticMarkup(<TermsPage />);
    expect(html).toContain(NO_REFUNDS_STATEMENT);
    expect(noRefundsCheckoutLine("https://x.test/terms")).toContain(NO_REFUNDS_STATEMENT);
    expect(html).toContain("renew automatically");
    for (const section of ["Acceptable use", "Liability", "Termination", "Changes to these terms", "Governing law"]) {
      expect(html).toContain(section);
    }
  });

  it("the privacy policy names every processor and the no-training commitment", () => {
    const html = renderToStaticMarkup(<PrivacyPage />);
    for (const name of ["GitHub", "Stripe", "Anthropic", "OpenAI", "Vercel", "Neon", "Hetzner", "Resend"]) expect(html).toContain(name);
    expect(html).toContain("do not use your code or content to train AI models");
  });

  it("the pages stand alone: no reference to another company's terms", () => {
    for (const html of [renderToStaticMarkup(<TermsPage />), renderToStaticMarkup(<PrivacyPage />)]) {
      expect(html).not.toContain("formalhosting");
      expect(html).not.toContain("[OWNER: confirm");
    }
  });

  it("makes no deletion promise the code does not keep, and states the real retention periods", () => {
    const terms = renderToStaticMarkup(<TermsPage />);
    const privacy = renderToStaticMarkup(<PrivacyPage />);
    for (const html of [terms, privacy]) {
      expect(html).not.toContain("permanently deleted");
      expect(html).toContain("at least 30 days");
    }
    expect(privacy).toContain("Engine events are deleted 30 days after we receive them");
    expect(privacy).toContain("finished plan drafts 30 days after they are finalised");
  });

  it("lists OpenAI as a processor and says model-provider training is set by the customer's own terms", () => {
    const privacy = renderToStaticMarkup(<PrivacyPage />);
    expect(privacy).toContain("OpenAI: model requests");
    expect(privacy).toContain("set by your agreement and settings with that provider");
    expect(renderToStaticMarkup(<TermsPage />)).toContain("governed by your terms with that provider");
  });

  it("each page links to the other", () => {
    expect(renderToStaticMarkup(<TermsPage />)).toContain('href="/privacy"');
    expect(renderToStaticMarkup(<PrivacyPage />)).toContain('href="/terms"');
  });

  it("with no legal settings, the flagged placeholders and a draft banner show", () => {
    for (const n of LEGAL_NAMES) vi.stubEnv(n, "");
    const html = renderToStaticMarkup(<TermsPage />);
    expect(hasLegalPlaceholders()).toBe(true);
    expect(html).toContain("[OWNER: legal entity name]");
    expect(html).toContain("[OWNER: postal address]");
    expect(html).toContain("[OWNER: governing law]");
    expect(html).toContain("[OWNER: courts and jurisdiction]");
    expect(html).toContain('data-testid="legal-draft"');
  });

  it("with every legal setting present, no placeholder and no banner remain on either page", () => {
    vi.stubEnv("FX_LEGAL_ENTITY_NAME", "Example Ltd");
    vi.stubEnv("FX_LEGAL_ADDRESS", "1 Example Street");
    vi.stubEnv("FX_LEGAL_GOVERNING_LAW", "the laws of Example");
    vi.stubEnv("FX_LEGAL_JURISDICTION", "the courts of Example");
    for (const page of [<TermsPage key="t" />, <PrivacyPage key="p" />]) {
      const html = renderToStaticMarkup(page);
      expect(html).not.toContain("[OWNER:");
      expect(html).not.toContain("legal-draft");
      expect(html).toContain("Example Ltd");
    }
    expect(hasLegalPlaceholders()).toBe(false);
  });
});

describe("the placeholders cannot reach a production deployment", () => {
  it("all four legal settings are required in production, and the report names each one when missing", () => {
    for (const name of LEGAL_NAMES) {
      const entry = ENV_MANIFEST.find((e) => e.name === name);
      expect(entry?.requiredIn).toEqual(["production"]);
      const env = completeEnv("production");
      expect(env[name], name).toBeDefined();
      delete env[name];
      expect(evaluateEnv(ENV_MANIFEST, env, "production").missing).toEqual([name]);
    }
  });

  it("staging does not require them, so a draft page is allowed there", () => {
    expect(evaluateEnv(ENV_MANIFEST, completeEnv("staging"), "staging").ok).toBe(true);
  });
});

describe("links", () => {
  it("the site footer links both pages", () => {
    const html = renderToStaticMarkup(<Footer creditText="fulcrumaxe" links={LEGAL_FOOTER_LINKS} />);
    expect(html).toContain('href="/terms"');
    expect(html).toContain('href="/privacy"');
    expect(readFileSync(path.join(__dirname, "../app/layout.tsx"), "utf8")).toContain("links={LEGAL_FOOTER_LINKS}");
  });

  it("checkout's consent line links the Terms, defaulting to this app's /terms, and the Privacy page", () => {
    vi.stubEnv("APP_ORIGIN", "https://forge.example.test");
    vi.stubEnv("BILLING_TERMS_URL", "");
    expect(termsUrlFromEnv()).toBe("https://forge.example.test/terms");
    expect(privacyUrlFromEnv()).toBe("https://forge.example.test/privacy");
    const line = noRefundsCheckoutLine(termsUrlFromEnv(), privacyUrlFromEnv());
    expect(line).toContain("[Terms](https://forge.example.test/terms)");
    expect(line).toContain("[Privacy Policy](https://forge.example.test/privacy)");
  });
});

describe("Publisher Terms page", () => {
  const render = (): string => renderToStaticMarkup(<PublisherTermsPage />);
  const text = (): string => render().replace(/<[^>]+>/g, " ").replace(/&#x27;|&apos;/g, "'").replace(/\s+/g, " ");

  it("is read per request like the other legal pages, and needs no sign-in", () => {
    expect(publisherDynamic).toBe("force-dynamic");
    const source = readFileSync(path.join(__dirname, "../app/publisher-terms/page.tsx"), "utf8");
    for (const signedIn of ["next/headers", "session", "cookies"]) expect(source).not.toContain(signedIn);
  });

  it("prints the shared version id and effective date that the submission code stores", () => {
    expect(PUBLISHER_TERMS_VERSION).toBe("publisher-terms-2026-12-12");
    const html = render();
    expect(html).toContain('data-testid="legal-version"');
    expect(html).toContain(`Version ${PUBLISHER_TERMS_VERSION}, in effect from ${PUBLISHER_TERMS_EFFECTIVE_DATE}`);
  });

  it("covers every section a publisher agreement needs", () => {
    const html = render();
    for (const section of [
      "Who may publish", "What you submit", "Automated checks", "Staff review", "Submission limits", "Apps that can be listed",
      "licence you give", "What your app must not do", "data and privacy", "Secrets", "Security problems", "Updates",
      "Reports, takedown and suspension", "Fees and payouts", "Disclaimer", "Liability", "Indemnity", "Changes to these terms", "Ending",
      "Governing law", "Contact",
    ]) expect(html, section).toContain(section);
  });

  it("states the product's real rules: paid plan, the checks, the limits and the backends that cannot be listed", () => {
    const t = text();
    expect(t).toContain("active paid plan");
    for (const check of ["manifest is valid", "packages bundled", "lifecycle scripts", "native binaries", "network hosts"]) expect(t, check).toContain(check);
    expect(t).toContain(`at most ${PUBLISHER_SUBMISSION_LIMITS.maxPendingSubmissions} submissions waiting for review`);
    expect(t).toContain("at most 1 new listing in any rolling 7 days");
    expect(t).toContain("cannot be listed at present");
  });

  it("reflects the hostile-update and author-host rules: no auto-update, per-update approval, no hosts the publisher runs", () => {
    const t = text();
    expect(t).toContain("never updated automatically");
    expect(t).toContain("keep running the version they approved");
    expect(t).toContain("review rejects declared hosts that belong to you");
    expect(t).toContain("no channel to the people who install your app");
  });

  it("invents no fees, revenue share or payout", () => {
    const t = text();
    expect(t).toContain("Fees and payouts There are none.");
    expect(t).not.toMatch(/\d+\s?%|per cent|percent/);
  });

  it("links the Terms and Privacy pages, and the Terms page links back", () => {
    const html = render();
    expect(html).toContain('href="/terms"');
    expect(html).toContain('href="/privacy"');
    expect(renderToStaticMarkup(<TermsPage />)).toContain(`href="${PUBLISHER_TERMS_PATH}"`);
  });

  it("uses the same legal settings: placeholders and the draft banner without them, the owner's values with them", () => {
    for (const n of LEGAL_NAMES) vi.stubEnv(n, "");
    expect(render()).toContain("[OWNER: governing law]");
    expect(render()).toContain('data-testid="legal-draft"');
    vi.stubEnv("FX_LEGAL_ENTITY_NAME", "Example Ltd");
    vi.stubEnv("FX_LEGAL_ADDRESS", "1 Example Street");
    vi.stubEnv("FX_LEGAL_GOVERNING_LAW", "the laws of Example");
    vi.stubEnv("FX_LEGAL_JURISDICTION", "the courts of Example");
    const html = render();
    expect(html).not.toContain("[OWNER:");
    expect(html).not.toContain("legal-draft");
    expect(html).toContain("governed by the laws of Example");
    expect(html).toContain("Disputes are for the courts of Example");
    expect(html).not.toContain("formalhosting");
  });
});
