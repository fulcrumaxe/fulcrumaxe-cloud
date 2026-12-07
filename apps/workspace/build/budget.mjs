// apps/workspace/build/budget.mjs
//
// D#37 WS-D3 (Correction C26): the ONE definition of the boot budget. The
// build-time assertion (test/profile.test.mjs) and the live one
// (e2e/boot-budget.spec.ts) both import BOOT_BUDGET from here, so the number
// cannot drift between them. Raising maxStaticRequests is a PM correction with
// new numbers, never an edit inside an app PR.
//
// The timing budgets (1.5 s desktop cold sign-in, Lighthouse mobile) and the
// one-request warm reload are not request counts and stay in their specs.

export const BOOT_BUDGET = Object.freeze({
  // Static requests at boot: index.html plus every file it references or
  // statically imports, plus anything the shell fetches by itself at boot:
  // the live count (e2e/boot-budget.spec.ts, run by `pnpm --filter workspace
  // e2e`) is the one that holds. The build-time file count alone cannot see a
  // fetch(); the eight theme files were 8 requests over it until theme-manager
  // loaded only the theme in use.
  maxStaticRequests: 140, // (was 139:) +1 for apps/custom-apps/ (D#473 FA-08a: the Apps window script; its styles ride in core/window-manager.css, so no second file; needs the PM's nod)
  // (was 137:) +2 for apps/project-interview/ (its script and stylesheet, D#291 PI-7a: a new first-party app is two boot files; needs the PM's nod)
  // (was 136:) +1 for apps/onboarding/onboarding-engine.js (D#845 ON-6, a Spec-named file, loaded with import() only when the engine track is shown)
  // (was 138:) +1 for apps/runners/runners-sshkeys.js (FU-472, loaded with import() only when the SSH keys view is used)
  // Total brotli (q11) bytes over the same set.
  // Raised from 250 KB to 320 KB by owner ruling 2026-09-30 (PM correction,
  // D#37 C26): main sat at 249,159 of 256,000 and Launch needs ~45 KB more.
  // Raised again from 320 KB to 448 KB by owner ruling 2026-10-09 (PM
  // correction, D#37 C46): main sat at 324,530 of 327,680 and the remaining
  // Launch UI needs about 55-100 KB more. Lowered again after WS-D4 (comment
  // stripping) lands.
  // Raised again from 448 KB to 472 KB by owner ruling 2026-11-27 (PM
  // correction, D#845 R125): main sat at 457,427 of 458,752, and the private
  // twin screens and Team chips need about 16 KB more.
  // Raised again from 472 KB to 488 KB by owner ruling 2026-11-30 (D#845
  // ON-26): main sat at 481,713 of 483,328 and the Machines Stop/Start card
  // plus the remaining D#845 screens need about 16 KB more.
  maxBrotliBytes: 488 * 1024,
  // Boot files a single first-party app may ship under apps/<id>/.
  // Raised from 4 to 5 by owner ruling 2026-09-30 (D#37 C40, WS-F15b: the
  // Developer app's API reference tab).
  maxFilesPerApp: 5,
  // Boot files the shared apps/_lib/ directory may hold in total.
  maxSharedLibFiles: 4,
});

/**
 * Per-app ceiling (C26 rules 1). `bootFiles` are dist-space paths
 * ("apps/<id>/x.js"); `firstPartyAppIds` are the first-party app ids the
 * profile lists. Returns one human-readable message per breach; empty means
 * the ceiling holds.
 */
export function perAppCeilingViolations(bootFiles, firstPartyAppIds, budget = BOOT_BUDGET) {
  const violations = [];
  for (const id of firstPartyAppIds) {
    const n = bootFiles.filter((f) => f.startsWith(`apps/${id}/`)).length;
    if (n > budget.maxFilesPerApp) {
      violations.push(`apps/${id}/ has ${n} boot files, over the per-app ceiling of ${budget.maxFilesPerApp}`);
    }
  }
  const lib = bootFiles.filter((f) => f.startsWith("apps/_lib/")).length;
  if (lib > budget.maxSharedLibFiles) {
    violations.push(`apps/_lib/ has ${lib} boot files, over the shared-library ceiling of ${budget.maxSharedLibFiles}`);
  }
  return violations;
}
