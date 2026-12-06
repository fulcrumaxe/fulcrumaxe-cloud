/**
 * The line every app's consent screen carries (FA-08 shows it), whatever its tier. Spelled once so the screen and the tests quote the same words.
 *
 * Why it is there: the usercontent host closes what a browser lets a page close (no connections, no frames, no forms, no navigation by another install's origin),
 * but a page cannot be stopped from sending out what it can read. WebRTC's ICE traffic is not governed by Content-Security-Policy in Chromium, and DNS prefetch
 * cannot be fully switched off (`X-DNS-Prefetch-Control: off` is best effort). So the promise made to the owner is about what the app can SEE, not about where it can send it.
 */
export const APP_CONSENT_LINE = "This app can see the data its permissions allow, and could send it elsewhere.";
