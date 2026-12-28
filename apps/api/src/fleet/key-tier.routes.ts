/**
 * What `[TC-PDAUTO-217]` (`key-tier.live.spec.ts`) knows about the server's routes. The test finds the
 * routes by itself; these are the decisions it cannot find.
 *
 * ⚠ A NEW ROUTE FAILS THAT TEST UNTIL IT IS DECIDED. Ask what a member of the organization who does not
 * administer it may do with the route:
 *
 * - Nothing, because it administers: guard it with `assertCanManageFleet` (or PodoKit's
 *   `requireAdmin`). It is then refused to a write key too, and needs no line here. When a missing field
 *   answers before the judgement, add a body to `bodyFor` so that the judgement is what is asked.
 * - Nothing, but a write key of an administrator keeps it: `KEPT_FOR_WRITE_KEYS`. That is a decision
 *   about keys, and MCP has to allow a write token the same (docs/MCP.md §1).
 * - Something: `MEMBERS_MAY`, in the group that says why.
 */

const lines = (text: string): string[] => text.trim().split("\n").map((line) => line.trim());

/** Refused to a member, and still open to an administrator's write key: MCP's write tier has the same. */
export const KEPT_FOR_WRITE_KEYS: ReadonlySet<string> = new Set(lines(`
  POST /hosts
  PATCH /hosts/:hostId
  POST /hosts/:hostId/enrollments
  POST /hosts/:hostId/tokens
  POST /hosts/:hostId/agent/update
  GET /hosts/:hostId/enrollments/current
  GET /hosts/:hostId/tokens
  GET /hosts/:hostId/mcp-keys
  GET /vm/providers/:providerId/catalog
  GET /http-connections/:id/stage-values
`));

/** For anybody, signed in or not, or for a caller with a credential of its own (an agent, a machine, a webhook). */
const OPEN = lines(`
  POST /.well-known/oauth-authorization-server
  POST /.well-known/oauth-authorization-server/*
  POST /.well-known/oauth-protected-resource
  POST /.well-known/oauth-protected-resource/*
  POST /.well-known/openid-configuration
  GET /agent-kit
  GET /agent-kit/manifest
  POST /agent/enroll
  GET /machine/ping
  GET /profile-images/:fileName
  GET /site/favicon
  GET /site/settings
  POST /workflows/hooks/:token
`);

/** The person's own account, settings, files and streams. Where a key may not stand in for them, it is refused there. */
const OWN = lines(`
  GET /account/api-key-scopes
  GET /account/api-keys
  POST /account/api-keys
  DELETE /account/api-keys/:id
  GET /account/api-key-permissions
  DELETE /account/api-key-permissions/:id
  GET /secret-requests/:id
  POST /secret-requests/:id/value
  POST /secret-requests/:id/choices
  GET /account/capabilities
  GET /account/locale
  PUT /account/locale
  GET /account/mcp-tokens
  POST /account/mcp-tokens
  DELETE /account/mcp-tokens/:id
  GET /account/mcp-tokens/policy
  GET /account/me
  POST /account/profile-image
  DELETE /account/profile-image
  GET /account/require-2fa
  GET /account/sessions
  DELETE /account/sessions/:id
  GET /account/teams
  GET /shares
  POST /shares
  GET /shares/mine
  GET /shares/resources
  GET /shares/sessions
  PATCH /shares/:shareId
  DELETE /shares/:shareId
  GET /account/team-members
  GET /desktop/appearance
  PUT /desktop/appearance
  GET /events/stream
  GET /jobs/:id
  POST /jobs
  GET /notifications
  GET /notify/actions/:token
  POST /notify/actions/:token
  GET /notify/telegram/link
  POST /notify/telegram/link
  DELETE /notify/telegram/link
  GET /prefs
  PUT /prefs/hosts/:hostId
  POST /prefs/layouts
  PUT /prefs/layouts/:name
  PATCH /prefs/layouts/:name
  DELETE /prefs/layouts/:name
  PUT /storage/:key
`);

/** The desktop app's own routes: its device's link, and what it needs of the server. */
const DESKTOP = lines(`
  GET /desktop/agents
  GET /desktop/agents/:version
  GET /desktop/agents/:version/:file
  POST /desktop/agents/:version/prefetch
  GET /desktop/capabilities
  GET /desktop/context
  POST /desktop/link
  DELETE /desktop/link
  POST /desktop/local/control
  POST /desktop/resolve
  POST /desktop/server/*
  GET /desktop/status
  POST /desktop/sync
  PUT /hosts/:hostId/desktop-link
`);

/** Seeing the organization's hosts and setup. */
const READS = lines(`
  GET /ai-cli-installs
  GET /ai-programs
  GET /ais
  GET /ais/:key/uses
  GET /fleet/events
  GET /fleet/scope
  GET /fleet/settings
  GET /hosts
  GET /hosts/:hostId
  GET /hosts/:hostId/icon/:imageId
  GET /hosts/:hostId/exposures
  GET /hosts/:hostId/git-roots
  GET /hosts/:hostId/metrics
  GET /hosts/:hostId/repos
  GET /hosts/:hostId/repos/:repoId
  GET /hosts/:hostId/repos/:repoId/commits/:sha/blob
  GET /hosts/:hostId/repos/:repoId/commits/:sha/detail
  GET /hosts/:hostId/repos/:repoId/commits/:sha/tree
  GET /hosts/:hostId/repos/:repoId/working-diff
  GET /hosts/:hostId/services
  GET /http-connections
  GET /identity-icons
  GET /identity-icons/:key/:theme/:imageId
  GET /integrations/cloudflare
  GET /vm/provider-kinds
  GET /vm/providers
`);

