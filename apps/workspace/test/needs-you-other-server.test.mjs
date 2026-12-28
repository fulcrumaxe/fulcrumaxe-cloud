// apps/workspace/test/needs-you-other-server.test.mjs
//
// A refused press on a stalled item whose project installs from a package server a run cannot reach: the app says its own sentence, and takes from the server's
// text only a plain host name.
import { describe, expect, it } from "vitest";
import { stalledFailureSentence } from "../apps/needs-you/needs-you-model.js";

const HELP = "Make them installable from registry.npmjs.org, or review the change yourself and merge or close it on GitHub.";
const refusal = (from) => ({ status: 409, code: "not_approvable", message: "The code reviewer did not review this pull request: this project's packages come from " + from + ", a server the run cannot reach. No model was run for it and no changes were requested. " + HELP });

describe("the unreachable package server in a refused press", () => {
  it("is named", () => {
    expect(stalledFailureSentence(refusal("npm.corp.example"))).toBe("The cloud can't review this pull request: this project's packages come from npm.corp.example, a server the run cannot reach. " + HELP);
  });
  it.each(["<b>x</b>", "https://npm.corp.example/a", "u:p@npm.corp.example", "a".repeat(101)])("is not shown when what stands there is no host name: %s", (from) => {
    expect(stalledFailureSentence(refusal(from))).not.toContain(from);
  });
});
