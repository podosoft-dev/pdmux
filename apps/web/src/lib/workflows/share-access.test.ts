import { describe, expect, it } from "vitest";
import { editorAccess, runAccess } from "./share-access.js";

const me = { userId: "me", canManage: false };
const admin = { userId: "me", canManage: true };
const team = (level: "view" | "run") => ({ origin: "team", share: { teamId: "t1", teamName: "Ops", level } });
const none = { edit: false, run: false, trace: false, nodeRun: false, json: false, manage: false };

describe("the workflow editor's actions", () => {
  it("[TC-PDTEAM-189] a team's workflow offers no change, trace, node run or JSON at any level, and a run only at run while it is on", () => {
    // A member whose own scope lets them manage the fleet (a personal scope always does) still edits nothing of the owner's.
    for (const viewer of [me, admin]) {
      expect(editorAccess({ ownerId: "lead", enabled: true, sharing: team("view") }, viewer)).toEqual(none);
      expect(editorAccess({ ownerId: "lead", enabled: true, sharing: team("run") }, viewer)).toEqual({ ...none, run: true });
      // A turned-off workflow is its owner's to try: the server tells a member it is off.
      expect(editorAccess({ ownerId: "lead", enabled: false, sharing: team("run") }, viewer)).toEqual(none);
    }
  });

  it("[TC-PDTEAM-189] mine, the organization's and an API without the field keep what they had", () => {
    const all = { edit: true, run: true, trace: true, nodeRun: true, json: true, manage: false };
    expect(editorAccess({ ownerId: "me", enabled: false }, me)).toEqual(all);
    expect(editorAccess({ ownerId: "me", enabled: true, sharing: { origin: "personal" } }, me)).toEqual(all);
    expect(editorAccess({ ownerId: "lead", enabled: true, sharing: { origin: "organization" } }, admin)).toEqual({ ...all, manage: true });
    // Somebody else's in my organization, without the fleet role: read only, as before; the trace, the JSON view and
    // the node run section (which says why it cannot run) stay.
    expect(editorAccess({ ownerId: "lead", enabled: true }, me)).toEqual({ ...all, edit: false, run: false });
    // A team entry the client cannot read (no team named) is not taken for the caller's own.
    expect(editorAccess({ ownerId: "lead", enabled: true, sharing: { origin: "team" } }, admin)).toEqual(none);
  });
});

describe("the run page's actions", () => {
  it("[TC-PDTEAM-190] a team's run changes nothing; it is cancelled only at run, by the member who started it", () => {
    for (const viewer of [me, admin]) {
      expect(runAccess({ ownerId: "lead", sharing: team("run"), startedByYou: true }, viewer)).toEqual({ change: false, cancel: true });
      expect(runAccess({ ownerId: "lead", sharing: team("run"), startedByYou: false }, viewer)).toEqual({ change: false, cancel: false });
      expect(runAccess({ ownerId: "lead", sharing: team("run") }, viewer)).toEqual({ change: false, cancel: false });
      // Down to view: the run it started is no longer the member's to cancel.
      expect(runAccess({ ownerId: "lead", sharing: team("view"), startedByYou: true }, viewer)).toEqual({ change: false, cancel: false });
    }
    // Mine and, for the fleet role, the organization's: as before.
    expect(runAccess({ ownerId: "me" }, me)).toEqual({ change: true, cancel: true });
    expect(runAccess({ ownerId: "lead" }, admin)).toEqual({ change: true, cancel: true });
    expect(runAccess({ ownerId: "lead" }, me)).toEqual({ change: false, cancel: false });
  });
});
