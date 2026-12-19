import { describe, expect, it } from "vitest";
import english from "../src/lib/i18n/catalogs/app/en.json";
import korean from "../src/lib/i18n/catalogs/app/ko.json";
import { ApiError } from "@podosoft/podokit-api-client";
import { groupPeers, groupWaitOf, minutesOf, withConcurrency } from "../src/lib/workflows/lock-group";
import { changeText } from "../src/lib/workflows/run-changes";
import { runInTheWay } from "../src/lib/workflows/run-in-the-way";
import type { LockGroupView, RunGroupView, WorkflowRunChange } from "../src/lib/workflows/types";
import { workflowError } from "../src/lib/workflows/wording";

const blocker = (n: number, status: "running" | "queued" | "paused" = "running"): RunGroupView["blockedBy"][number] => ({ runId: `run-${n}`, workflowId: `w-${n}`, workflowName: n === 2 ? null : `Deploy ${n}`, status, mode: "exclusive" });

function group(extra: Partial<RunGroupView> = {}): RunGroupView {
  return { name: "release", mode: "shared", state: "waiting", since: "2026-12-16T00:00:00.000Z", expiresAt: "2026-12-17T00:00:00.000Z", blockedBy: [blocker(1)], ...extra };
}

describe("[TC-PDWEB-436] a run that waits for its lock group", () => {
  for (const [language, copy] of [["English", english.workflows], ["Korean", korean.workflows]] as const) {
    it(`names the group and the runs ahead in ${language}`, () => {
      const wait = groupWaitOf({ status: "queued", group: group({ blockedBy: [blocker(1), blocker(2, "paused"), blocker(3), blocker(4), blocker(5)] }) }, copy);
      expect(wait?.title).toContain("release");
      expect(wait?.title).not.toContain("{");
      expect(wait?.ahead.map((ahead) => [ahead.runId, ahead.status])).toEqual([["run-1", "running"], ["run-2", "paused"], ["run-3", "running"]]);
      // A workflow whose name is gone still has a word to link from.
      expect(wait?.ahead[1]?.name).toBe(copy.runView.title);
      expect(wait?.more).toBe(2);
      const change: WorkflowRunChange = { at: "", byId: "a", byName: "Kim", action: "start-now", revision: 3, aheadRunIds: ["run-1", "run-2"] };
      const said = changeText(change, (id) => id, copy);
      expect(said).toContain("Kim");
      expect(said).toContain("2");
      expect(said).not.toContain("{");
    });
  }

  it("[TC-PDTEAM-202] says how many are ahead to a reader who is not told which, and nothing of it when nobody is", () => {
    const unnamed = (extra: Partial<RunGroupView>, copy = english.workflows): string | null | undefined => groupWaitOf({ status: "queued", group: group({ blockedBy: [], ...extra }) }, copy)?.unnamed;
    expect([unnamed({ ahead: 1 }), unnamed({ ahead: 9 })]).toEqual(["Runs ahead of it: 1", "Runs ahead of it: 9"]);
    // The server counts ten at most, so ten can be more.
    expect([unnamed({ ahead: 10 }), unnamed({ ahead: 10 }, korean.workflows)]).toEqual(["Runs ahead of it: 10 or more", korean.workflows.groupWait.aheadAtLeast.replace("{count}", "10")]);
    expect(unnamed({ ahead: 2 }, korean.workflows)).toBe(korean.workflows.groupWait.aheadCount.replace("{count}", "2"));
    expect([unnamed({ ahead: 0 }), unnamed({})]).toEqual([null, null]);
    // The run's own people read the names, so the number is not said beside them.
    expect(groupWaitOf({ status: "queued", group: group() }, english.workflows)).toMatchObject({ unnamed: null, ahead: [{ runId: "run-1" }] });
  });

  it("is nothing for a run in any other state, or of an older server", () => {
    for (const state of ["held", "released", "none"] as const) expect(groupWaitOf({ status: "queued", group: group({ state }) }, english.workflows)).toBeNull();
    expect(groupWaitOf({ status: "running", group: group() }, english.workflows)).toBeNull();
    expect(groupWaitOf({ status: "queued", group: null }, english.workflows)).toBeNull();
    expect(groupWaitOf({ status: "queued" }, english.workflows)).toBeNull();
  });

  it("a retry refused because the group is taken is a sentence and links to the run in the way", () => {
    const runId = "0f4c2a1e-9b7d-4c3a-8e21-5d6f7a8b9c0d";
    const cause = new ApiError("GROUP_BUSY", "refused", 409, { group: "release", runs: [{ runId, status: "running", mode: "shared" }] });
    expect(workflowError(cause, english.workflows)).toContain("lock group");
    expect(workflowError(cause, korean.workflows)).toBe(korean.workflows.errors.GROUP_BUSY);
    expect(runInTheWay(cause)).toBe(runId);
  });
});

describe("[TC-PDWEB-437] the concurrency settings", () => {
  const whole = { maxRuns: 3, group: "release", mode: "shared", waitMinutes: 30, noticeMinutes: 10 } as const;

  it("clearing the run limit keeps the group, and clearing the group keeps the run limit", () => {
    expect(withConcurrency(whole, { maxRuns: minutesOf("") })).toEqual({ group: "release", mode: "shared", waitMinutes: 30, noticeMinutes: 10 });
    expect(withConcurrency(whole, { group: undefined })).toEqual({ maxRuns: 3 });
    expect(withConcurrency({ maxRuns: 3 }, { maxRuns: undefined })).toBeUndefined();
    expect(withConcurrency({ group: "release", mode: "shared" }, { group: undefined })).toBeUndefined();
  });

  it("a group just named runs alone until the person says otherwise", () => {
    expect(withConcurrency(undefined, { group: "r" })).toEqual({ group: "r", mode: "exclusive" });
    expect(withConcurrency({ group: "r", mode: "shared" }, { group: "release" })).toEqual({ group: "release", mode: "shared" });
    expect(withConcurrency(whole, { waitMinutes: minutesOf("0") })).toMatchObject({ waitMinutes: 0 });
    expect(withConcurrency(whole, { waitMinutes: minutesOf(" ") })).not.toHaveProperty("waitMinutes");
  });

  it("names the other workflows of the group, not the one being edited", () => {
    const groups: LockGroupView[] = [{ name: "release", holders: [], waiting: [], workflows: [{ id: "me", name: "Issue", mode: "shared" }, { id: "other", name: "Deploy", mode: "exclusive" }] }];
    expect(groupPeers(groups, "release", "me").map((workflow) => workflow.name)).toEqual(["Deploy"]);
    expect(groupPeers(groups, "relaese", "me")).toEqual([]);
  });
});
