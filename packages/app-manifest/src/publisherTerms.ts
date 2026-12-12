/**
 * The Publisher Terms an account accepts before it submits an app to the marketplace. The page that prints them is
 * apps/web/app/publisher-terms/page.tsx; the submission code stores the accepted version and refuses any other. Change the
 * version (and the effective date) whenever the wording changes, so an older acceptance no longer counts.
 */
export const PUBLISHER_TERMS_VERSION = "publisher-terms-2026-12-12";

/** The date the version above takes effect, as printed on the page. */
export const PUBLISHER_TERMS_EFFECTIVE_DATE = "12 December 2026";

/** Where the terms are served, relative to the app's origin. */
export const PUBLISHER_TERMS_PATH = "/publisher-terms";

/** The submission limits the terms state. Pending submissions are counted live; the window is rolling, from the last new listing. */
export const PUBLISHER_SUBMISSION_LIMITS = {
  maxPendingSubmissions: 3,
  newListingsPerWindow: 1,
  newListingWindowDays: 7,
} as const;
