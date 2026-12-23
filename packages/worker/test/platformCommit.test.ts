import { describe, expect, it } from "vitest";
import { isPlatformCommit } from "../src/reversalCompensate.js";
import { appMergeCommit, botCommit, personCommit } from "../../receipts/test/helpers/pullsGithubFake.js";

/** Which commits a close may take with it: the two shapes the platform itself puts on a branch, and nothing else. */
describe("isPlatformCommit", () => {
  const SHA = "a".repeat(40);
  const APP = "fx-team[bot]";
  const is = (c: object, login: string | null = APP) => isPlatformCommit(c as Record<string, unknown>, login);

  it("a build or fix run's commit, and the app's own branch update", () => {
    expect(is(botCommit(SHA))).toBe(true);
    expect(is(botCommit(SHA), null)).toBe(true);
    expect(is(appMergeCommit(SHA, APP))).toBe(true);
  });

  it("anything else is not ours, including what cannot be read", () => {
    const bot = botCommit(SHA);
    expect(is(personCommit(SHA))).toBe(false);
    expect(is({ ...bot, commit: { ...bot.commit, author: personCommit(SHA).commit.author } }), "a person's author").toBe(false);
    expect(is({ ...bot, commit: { ...bot.commit, committer: personCommit(SHA).commit.committer } }), "a person's committer (a rebase of our work)").toBe(false);
    expect(is(appMergeCommit(SHA, APP), null), "the app's login is not known").toBe(false);
    expect(is(appMergeCommit(SHA, "other[bot]")), "another app's branch update").toBe(false);
    const merge = appMergeCommit(SHA, APP);
    expect(is({ ...merge, commit: { ...merge.commit, verification: { verified: false, reason: "unsigned" } } }), "an unsigned merge in the app's name").toBe(false);
    for (const broken of [{}, { commit: null }, { sha: SHA, commit: {} }, { ...bot, commit: { ...bot.commit, author: null } }]) expect(is(broken)).toBe(false);
  });
});
