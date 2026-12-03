/**
 * The product's own name and the six branding fields built from it. This is the ONE place the
 * name lives for the server side: `GET /api/branding` and the partner layer's static brand both
 * build their body here, and the workspace shell's pre-fetch default is pinned to it by a test
 * (apps/workspace/test/branding-defaults.test.mjs), so a rename is one edit plus that test.
 *
 * Owner ruling 12-02: while any cloud surface is off the product is "fulcrumaxe Forge"; once every
 * surface is on, "fulcrumaxe cloud" stays as the umbrella name. The surface catalogue
 * (packages/features/src/surfaces.ts) picks between the two; its test reads this file so the two
 * lists cannot drift. No origin or host is named here: those come from the environment.
 */
export const PRODUCT_NAME_FORGE = "fulcrumaxe Forge";
export const PRODUCT_NAME_CLOUD = "fulcrumaxe cloud";

/**
 * The name served when nothing has chosen one. TODO(PR-7 of the engine workspace separation): make
 * `GET /api/branding` read the product profile and pass `PRODUCT_NAME_CLOUD` once every surface is on.
 */
export const DEFAULT_PRODUCT_NAME = PRODUCT_NAME_FORGE;

export interface BrandBody {
  readonly page_title: string;
  readonly product_name: string;
  readonly os_name: string;
  readonly system_tag: string;
  readonly copyright: string;
  readonly welcome_message: string;
}

/** The six keys the shell reads, for one product name. */
export function brandBody(productName: string = DEFAULT_PRODUCT_NAME): BrandBody {
  return {
    page_title: "fulcrumaxe",
    product_name: productName,
    os_name: productName,
    system_tag: productName,
    copyright: "© fulcrumaxe",
    welcome_message: `Welcome to ${productName}.`,
  };
}
