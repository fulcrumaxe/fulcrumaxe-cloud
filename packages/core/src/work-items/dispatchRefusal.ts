/**
 * The run event that says why the runner job issuer refused to issue a run's job: `{ code }`, the issuer's closed code and nothing else. The start path writes it
 * (packages/runner startAgentRun.ts) after it ends the run; the item card reads it to say why in words, so a build that never reached a runner does not end with only
 * "failed without a pull request".
 */
export const DISPATCH_REFUSED_EVENT = 'run.dispatch_refused';

export const DISPATCH_REFUSAL_FALLBACK_SENTENCE = "The build could not be handed to a runner, so it did not start and nothing was run. Check the item's repository and Spec, then Build again. If it stops again, ask for help.";

const SENTENCE: Readonly<Record<string, string>> = {
  public_repo: 'The build did not start because this repository is public, and builds run only on private repositories. Nothing was run.',
  repo_visibility_unknown: 'The build did not start because GitHub did not say whether this repository is public or private. Nothing was run. Build again in a few minutes.',
  public_survey_consent_required: 'The build did not start because it needs your consent for a public repository, which was not recorded. Nothing was run.',
  role_not_runner_eligible: 'The build did not start because this role cannot run on a runner. Nothing was run.',
  no_repository: 'The build did not start because this item has no repository. Nothing was run. Connect a repository to the item, then Build again.',
  repository_unreadable: "The build did not start because the cloud could not read this item's repository record. Nothing was run. Check the repository in Repos, then Build again.",
  spec_without_discussion: 'The build did not start because its Spec could not be tied to the discussion it came from. Nothing was run. Ask for help: the item needs to be linked to its discussion.',
  sandbox_allowances_invalid: "The build did not start because the repository's approved runner permissions are no longer valid. Nothing was run. Approve the runner permissions again in Repos, then Build again.",
  excludes_unreadable: "The build did not start because the repository's list of files the agent must not touch could not be read. Nothing was run. Build again in a few minutes.",
  job_invalid: 'The build did not start because the job the cloud made for the runner was not valid. Nothing was run. Ask for help.',
  job_too_large: "This Spec's job is too large to send to a runner, so the build did not start and nothing was run. Shorten the Spec, then Re-spec or Build again.",
  job_not_recorded: 'The build did not start because the cloud could not save the job for the runner. Nothing was run. Build again in a few minutes.',
};

/** The card's sentence for an issuer code: always non-empty, plain words, and never the code itself. Any `continues_` code gets the one sentence of a continuation. */
export function dispatchRefusalSentence(code: string): string {
  if (Object.hasOwn(SENTENCE, code)) return SENTENCE[code]!;
  if (code.startsWith('continues_')) return 'The build did not start because the pull request it continues is closed, protected, or could not be read on GitHub. Nothing was run. Check the pull request on GitHub, then Build again.';
  return DISPATCH_REFUSAL_FALLBACK_SENTENCE;
}

/** The card's sentence for a build refused `sandbox_busy`: a session still held the item's sandbox (another's, or one this start opened and lost), so no agent ran. */
export const SANDBOX_BUSY_SENTENCE = "The build could not start because this item's sandbox is still in use by a session that has not stopped. No agent ran for this build. Press Build again once it has stopped.";
