import { HIGH_CONFIDENCE_SHAPES, TOKEN_SHAPE_PATTERN_SOURCES } from "@fulcrumaxe/runner-protocol";

/** Values a page could hold, assembled here so no credential-shaped text stands in the source. */
export const PLANTED_KEY = ["sk", "ant", "api03", "A1b2C3".repeat(4)].join("-");
export const PLANTED_PAT = `gh${"p_"}${"Z9y8X7w6".repeat(5)}`;
export const PLANTED_EMAIL = ["jane.planted", "private.example"].join("@");
export const PLANTED = [PLANTED_KEY, PLANTED_PAT, PLANTED_EMAIL] as const;
/** The lists bin/verify-sandbox.mjs hands the server. */
export const SPLIT_SHAPES = { tokenSources: TOKEN_SHAPE_PATTERN_SOURCES, shapes: HIGH_CONFIDENCE_SHAPES };
