// This owned file is never overwritten by `podo update`. Declare the
// application's on/off settings and their defaults here. They are stored with
// PodoKit's feature flags in app_setting: administrators change them through
// PUT /account/settings, the API reads them with SettingsService.getBool(), and
// GET /account/capabilities returns them as `appFlags`, so do not put anything
// secret in a name. A missing row keeps the default.
//
// mcpEnabled is pdmux's MCP kill switch. It ships on because host-scoped MCP keys
// were in use before the switch existed; mcp/mcp-enabled.ts reads the stored row
// across replicas.
//
// automationEnabled lets pdmux type into sessions at all: workflows, the session
// dispatch endpoints and their MCP tools. It ships OFF — pdmux's rule is that it
// never types into a terminal, and an upgrade must not change that on its own.
// automation/automation-enabled.ts reads it across replicas and fails closed.
//
// workflowsEnabled lets workflows run: their triggers, steps and webhook. It ships
// OFF for the same reason, and a workflow's session steps need automationEnabled as
// well. workflows/workflows-enabled.ts reads it across replicas and fails closed.
//
// teamSharing lets a person open a host, a terminal session or a workflow of their
// own to a team they are in (resource_shares, fleet/access.ts). It ships OFF, and
// off is exactly the behaviour before team sharing: a share row opens nothing and
// the share routes answer 404. fleet/team-sharing-enabled.ts reads it across
// replicas and fails closed.
export const APP_FLAG_DEFAULTS = { mcpEnabled: true, automationEnabled: false, workflowsEnabled: false, teamSharing: false } satisfies Record<string, boolean>;
