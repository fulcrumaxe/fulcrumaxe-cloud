/**
 * The label every throwaway SSH key of an older version carries (beside the managed and account labels). No create or start makes one any more (D#587: every server is made with one of
 * the person's own keys), but the orphan sweep still finds and deletes one a crash left behind, and the key list never shows one.
 */
export const EPHEMERAL_KEY_LABEL = "fx-ephemeral-key";
