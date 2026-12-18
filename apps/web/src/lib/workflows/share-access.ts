import { isTeamEntry, sharingOf } from "#lib/team-shares/list-origin.js";

/**
 * What the workflow editor and the run page offer, mirrored from the API's rules so that nothing is offered
 * the server would refuse.
 *
 * A workflow reached through a team share carries `sharing` (`GET /workflows/:id`, `GET /workflows/runs/:id`).
 * ⚠ THE FLEET ROLE (`canManage`) DESCRIBES ONLY THE CALLER'S OWN SCOPE, and a personal scope always has it: a
 * member reading a teammate's shared workflow is never its owner's administrator. Through a share the API
 * opens viewing at `view`, and at `run` starting the workflow while it is on and cancelling a run the
 * member started (`apps/api/src/fleet/access-levels.ts`); everything else stays with the owner.
 */
export interface EditorAccess {
  /** Change the draft and save it: the graph, the node panel, the settings tab, the JSON view's apply. */
  edit: boolean;
  /** Start a run from the header: the owner's test run, or a member's run at `run` while the workflow is on. */
  run: boolean;
  /** The trace beside the graph (`POST /workflows/:id/trace`). */
  trace: boolean;
  /** The node panel's section that runs one judge by itself (`POST /workflows/:id/node-runs`). */
  nodeRun: boolean;
  /** The JSON view and its download: the document, which a share leaves to the owner's export. */
  json: boolean;
  /** The fleet role's extras inside the panels (defining a program, the connections' settings). */
  manage: boolean;
}

export interface RunAccess {
  /** Pause, resume, edit a step ahead, retry, skip, continue, start now, stop the clean-up, let the run type again. */
  change: boolean;
  /** Cancel the run. */
  cancel: boolean;
}

export interface Viewer {
  userId: string;
  canManage: boolean;
}

/** Fields the API withholds from a team's reader (`definitionForSharedReader`): showing them empty would say something false. */
export const WITHHELD_FROM_TEAM: readonly string[] = ["approvers", "cwd", "hostId", "hostIds"];

/**
 * The level a team share gives, or null for the caller's own (mine, the organization's, an API without the field).
 * A team entry the client cannot read is taken as `view`: it is someone else's either way.
 */
export function teamLevel(item: { sharing?: unknown }): "view" | "run" | "operate" | null {
  const sharing = sharingOf(item);
  if (isTeamEntry(sharing)) return sharing?.share?.level ?? "view";
  const raw = item.sharing as { origin?: unknown } | null | undefined;
  return typeof raw === "object" && raw !== null && raw.origin === "team" ? "view" : null;
}

export function editorAccess(workflow: { ownerId: string; enabled: boolean; sharing?: unknown }, viewer: Viewer): EditorAccess {
  const level = teamLevel(workflow);
  if (level !== null) return { edit: false, run: level === "run" && workflow.enabled, trace: false, nodeRun: false, json: false, manage: false };
  // The API's rule for the caller's own scope: the owner or a fleet administrator, who may also try it while it is off.
  const edit = workflow.ownerId === viewer.userId || viewer.canManage;
  return { edit, run: edit, trace: true, nodeRun: true, json: true, manage: viewer.canManage };
}

export function runAccess(run: { ownerId: string; sharing?: unknown; startedByYou?: boolean }, viewer: Viewer): RunAccess {
  const level = teamLevel(run);
  if (level !== null) return { change: false, cancel: level === "run" && run.startedByYou === true };
  const change = viewer.canManage || run.ownerId === viewer.userId;
  return { change, cancel: change };
}
