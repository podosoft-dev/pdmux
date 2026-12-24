/** Every route the workflow module serves. `workflow.http.spec.ts` keeps this list and the plugin equal. */
export const WORKFLOW_HTTP_ROUTES = [
  "GET /workflows",
  "POST /workflows",
  "POST /workflows/import",
  "GET /workflows/runs",
  "GET /workflows/groups",
  "GET /workflows/drain",
  "PUT /workflows/drain",
  "GET /workflows/runs/:runId",
  "GET /workflows/runs/:runId/steps/:stepId/output",
  "GET /workflows/runs/:runId/steps/:stepId/conversation",
  "POST /workflows/runs/:runId/cancel",
  "POST /workflows/runs/:runId/edits",
  "POST /workflows/runs/:runId/pause",
  "POST /workflows/runs/:runId/start-now",
  "POST /workflows/runs/:runId/resume",
  "POST /workflows/runs/:runId/leases/:leaseId/acknowledge",
  "POST /workflows/runs/:runId/continue",
  "POST /workflows/runs/:runId/cleanup/stop",
  "POST /workflows/runs/:runId/steps/:stepId/retry",
  "POST /workflows/runs/:runId/steps/:stepId/skip",
  "GET /workflows/approvals",
  "POST /workflows/approvals/:stepId",
  "POST /workflows/hooks/:token",
  "GET /workflows/:workflowId",
  "PUT /workflows/:workflowId",
  "PATCH /workflows/:workflowId",
  "DELETE /workflows/:workflowId",
  "GET /workflows/:workflowId/issues",
  "GET /workflows/:workflowId/issues/moves",
  "POST /workflows/:workflowId/issues/forget",
  "GET /workflows/:workflowId/versions",
  "GET /workflows/:workflowId/versions/:version",
  "GET /workflows/:workflowId/export",
  "POST /workflows/:workflowId/webhook",
  "POST /workflows/:workflowId/runs",
  "POST /workflows/:workflowId/trace",
  "POST /workflows/:workflowId/node-runs",
  "GET /ais",
  "POST /ais",
  "PUT /ais/:key",
  "DELETE /ais/:key",
  "GET /ais/:key/uses",
  "POST /ais/:key/rested",
] as const;

/** The public route a sender calls; it carries its own token and has no session. */
export const WORKFLOW_HOOK_ROUTE = "/workflows/hooks/:token";

/**
 * A webhook is public, so it gets a budget of its own: a sender retrying in a loop
 * spends this, not the general budget of whoever shares its address.
 */
export const WORKFLOW_HOOK_BUDGET = {
  method: "POST",
  pathPrefix: "/workflows/hooks",
  profile: { name: "workflow-hooks", limit: 60, ttlSeconds: 60 },
} as const;

/** Each manual start makes a run; a burst of them is a stuck button or a runaway script. */
export const WORKFLOW_RUN_BUDGET = {
  method: "POST",
  pathPrefix: "/workflows/:workflowId/runs",
  profile: { name: "workflow-runs", limit: 30, ttlSeconds: 60 },
} as const;

/** Continuing an ended run makes a run too, and is held to the same budget's size. */
export const WORKFLOW_CONTINUE_BUDGET = {
  method: "POST",
  pathPrefix: "/workflows/runs/:runId/continue",
  profile: { name: "workflow-continues", limit: 30, ttlSeconds: 60 },
} as const;

/**
 * A trace is a read that costs the server up to its time cap of one core (2 s); a script in a loop is held to this: at most
 * twenty a minute, which a person editing a workflow does not come near. Registered with the other workflow budgets (`RATE_LIMIT_ROUTES`).
 */
export const WORKFLOW_TRACE_BUDGET = {
  method: "POST",
  pathPrefix: "/workflows/:workflowId/trace",
  profile: { name: "workflow-traces", limit: 20, ttlSeconds: 60 },
} as const;

/** One node run by itself asks an AI CLI, which costs the person money each time: a hand pressing again and again stays under ten a minute. */
export const WORKFLOW_NODE_RUN_BUDGET = {
  method: "POST",
  pathPrefix: "/workflows/:workflowId/node-runs",
  profile: { name: "workflow-node-runs", limit: 10, ttlSeconds: 60 },
} as const;

/**
 * An open run page asks for a running command's output once a second. It spends a budget of its own, or an hour in front of a long
 * command would take the general one from everything else the person does: five such pages at once.
 */
export const WORKFLOW_LIVE_OUTPUT_BUDGET = {
  method: "GET",
  pathPrefix: "/workflows/runs/:runId/steps/:stepId/output",
  profile: { name: "workflow-live-output", limit: 300, ttlSeconds: 60 },
} as const;

/**
 * An open conversation is asked for every five seconds while it goes on, and each question may make a host read a mebibyte: five pages
 * at once, and a person who turns back through one of them as fast as the floor between two questions lets them.
 */
export const WORKFLOW_CONVERSATION_BUDGET = {
  method: "GET",
  pathPrefix: "/workflows/runs/:runId/steps/:stepId/conversation",
  profile: { name: "workflow-conversation", limit: 90, ttlSeconds: 60 },
} as const;

export const WORKFLOW_DOCUMENTED_HTTP_ROUTES = WORKFLOW_HTTP_ROUTES.map((route) => route.replace(/:([A-Za-z][A-Za-z0-9_]*)/g, "{$1}"));
