/**
 * The price-table model ids a job carries (`model_hint`) and the names the Claude Code CLI takes for `--model`. A job names a
 * model by its price-table id, so that pricing and follow-up runs see one id everywhere; every place that starts the CLI maps the id
 * through this table first, and refuses an id the table lacks before any process exists. The cloud's sandbox target and the local
 * runner share this one table, so the two cannot drift apart.
 *
 * Confirmed against the installed CLI (2.1.295, 2026-10-09): each value is accepted as `--model`, and `message.model` reports the
 * same name back. The price-table ids themselves are not CLI names: the CLI answers "There's an issue with the selected model".
 */
export type PriceModelId = "haiku-4.5" | "sonnet-5" | "opus-5" | "opus-5.6";

export const CLI_MODEL_NAMES: Readonly<Record<PriceModelId, string>> = {
  "haiku-4.5": "claude-haiku-4-5",
  "sonnet-5": "claude-sonnet-5",
  "opus-5": "claude-opus-5",
  "opus-5.6": "claude-opus-5-6",
};

/** The oldest CLI that knows a model, for a model newer than the minimum CLI. An id not listed runs on every supported CLI. */
export const MODEL_MIN_CLI: Readonly<Partial<Record<PriceModelId, string>>> = { "opus-5.6": "2.1.354" };

/**
 * Whether a CLI of `version` (`x.y.z`) can run the model. A version that cannot be read runs only models with no minimum. A caller that answers no refuses the run:
 * it never picks another model.
 */
export function cliRunsModel(id: string, version: string): boolean {
  const min = Object.hasOwn(MODEL_MIN_CLI, id) ? MODEL_MIN_CLI[id as PriceModelId] : undefined;
  if (min === undefined) return true;
  const have = /^(\d+)\.(\d+)\.(\d+)$/.exec(version);
  if (have === null) return false;
  const need = min.split(".").map(Number);
  for (let i = 0; i < 3; i++) if (Number(have[i + 1]) !== need[i]) return Number(have[i + 1]) > need[i]!;
  return true;
}

/** The CLI's `--model` name for a price-table id, else `undefined` (own keys only: `constructor` and `__proto__` are not ids). */
export function cliModelNameFor(id: string): string | undefined {
  return Object.hasOwn(CLI_MODEL_NAMES, id) ? CLI_MODEL_NAMES[id as PriceModelId] : undefined;
}

/** The price-table id whose CLI name is `cliName`, else `undefined`. */
export function modelIdForCliName(cliName: string): PriceModelId | undefined {
  return (Object.keys(CLI_MODEL_NAMES) as PriceModelId[]).find((id) => CLI_MODEL_NAMES[id] === cliName);
}

const CLI_MODEL_ID = /^claude-(haiku|sonnet|opus)-(\d{1,2})(?:-(\d{1,2}))?(?:-\d{8})?(?:\[1m\])?$/;

/**
 * The plan-data price key for a model id as the Claude Code CLI reports it (`claude-<family>-<major>[-<minor>][-<yyyymmdd>]`, with an optional
 * `[1m]` suffix): `claude-sonnet-5-5` is `sonnet-5.5`, `claude-opus-5-20261001` is `opus-5`. A string that is not a CLI id (a price key such as
 * `sonnet-5` included) comes back unchanged. This only spells the key: whether the plan data has a row for it is the caller's lookup, and a key with
 * no row stays unpriced (no id is ever mapped to a sibling's price).
 */
export function priceKeyForCliModel(model: string): string {
  const m = CLI_MODEL_ID.exec(model);
  if (m === null) return model;
  return m[3] === undefined ? `${m[1]}-${m[2]}` : `${m[1]}-${m[2]}.${m[3]}`;
}
