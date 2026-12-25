/**
 * The key shapes of the shared list as they are applied to text a person writes for readers: a published page. Such text holds written examples of
 * keys, so here a value counts only when what follows its prefix is at least 16 characters long and holds a digit, which a generated key does and a
 * written placeholder does not.
 *
 * A Google API key is not here: it is masked, never a reason to refuse (such keys are public by design in web configurations).
 */

const value = (chars: string): string => `(?=${chars}{0,200}\\d)${chars}{16,}`;
const WORD = "[A-Za-z0-9_-]";

/** `[name, pattern source]`; the names are the shared list's. */
export const PAGE_KEY_SHAPES: ReadonlyArray<readonly [name: string, source: string]> = Object.freeze([
  ["github_pat", `github_pat_${value("[A-Za-z0-9_]")}`],
  ["sk_ant_family", `sk-ant-[a-z]{1,32}[0-9]{0,8}-${value(WORD)}`],
  ["openai_proj_key", `sk-proj-${value(WORD)}`],
  ["gateway_key", `vck_${value(WORD)}`],
  ["fxrr", `fxrr_${value(WORD)}`],
  ["fxrp", `fxrp_${value(WORD)}`],
  ["fxat", `fxat_${value(WORD)}`],
  ["vercel_token", `vc[pia]_${value(WORD)}`],
  ["whsec", `whsec_${value("[A-Za-z0-9+/=_-]")}`],
  ["gitlab_pat", `(?<![A-Za-z0-9_-])glpat-${value(WORD)}`],
  ["npm_token", `npm_${value("[A-Za-z0-9]")}`],
  ["postgres_uri", `postgres(?:ql)?://[^\\s:@/"']{1,64}:(?=[^\\s@"']{0,200}\\d)[^\\s@"']{8,200}@[^\\s"'<]+`],
]);
