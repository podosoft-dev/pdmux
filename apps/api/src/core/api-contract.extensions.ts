import { AUTOMATION_DOCUMENTED_HTTP_ROUTES } from "../automation/automation.contract";
import { CLAIMS_DOCUMENTED_HTTP_ROUTES } from "../claims/claims.contract";
import { NOTES_DOCUMENTED_HTTP_ROUTES } from "../notes/notes.contract";
import { KEY_PERMISSION_HTTP_ROUTES } from "../key-permissions/key-permissions.http";
import { SECRET_REQUEST_HTTP_ROUTES } from "../secret-requests/secret-requests.http";
import { DESKTOP_HTTP_ROUTES } from "../desktop/desktop.module";
import { IDENTITY_ICON_HTTP_ROUTES } from "../identity-icons/identity-icons.http";
import { PDMUX_DOCUMENTED_HTTP_ROUTES } from "../pdmux/pdmux.contract";
import { VM_DOCUMENTED_HTTP_ROUTES } from "../vm/vm.contract";
import { WORKFLOW_DOCUMENTED_HTTP_ROUTES } from "../workflows/workflow.contract";

// This owned file is never overwritten by `podo update`. List the operations
// the application's own API must serve, as "METHOD /path". `bun run contract`
// fails when one is not registered or missing from the OpenAPI document, for
// example after a route was renamed or hidden by mistake. Parameters may use
// either syntax: "GET /reports/{id}" or "GET /reports/:id".
export const APP_DOCUMENTED_ROUTES: readonly string[] = [
  ...PDMUX_DOCUMENTED_HTTP_ROUTES,
  ...AUTOMATION_DOCUMENTED_HTTP_ROUTES,
  ...CLAIMS_DOCUMENTED_HTTP_ROUTES,
  ...NOTES_DOCUMENTED_HTTP_ROUTES,
  ...KEY_PERMISSION_HTTP_ROUTES,
  ...SECRET_REQUEST_HTTP_ROUTES,
  "GET /conversations",
  "GET /conversations/:id",
  "POST /conversations",
  "POST /conversations/:id/disconnect",
  "DELETE /conversations/:id/outgoing/:outgoingId",
  "PUT /conversations/retention",
  "POST /conversations/:id/send",
  "POST /conversations/:id/answer",
  "POST /conversations/start",
  ...DESKTOP_HTTP_ROUTES,
  ...IDENTITY_ICON_HTTP_ROUTES,
  ...VM_DOCUMENTED_HTTP_ROUTES,
  ...WORKFLOW_DOCUMENTED_HTTP_ROUTES,
];
