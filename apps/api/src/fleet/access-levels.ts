import type { NeededLevel } from "./access";

/**
 * What each route that names a host, a workflow, a run or an approval step needs from a team share.
 *
 * `view`, `operate` (hosts and terminal sessions) and `run` (workflows) are the levels a share can hold;
 * `home` means a share never opens the route and only the resource's own scope reaches it, under the
 * rules it has today. The route's handler asks `AccessService` (`fleet/access.ts`) for this level.
 *
 * ⚠ A NEW ROUTE FAILS `[TC-PDTEAM-011]` (`access-levels.spec.ts`) UNTIL IT IS HERE. Decide it the way
 * the table below does: reading what is on the screen is `view`; reading files, diffs or a terminal's
 * input, or changing what runs on the machine, is `operate`; changing the host's or the workflow's
 * set-up, its keys and tokens, is `home`. A route that is removed or renamed fails the same test until
 * its line goes.
 *
 * `note` holds the part of the rule a level cannot say; the route's handler enforces it.
 */
export interface RouteNeed {
  need: NeededLevel;
  note?: string;
}

const view: RouteNeed = { need: "view" };
const operate: RouteNeed = { need: "operate" };
const home: RouteNeed = { need: "home" };

export const ROUTE_LEVELS: Readonly<Record<string, RouteNeed>> = {
  // A host and what the host's card shows.
  "GET /hosts/:hostId": view,
  "GET /hosts/:hostId/icon/:imageId": view,
  "GET /hosts/:hostId/services": view,
  "GET /hosts/:hostId/exposures": view,
  "GET /hosts/:hostId/metrics": view,
  "GET /hosts/:hostId/repos": { need: "view", note: "Names and state only." },
  "GET /hosts/:hostId/repos/:repoId": { need: "view", note: "Name and state only." },
  "PUT /prefs/hosts/:hostId": { need: "view", note: "The caller's own preference for a host they can see." },
  // The host's set-up stays with its scope.
  "PATCH /hosts/:hostId": home,
  "GET /hosts/:hostId/credentials": { need: "home", note: "A signed-in fleet administrator, or a key of theirs with hosts:credentials; a share never covers credentials." },
  "POST /hosts/:hostId/sign-ins": { need: "home", note: "A signed-in fleet administrator, or a key of theirs with hosts:ai-sign-in." },
  "GET /hosts/:hostId/sign-ins/:id": { need: "home", note: "Who started it only, and the person whose key did." },
  "DELETE /hosts/:hostId/sign-ins/:id": { need: "home", note: "Who started it only, and the person whose key did." },
  "DELETE /hosts/:hostId": home,
  "PUT /hosts/:hostId/enabled": home,
  "POST /hosts/:hostId/move": home,
  "POST /hosts/:hostId/services": home,
  "PUT /hosts/:hostId/services/reorder": home,
  "PATCH /hosts/:hostId/services/:id": home,
  "DELETE /hosts/:hostId/services/:id": home,
  "POST /hosts/:hostId/services/:id/exposures": home,
  "PATCH /hosts/:hostId/services/:id/exposures/:exposureId": home,
  "DELETE /hosts/:hostId/services/:id/exposures/:exposureId": home,
  "GET /hosts/:hostId/git-roots": { need: "operate", note: "Folder paths on the machine." },
  "POST /hosts/:hostId/git-roots": home,
  "PATCH /hosts/:hostId/git-roots/:id": home,
  "DELETE /hosts/:hostId/git-roots/:id": home,
  "POST /hosts/:hostId/enrollments": home,
  "GET /hosts/:hostId/enrollments/current": home,
  "DELETE /hosts/:hostId/enrollments/:id": home,
  "GET /hosts/:hostId/tokens": home,
  "POST /hosts/:hostId/tokens": home,
  "POST /hosts/:hostId/tokens/:id/rotate": home,
  "DELETE /hosts/:hostId/tokens/:id": home,
  "POST /hosts/:hostId/agent/update": home,
  "GET /hosts/:hostId/mcp-keys": home,
  "POST /hosts/:hostId/mcp-keys": home,
  "DELETE /hosts/:hostId/mcp-keys/:id": home,
  "PUT /hosts/:hostId/desktop-link": { need: "home", note: "Desktop sync reads one scope." },
  // Code and files on the machine.
  "GET /hosts/:hostId/repos/:repoId/working-diff": operate,
  "GET /hosts/:hostId/repos/:repoId/commits/:sha/detail": operate,
  "GET /hosts/:hostId/repos/:repoId/commits/:sha/tree": operate,
  "GET /hosts/:hostId/repos/:repoId/commits/:sha/blob": operate,
  "GET /hosts/:hostId/files": operate,
  "GET /hosts/:hostId/files/content": operate,
  "GET /hosts/:hostId/files/resolve": operate,
  "GET /hosts/:hostId/files/download": operate,
  "POST /hosts/:hostId/files/upload": operate,
  "DELETE /hosts/:hostId/files": operate,
  "GET /hosts/:hostId/file-transfers": operate,
  "POST /hosts/:hostId/file-transfers": operate,
  "GET /hosts/:hostId/file-transfers/:id": operate,
  "DELETE /hosts/:hostId/file-transfers/:id": operate,
  "GET /hosts/:hostId/file-transfers/:id/entries": operate,
  "POST /hosts/:hostId/file-transfers/:id/manifest": operate,
  "POST /hosts/:hostId/file-transfers/:id/control": operate,
  "POST /hosts/:hostId/file-transfers/:id/entries/:entryId/reconcile": operate,
  "POST /hosts/:hostId/file-transfers/:id/entries/:entryId/decision": operate,
  "PUT /hosts/:hostId/file-transfers/:id/entries/:entryId/chunk": operate,
  "POST /hosts/:hostId/file-transfers/:id/entries/:entryId/commit": operate,
  "GET /hosts/:hostId/file-transfers/:id/download": operate,
  "POST /hosts/:hostId/collect": operate,
  // VMs.
  "POST /hosts/:hostId/vm/power": { need: "operate", note: "A forced power-off stays home." },
  "PUT /hosts/:hostId/vm": home,
  "DELETE /hosts/:hostId/vm": home,
  "POST /hosts/:hostId/vm/delete": home,
  "POST /hosts/:hostId/vm/enroll": home,
  // Terminal.
  "WS /terminal/ws": { need: "view", note: "View reads only; typing needs operate. The host id is in the query." },
  "POST /terminal/:hostId/history": view,
  "POST /terminal/:hostId/sessions/screen": view,
  "POST /terminal/:hostId/copy-mode": operate,
  "POST /terminal/:hostId/sessions/rename": operate,
  "POST /terminal/:hostId/sessions/terminate": operate,
  "POST /terminal/:hostId/sessions/send": operate,
  "POST /terminal/:hostId/sessions/picture": { need: "operate", note: "Decided on the session, as typing into it: one shared session takes a picture without the host's files." },
  "POST /terminal/:hostId/sessions/keys": operate,
  "POST /terminal/:hostId/sessions/start": { need: "operate", note: "Starting a CLI that asks before nothing stays home." },
  "POST /terminal/:hostId/sessions/lease": operate,
  "POST /terminal/:hostId/sessions/automation": home,
  // Workflows: viewing hides secrets and webhook addresses.
  "GET /workflows/:workflowId": { need: "view", note: "Without secrets or the webhook address." },
  "GET /workflows/:workflowId/issues": view,
  "GET /workflows/:workflowId/issues/moves": view,
  "POST /workflows/:workflowId/issues/forget": home,
  "GET /workflows/:workflowId/versions": view,
  "GET /workflows/:workflowId/versions/:version": { need: "view", note: "Without secrets or the webhook address." },
  "GET /workflows/runs/:runId": { need: "view", note: "Decided through the run's workflow." },
  "GET /workflows/runs/:runId/steps/:stepId/output": { need: "view", note: "What the run's detail shows of the step, while it runs." },
  "GET /workflows/runs/:runId/steps/:stepId/conversation": { need: "view", note: "And the host's files (operate on the host): a shared run alone does not open it." },
  "POST /workflows/:workflowId/runs": { need: "run", note: "A signed-in person only." },
  "POST /workflows/runs/:runId/cancel": { need: "run", note: "Only a run the caller started." },
  "POST /workflows/approvals/:stepId": { need: "home", note: "The owner or a designated approver; a share never approves, and the member who started the run cannot." },
  "PUT /workflows/:workflowId": home,
  "PATCH /workflows/:workflowId": home,
  "DELETE /workflows/:workflowId": home,
  "GET /workflows/:workflowId/export": home,
  "POST /workflows/:workflowId/webhook": home,
  "POST /workflows/:workflowId/trace": home,
  "POST /workflows/:workflowId/node-runs": home,
  "POST /workflows/runs/:runId/edits": home,
  "POST /workflows/runs/:runId/pause": home,
  "POST /workflows/runs/:runId/resume": home,
  "POST /workflows/runs/:runId/start-now": home,
  "POST /workflows/runs/:runId/leases/:leaseId/acknowledge": home,
  "POST /workflows/runs/:runId/continue": home,
  "POST /workflows/runs/:runId/cleanup/stop": home,
  "POST /workflows/runs/:runId/steps/:stepId/retry": home,
  "POST /workflows/runs/:runId/steps/:stepId/skip": home,
};

