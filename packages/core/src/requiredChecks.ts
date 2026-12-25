/**
 * Whether a check a base branch requires is the repository's own: not empty, and neither of the two statuses the platform posts itself (its review status,
 * `REVIEW_STATUS_CONTEXT_NAME`, and the Gate 1 status, `GATE1_CONTEXT`, both in @fx/pipeline, whose tests pin the names to these).
 */
export function isOwnRequiredCheck(context: string): boolean {
  const name = context.trim().toLowerCase();
  return name !== "" && name !== "fulcrumaxe/review" && name !== "fx-gate1";
}
