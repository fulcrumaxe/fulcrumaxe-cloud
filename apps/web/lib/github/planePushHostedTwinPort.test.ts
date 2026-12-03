import { describe, expect, it } from "vitest";
import { createLivePlanePushPort } from "./planePushHosted";

// Every optional port method the twin publish code calls (checkTwinPublish, closeTwinPublishPr, deleteTwinPublishBranch, issueTwinPublish,
// and the setup push's token mint). Each caller treats an absent method as "GitHub unavailable" or skips the step, so a method the live port
// forgets turns the whole step off in production while every fake-injected test still passes. Keep this list in step with those callers.
const TWIN_PUBLISH_METHODS = ["mintToken", "verifyPushed", "findOpenPullRequest", "closeRefusedPullRequest", "changedPaths", "deleteBranchAt", "repoIdentity", "revokeToken"] as const;

const noApp = {} as unknown as NodeJS.ProcessEnv;

describe("the live public-push port carries every method the twin publish code needs", () => {
  it.each(TWIN_PUBLISH_METHODS)("%s is a function", (name) => {
    const port = createLivePlanePushPort(noApp) as unknown as Record<string, unknown>;
    expect(typeof port[name]).toBe("function");
  });

  it("a method that needs the App answers not_configured when none is set, never a stack", async () => {
    const port = createLivePlanePushPort(noApp);
    await expect(port.changedPaths({ accountId: "a", codeRepo: "acme/widgets", base: "b", head: "h" })).rejects.toMatchObject({ code: "not_configured" });
    await expect(port.deleteBranchAt({ accountId: "a", codeRepo: "acme/widgets", branch: "fx/publish-x", headSha: "h" })).rejects.toMatchObject({ code: "not_configured" });
    await expect(port.repoIdentity({ accountId: "a", codeRepo: "acme/widgets" })).rejects.toMatchObject({ code: "not_configured" });
  });
});
