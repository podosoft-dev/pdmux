import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { editorAccess, runAccess, runSessionReadOnly } from "./share-access.js";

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

describe("[TC-PDTEAM-199] the run page's View terminal dialog", () => {
  const SESSION = "11111111-2222-4333-8444-555555555555";
  const native = { hostId: "h1", sessionId: SESSION };
  const tmux = { hostId: "h1" };
  const host = (sharing: unknown): { id: string; sharing?: unknown } => ({ id: "h1", ...(sharing === undefined ? {} : { sharing }) });
  const hostShare = (level: "view" | "operate") => ({ origin: "team", share: { teamId: "t1", teamName: "Ops", level } });
  const sessionShare = (level: "view" | "operate") => ({ hostId: "h1", hostLabel: "box", sessionKey: SESSION, origin: "team" as const, share: { teamId: "t1", teamName: "Ops", level } });

  it("[TC-PDTEAM-199] a run a team shares with me opens its session read only, unless a host or session share lets me operate it", () => {
    for (const level of ["view", "run"] as const) {
      const run = { sharing: team(level) };
      // Not reachable through any host or session share I have, or reachable at view: read only.
      expect(runSessionReadOnly(run, undefined, [], native)).toBe(true);
      expect(runSessionReadOnly(run, undefined, [], tmux)).toBe(true);
      expect(runSessionReadOnly(run, host(hostShare("view")), [], tmux)).toBe(true);
      expect(runSessionReadOnly(run, undefined, [sessionShare("view")], native)).toBe(true);
      // A host or the session shared with me to operate: as the dashboard opens it.
      expect(runSessionReadOnly(run, host(hostShare("operate")), [], tmux)).toBe(false);
      expect(runSessionReadOnly(run, host(hostShare("view")), [sessionShare("operate")], native)).toBe(false);
    }
  });

  it("[TC-PDTEAM-199] my own run's session opens as before, and as the dashboard would open it", () => {
    for (const run of [{}, { sharing: { origin: "personal" } }, { sharing: { origin: "organization" } }]) {
      expect(runSessionReadOnly(run, host({ origin: "personal" }), [], native)).toBe(false);
      expect(runSessionReadOnly(run, host(undefined), [], tmux)).toBe(false);
      expect(runSessionReadOnly(run, undefined, [], native)).toBe(false);
      // A host a team shares with me to view is read only on the dashboard too.
      expect(runSessionReadOnly(run, host(hostShare("view")), [], tmux)).toBe(true);
    }
  });

  it("[TC-PDTEAM-199] the dialog's grid is told which panes are read only, from the run and the shell's shares", () => {
    const dialog = readFileSync(fileURLToPath(new URL("./components/session-actions.svelte", import.meta.url)), "utf8");
    expect(dialog).toMatch(/readOnlyFor=\{[^}]*runSessionReadOnly\(/);
    const page = readFileSync(fileURLToPath(new URL("../../routes/(shell)/workflows/runs/[runId]/+page.svelte", import.meta.url)), "utf8");
    // Every place the run page draws the session's actions passes the run.
    const uses = page.match(/<SessionActions [^>]*\/>/g) ?? [];
    expect(uses.length).toBeGreaterThan(0);
    for (const use of uses) expect(use).toContain("{run}");
  });
});
