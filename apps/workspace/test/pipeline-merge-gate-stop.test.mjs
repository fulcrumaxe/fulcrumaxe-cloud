// apps/workspace/test/pipeline-merge-gate-stop.test.mjs
//
// Live bug 138: the merge gate ended at a stop only a person can end (the public pull request's latest commit is not the one the platform pushed), and the card
// kept saying "Ready to merge ... auto-merge will do it" and then "Nothing is running ... press the button to try again". The server now reads the stored gate fact
// (`merge_gate_stop`); the banner and the note under Check the merge say a person has to merge, and why.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { AUTO_MERGE_HELD_SENTENCES, BLOCKING_SENTENCES, PERSON_MERGES_REASONS, PERSON_MUST_MERGE_REASONS, personMergeStop, readyBanner } from "../apps/pipeline/pipeline-insight.js";
import { APPROVE_SENTENCES, STARTED_GRACE_MS, createApprove } from "../apps/pipeline/pipeline-actions.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const ID = "22222222-2222-4222-8222-222222222222";
const ITEM = { id: ID, stage: "review_passed", provenance: "internal", repo_id: "99999999-9999-4999-8999-999999999999", issue_number: 7, kind: "issue" };
const PUBLIC_PR = "https://github.com/acme/widgets-public/pull/839";
const PAIRED = {
  stage: "review_passed",
  repo: { owner: "acme", name: "widgets" },
  issue_number: 7,
  pr_number: 57,
  auto_merge: true,
  steps: [],
  public_change: { state: "pr_opened", sentence: "Opened on the public repository.", repo: "acme/widgets-public", branch: "fx/p-1", pr_number: 839, pr_url: PUBLIC_PR },
};
const stop = (reasons) => ({ ...PAIRED, merge_gate_stop: { reasons, at: "2026-12-15T14:38:00.000Z" } });

describe("a paired change that leaves private-only work to a person", () => {
  const sentence = "Do not count this as finished yet. The approved Spec also asks for changes to docs/ops/a.md in the private repository, which this change does not make. Make any change needed there, then merge on GitHub.";

  it("replaces Ready to merge with the server's sentence and links the public pull request, auto-merge on or off", () => {
    for (const auto of [true, false]) {
      for (const reasons of [["private_paths_left"], ["auto_merge_not_allowed"]]) {
        const b = readyBanner({ ...stop(reasons), auto_merge: auto, private_hold: { sentence } });
        expect(b).toMatchObject({ blocked: true, title: "A person needs to finish this", detail: sentence, url: PUBLIC_PR, autoMergeText: "" });
      }
    }
  });

  it("is said together with whatever else still blocks", () => {
    const b = readyBanner({ ...stop(["ci_not_green"]), private_hold: { sentence } });
    expect(b.detail).toBe("Checks haven't passed yet. " + sentence);
  });
});

describe("the banner says a person has to merge, and why", () => {
  it("public_head_unrecorded: no auto-merge claim, the reason in words, the public pull request link", () => {
    const b = readyBanner(stop(["public_head_unrecorded"]));
    expect(b).toMatchObject({ blocked: true, personMerges: true, title: "A person needs to merge this", autoMerge: false, autoMergeText: "", url: PUBLIC_PR });
    expect(b.detail).toContain("a person");
    expect(b.detail.toLowerCase()).toContain("latest commit");
    expect(b.detail.toLowerCase()).not.toContain("auto-merge");
    expect(b.title).not.toBe("Ready to merge");
  });

  it("the same stop on a public head that holds something other than what was reviewed", () => {
    expect(readyBanner(stop(["public_head_not_reviewed"]))).toMatchObject({ personMerges: true, url: PUBLIC_PR });
  });

  it("without the stored fact the banner is unchanged (the old default)", () => {
    expect(readyBanner(PAIRED)).toMatchObject({ title: "Ready to merge", autoMerge: true });
  });

  it("a stop that is only the repository's setting stays 'Ready to merge' (a person presses merge, nothing is wrong)", () => {
    expect(readyBanner(stop(["auto_merge_not_allowed"]))).toMatchObject({ title: "Ready to merge" });
  });

  it("another blocking reason keeps its own banner, not the person-merges one", () => {
    expect(readyBanner(stop(["ci_not_green"]))).toMatchObject({ title: "Not ready to merge yet", url: null });
  });

  it("falls back to the item's own pull request when no public one is recorded", () => {
    const noPublic = { ...stop(["public_head_unrecorded"]), public_change: undefined };
    expect(personMergeStop(noPublic).url).toBe("https://github.com/acme/widgets/pull/57");
  });

  it("only at review_passed", () => {
    expect(personMergeStop({ ...stop(["public_head_unrecorded"]), stage: "merged" })).toBeNull();
    expect(personMergeStop(null)).toBeNull();
  });

  it("every reason in the list has its own sentence", () => {
    for (const r of PERSON_MUST_MERGE_REASONS) expect(BLOCKING_SENTENCES[r]).toBeTruthy();
  });
});

