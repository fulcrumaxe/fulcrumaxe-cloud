/*
 * The codes and sentences of an agent that wrote its account and no report block. This file imports nothing: the stalled list reads them while it loads,
 * and activity.ts and stalled.ts import each other in a circle.
 */

/** The driver stop of a build whose agent wrote its account and no report block, also when asked once for it: nothing was read from its text, so nothing says what it pushed. */
export const BUILD_REPORT_MISSING_STOP_CODE = 'build_report_block_missing';
export const BUILD_REPORT_MISSING_SENTENCE =
  "The build's agent finished without the closing report the platform reads, also when asked once for it, so nothing more was done with its work. Any work it pushed is still on that run's branch on GitHub. Look there before you press Build again.";
/** The same ending of a fix round a review asked for (`fix_round_failed`). */
export const FIX_REPORT_MISSING_STOP_CODE = 'fix_report_block_missing';
export const FIX_REPORT_MISSING_SENTENCE =
  "The fix round's agent finished without the closing report the platform reads, also when asked once for it, so nothing more was done with its work. Any work it pushed is still on that run's branch on GitHub. Look there before you press Continue the review.";