/**
 * Everyday work on the hosts. Four of these also hold something a member is refused, judged inside the
 * route by the same `canManageFleet`: a forced power change, a forced release of a claim, a CLI that
 * asks nobody (`[TC-PDAUTO-213]`), and a workflow that starts one or somebody else's (`[TC-PDAUTO-214]`).
 * Three are a signed-in person's, and refuse inside the route a key of every tier that a server administrator has not given
 * `runs:override`: starting a run past its lock group, letting a run type again after a person did, and running one step by itself
 * (the last test).
 */
const WORK = lines(`
  GET /claims
  PUT /claims
  POST /claims/check
  POST /claims/:claimId/release
  GET /hosts/:hostId/file-transfers
  POST /hosts/:hostId/file-transfers
  GET /hosts/:hostId/file-transfers/:id
  DELETE /hosts/:hostId/file-transfers/:id
  POST /hosts/:hostId/file-transfers/:id/control
  GET /hosts/:hostId/file-transfers/:id/download
  GET /hosts/:hostId/file-transfers/:id/entries
  PUT /hosts/:hostId/file-transfers/:id/entries/:entryId/chunk
  POST /hosts/:hostId/file-transfers/:id/entries/:entryId/commit
  POST /hosts/:hostId/file-transfers/:id/entries/:entryId/decision
  POST /hosts/:hostId/file-transfers/:id/entries/:entryId/reconcile
  POST /hosts/:hostId/file-transfers/:id/manifest
  GET /hosts/:hostId/files
  DELETE /hosts/:hostId/files
  GET /hosts/:hostId/files/content
  GET /hosts/:hostId/files/download
  GET /hosts/:hostId/files/resolve
  POST /hosts/:hostId/files/upload
  POST /hosts/:hostId/vm/power
  GET /notes
  GET /chat/session
  GET /chat/sessions
  GET /chat/unseen
  PUT /chat/seen
  PUT /chat/seen-all
  GET /conversations
  GET /conversations/:id
  POST /conversations
  POST /conversations/:id/disconnect
  DELETE /conversations/:id/outgoing/:outgoingId
  POST /conversations/:id/send
  POST /conversations/:id/answer
  POST /conversations/start
  GET /notes/exchanges
  GET /notes/history
  GET /notes/session
  POST /notes
  PUT /notes/accepting
  POST /notes/ack
  POST /notes/nudge
  POST /notes/read
  POST /terminal/:hostId/copy-mode
  POST /terminal/:hostId/history
  POST /terminal/:hostId/sessions/automation
  POST /terminal/:hostId/sessions/keys
  POST /terminal/:hostId/sessions/lease
  POST /terminal/:hostId/sessions/picture
  POST /terminal/:hostId/sessions/rename
  POST /terminal/:hostId/sessions/screen
  POST /terminal/:hostId/sessions/send
  POST /terminal/:hostId/sessions/start
  POST /terminal/:hostId/sessions/terminate
  GET /terminal/dispatches/:dispatchId
  DELETE /terminal/leases/:leaseId
  POST /terminal/leases/:leaseId/renew
  GET /workflows
  POST /workflows
  GET /workflows/:workflowId
  PUT /workflows/:workflowId
  PATCH /workflows/:workflowId
  DELETE /workflows/:workflowId
  GET /workflows/:workflowId/export
  GET /workflows/:workflowId/issues
  GET /workflows/:workflowId/issues/moves
  POST /workflows/:workflowId/issues/forget
  POST /workflows/:workflowId/node-runs
  POST /workflows/:workflowId/runs
  POST /workflows/:workflowId/trace
  GET /workflows/:workflowId/versions
  GET /workflows/:workflowId/versions/:version
  POST /workflows/:workflowId/webhook
  GET /workflows/approvals
  POST /workflows/approvals/:stepId
  POST /workflows/import
  GET /workflows/groups
  GET /workflows/runs
  GET /workflows/runs/:runId
  GET /workflows/runs/:runId/steps/:stepId/conversation
  GET /workflows/runs/:runId/steps/:stepId/output
  POST /workflows/runs/:runId/cancel
  POST /workflows/runs/:runId/cleanup/stop
  POST /workflows/runs/:runId/continue
  POST /workflows/runs/:runId/edits
  POST /workflows/runs/:runId/leases/:leaseId/acknowledge
  POST /workflows/runs/:runId/pause
  POST /workflows/runs/:runId/resume
  POST /workflows/runs/:runId/start-now
  POST /workflows/runs/:runId/steps/:stepId/retry
  POST /workflows/runs/:runId/steps/:stepId/skip
`);

export const MEMBERS_MAY: ReadonlySet<string> = new Set([...OPEN, ...OWN, ...DESKTOP, ...READS, ...WORK]);
