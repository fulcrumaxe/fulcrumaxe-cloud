import type { GithubWebhookDbDeps } from "@fx/github";
import { createLivePlanePushPort } from "./planePushHosted";

/**
 * A private twin's publish pull request was closed unmerged on GitHub, so nothing else will remove its branch from the public repository. This deletes it with a fresh,
 * single-repository token, and only while the branch still holds the commit the twin had recorded (the port reads the ref and refuses to touch another commit). The port is built
 * on the first close, never while the webhook is wired; a missing App answers by throwing, which the webhook logs with a fixed line.
 */
let port: ReturnType<typeof createLivePlanePushPort> | undefined;

export const deleteTwinPublishBranch: NonNullable<GithubWebhookDbDeps["deleteTwinPublishBranch"]> = async (input) => {
  port ??= createLivePlanePushPort();
  if (port.deleteBranchAt === undefined) throw new Error("the public-push port cannot delete a branch");
  await port.deleteBranchAt({ accountId: input.accountId, codeRepo: input.codeRepo, branch: input.branch, headSha: input.headSha, ghRepoId: input.ghRepoId });
};
