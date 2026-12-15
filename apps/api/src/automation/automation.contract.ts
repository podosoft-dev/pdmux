/** The automation routes, kept beside the plugin so the contract test can hold them to it. */
export const AUTOMATION_HTTP_ROUTES = [
  "POST /terminal/:hostId/sessions/automation",
  "POST /terminal/:hostId/sessions/send",
  "POST /terminal/:hostId/sessions/keys",
  "POST /terminal/:hostId/sessions/start",
  "POST /terminal/:hostId/sessions/screen",
  "POST /terminal/:hostId/sessions/lease",
  "POST /terminal/leases/:leaseId/renew",
  "DELETE /terminal/leases/:leaseId",
  "GET /terminal/dispatches/:dispatchId",
] as const;

export const AUTOMATION_DOCUMENTED_HTTP_ROUTES = AUTOMATION_HTTP_ROUTES.map((route) =>
  route.replace(/:([A-Za-z][A-Za-z0-9_]*)/g, "{$1}"));