/** The routes that name a shareable resource in their path, and the terminal socket, whose host is in its query. */
const NAMES_A_RESOURCE = /:(hostId|workflowId|runId|stepId)(\/|$)/;
const ALSO_DECIDED = new Set(["WS /terminal/ws"]);

export const LEVELS: readonly NeededLevel[] = ["view", "operate", "run", "home"];

/** The routes the table must decide, from the server's own list. */
export function routesToDecide(routes: readonly { method: string; path: string }[]): string[] {
  return [...new Set(routes.map(({ method, path }) => `${method} ${path}`))]
    .filter((route) => NAMES_A_RESOURCE.test(route) || ALSO_DECIDED.has(route))
    .sort();
}

/** What is wrong with the table against the server's routes: routes it misses, lines for routes there are not, and levels that are not levels. */
export function compareRouteTable(
  routes: readonly { method: string; path: string }[],
  table: Readonly<Record<string, RouteNeed>> = ROUTE_LEVELS,
): { missing: string[]; stale: string[]; badLevels: string[] } {
  const decide = routesToDecide(routes);
  const served = new Set(decide);
  return {
    missing: decide.filter((route) => !(route in table)),
    stale: Object.keys(table).filter((route) => !served.has(route)).sort(),
    badLevels: Object.entries(table).filter(([, entry]) => !LEVELS.includes(entry.need)).map(([route]) => route).sort(),
  };
}
