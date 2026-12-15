import { describe, expect, it } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * [TC-PDFLOW-666] Every code the continue, retry, start and approval routes answer has a sentence in `workflows.errors`,
 * in both languages: the web says a refusal by its code, and a code without a sentence reaches a person as "Something
 * went wrong" (a continue refused because another run held its issue did, until 0.23.0).
 *
 * The route lists were found by reading the routes through to their throws (auth, the server switch, the body check,
 * the rate limit, the service, the engine, the continue plan's table, the session lease, the web's proxy). A ratchet
 * keeps them honest: every code thrown as a literal `AppException` in this folder is either one of them or one of
 * `OTHER_ROUTES`, so a new throw here fails until someone says which routes answer it.
 */
const COMMON = [
  "AUTH_REQUIRED", "API_KEY_INVALID", "API_KEY_FORBIDDEN", "TWO_FACTOR_REQUIRED", "RATE_LIMIT_EXCEEDED", "RATE_LIMIT_UNAVAILABLE",
  "DATABASE_UNAVAILABLE", "VALIDATION_ERROR", "TEXT_NOT_STORABLE", "INTERNAL_ERROR", "PAYLOAD_TOO_LARGE", "BACKEND_UNAVAILABLE",
  "BACKEND_TIMEOUT", "FLEET_SCOPE_REQUIRED",
] as const;

const ROUTES: Record<string, readonly string[]> = {
  "POST /workflows/runs/:runId/continue": [
    "WORKFLOWS_DISABLED", "RUN_NOT_FOUND", "WORKFLOW_NOT_FOUND", "WORKFLOW_FORBIDDEN", "WORKFLOW_DISABLED", "RUN_NOT_FINISHED", "CLEANUP_RUNNING",
    "NODE_NOT_FOUND", "NODE_IS_TRIGGER", "CONTINUE_FROM_CLEANUP", "CONTINUE_NOT_READY", "CONTINUE_BRANCH_OPEN", "CONTINUE_REFERENCE_UNRESOLVED",
    "CONTINUE_CONFIRM_REQUIRED", "SESSION_TAKEN", "LEASE_INTERVENED", "CONTINUE_SUBJECT_HELD", "WORKFLOW_INVALID",
  ],
  "POST /workflows/runs/:runId/steps/:stepId/retry": [
    "RUN_NOT_FOUND", "WORKFLOW_FORBIDDEN", "STEP_NOT_FOUND", "STEP_NOT_RETRYABLE", "RUN_REVISION_CHANGED", "RUN_HANDED_OVER", "CLEANUP_RAN",
    "RUN_NOT_RESUMABLE", "SESSION_TAKEN", "SESSION_NOT_PICKED", "HOST_NOT_FOUND", "AGENT_STILL_WAITING", "SESSION_NOT_READY", "WORKFLOW_INVALID",
  ],
  "POST /workflows/:workflowId/runs": [
    "WORKFLOWS_DISABLED", "WORKFLOW_NOT_FOUND", "WORKFLOW_FORBIDDEN", "TEXT_NOT_STORABLE", "TEXT_TOO_COMPLEX", "WORKFLOW_DISABLED", "WORKFLOW_INVALID",
    "DRY_RUN_MANUAL_ONLY",
  ],
  "POST /workflows/approvals/:stepId": [
    "APPROVAL_NOT_FOUND", "APPROVAL_TIMED_OUT", "WORKFLOW_FORBIDDEN", "APPROVAL_STARTED_BY_THIS_KEY", "APPROVAL_OPTION_INVALID",
    "APPROVAL_GRANT_NEEDS_PERSON", "APPROVAL_DECIDED", "APPROVAL_CLOSED",
  ],
};

/** Thrown in this folder, answered only by other routes (save, edit, pause, webhook, clean-up, claims). */
const OTHER_ROUTES: readonly string[] = [
  "APPROVER_NOT_MEMBER", "CLAIM_NO_LEASE", "CLEANUP_NOT_RUNNING", "FLEET_ADMIN_REQUIRED", "RUN_FINISHED", "RUN_NOT_PAUSED", "RUN_NOT_RUNNING",
  "STEP_STARTED", "WEBHOOK_NOT_FOUND", "WEBHOOK_SIGNATURE_INVALID", "WORKFLOW_NOT_WEBHOOK", "WORKFLOW_RUNNING", "WORKFLOW_SCHEDULE_INVALID",
  "WORKFLOW_VERSION_NOT_FOUND",
];

function errorsIn(language: string): Record<string, string> {
  const catalogue = JSON.parse(readFileSync(join(__dirname, `../../../web/src/lib/i18n/catalogs/app/${language}.json`), "utf8")) as { workflows: { errors: Record<string, string> } };
  return catalogue.workflows.errors;
}

function thrownHere(): Set<string> {
  const codes = new Set<string>();
  for (const name of readdirSync(__dirname)) {
    if (!name.endsWith(".ts") || name.includes(".spec.")) continue;
    for (const match of readFileSync(join(__dirname, name), "utf8").matchAll(/AppException\(\s*"([A-Z][A-Z0-9_]+)"/g)) codes.add(match[1]!);
  }
  return codes;
}

describe("[TC-PDFLOW-666] the codes of the continue, retry, start and approval routes are said in words", () => {
  const answered = new Set([...COMMON, ...Object.values(ROUTES).flat()]);

  for (const language of ["en", "ko"]) {
    it(`each has a sentence in ${language}`, () => {
      const errors = errorsIn(language);
      const silent = [...answered].filter((code) => typeof errors[code] !== "string" || errors[code]!.trim() === "").sort();
      expect(silent).toEqual([]);
    });
  }

  it("every code this folder throws is listed under a route or under OTHER_ROUTES", () => {
    const unplaced = [...thrownHere()].filter((code) => !answered.has(code) && !OTHER_ROUTES.includes(code)).sort();
    expect(unplaced).toEqual([]);
    // And the other list only names codes still thrown here, so it cannot hide a route's code.
    expect(OTHER_ROUTES.filter((code) => !thrownHere().has(code) || answered.has(code))).toEqual([]);
  });
});