describe("the note under Check the merge reflects the outcome, and pressing again does not loop", () => {
  const clock = () => {
    const t = { v: 1000 };
    return { t, now: () => t.v };
  };
  const stuck = (c, calls) =>
    createApprove({
      sleep: async () => {},
      now: c.now,
      schedule: () => {},
      call: async (method, path) => {
        calls.push([method, path]);
        return method === "GET" ? { state: "accepted" } : { action_id: "a1", state: "accepted" };
      },
    });
  const NOTE = personMergeStop(stop(["public_head_unrecorded"])).note;

  it("past the grace with the gate's stop on file: the outcome sentence, never 'nothing is running'", async () => {
    const c = clock();
    const a = stuck(c, []);
    a.reset(ID);
    await a.approve(ITEM);
    c.t.v += STARTED_GRACE_MS + 1;
    const st = a.effective(ITEM, false, NOTE);
    expect(st.phase).toBe("stopped");
    expect(st.text).toBe(NOTE);
    expect(st.text).not.toBe(APPROVE_SENTENCES.start_stopped);
    expect(NOTE.toLowerCase()).toContain("a person has to merge");
    expect(NOTE.toLowerCase()).not.toContain("nothing is running");
  });

  it("with no stop on file the old stopped sentence stands", async () => {
    const c = clock();
    const a = stuck(c, []);
    a.reset(ID);
    await a.approve(ITEM);
    c.t.v += STARTED_GRACE_MS + 1;
    expect(a.effective(ITEM, false, null).text).toBe(APPROVE_SENTENCES.start_stopped);
  });

  it("pressing again sends one more request, shows Started inside the grace, and ends on the same outcome sentence", async () => {
    const c = clock();
    const calls = [];
    const a = stuck(c, calls);
    a.reset(ID);
    await a.approve(ITEM);
    c.t.v += STARTED_GRACE_MS + 1;
    expect(a.effective(ITEM, false, NOTE).text).toBe(NOTE);
    await a.approve(ITEM);
    expect(calls.filter((x) => x[0] === "POST")).toHaveLength(2);
    expect(a.effective(ITEM, false, NOTE).phase).toBe("started");
    c.t.v += STARTED_GRACE_MS + 1;
    expect(a.effective(ITEM, false, NOTE)).toMatchObject({ phase: "stopped", text: NOTE });
    // Settled: reading it again sends nothing and changes nothing.
    expect(a.effective(ITEM, false, NOTE).text).toBe(NOTE);
    expect(calls.filter((x) => x[0] === "POST")).toHaveLength(2);
  });

  it("the app hands the stop's note to the approver and to the view", () => {
    const app = readFileSync(join(HERE, "..", "apps", "pipeline", "pipeline-app.js"), "utf8");
    expect(app).toMatch(/personMergeStop\(activity\)/);
    expect(app).toMatch(/approver\.effective\(openItem, live, gateNote, split\)/);
    expect(app).toMatch(/approveView\(openItem, approver, live, waiting \? runs : null, gateNote, split\)/);
  });
});

describe("a ready change the cloud did not merge by itself, under a Spec version nobody approved", () => {
  it.each(Object.entries(AUTO_MERGE_HELD_SENTENCES))("says why for %s, and does not block the merge", (code, sentence) => {
    const b = readyBanner(stop([code]));
    expect(b).toMatchObject({ blocked: false, title: "Ready to merge", held: true, autoMerge: true, autoMergeText: sentence, url: PUBLIC_PR });
    expect(personMergeStop(stop([code]))).toBeNull();
  });

  it("has a sentence for both holds, each naming its own cause", () => {
    expect(Object.keys(AUTO_MERGE_HELD_SENTENCES)).toEqual(["protected_spec_unapproved", "spec_unapproved_files_unread"]);
    expect(AUTO_MERGE_HELD_SENTENCES.protected_spec_unapproved).toContain("touches protected files");
    expect(AUTO_MERGE_HELD_SENTENCES.spec_unapproved_files_unread).toContain("could not be read in full");
    for (const code of Object.keys(AUTO_MERGE_HELD_SENTENCES)) expect(PERSON_MERGES_REASONS).toContain(code);
  });

  it("says nothing of it for an item without the hold", () => {
    for (const [reasons, auto, text] of [[[], true, "Auto-merge is on for this repo: it merges once the merge gate and CI are green."], [["auto_merge_not_allowed"], false, "Auto-merge is off for this repo: a person merges the pull request on GitHub."]]) {
      const b = readyBanner({ ...stop(reasons), auto_merge: auto });
      expect(b).toMatchObject({ blocked: false, autoMergeText: text });
      expect(b).not.toHaveProperty("held");
    }
  });
});
