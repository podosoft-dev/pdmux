import { describe, expect, it } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * [TC-PDFLOW-666] Every code the continue, retry, skip, edit, start, node-run and approval routes answer has a sentence in `workflows.errors`,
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
  "DELETE /workflows/:workflowId": ["WORKFLOW_ISSUES_PENDING"],
  "POST /workflows/:workflowId/issues/forget": ["ISSUE_MEMORY_NOT_FOUND", "ISSUE_CLAIM_OPEN", "SUBJECT_STATE_BUSY"],
  "POST /workflows/runs/:runId/continue": [
    "WORKFLOWS_DISABLED", "RUN_NOT_FOUND", "WORKFLOW_NOT_FOUND", "WORKFLOW_FORBIDDEN", "WORKFLOW_DISABLED", "RUN_NOT_FINISHED", "CLEANUP_RUNNING", "AGENT_RUN_STOPPING",
    "NODE_NOT_FOUND", "NODE_IS_TRIGGER", "CONTINUE_FROM_CLEANUP", "CONTINUE_NOT_READY", "CONTINUE_BRANCH_OPEN", "CONTINUE_REFERENCE_UNRESOLVED",
    "CONTINUE_CONFIRM_REQUIRED", "CONTINUE_NOT_ALLOWED", "SESSION_TAKEN", "SESSION_MAY_BE_ANOTHER", "LEASE_INTERVENED", "CONTINUE_SUBJECT_HELD", "CONTINUE_SAVED_GONE",
    "CONTINUE_FILES_GONE", "WORKFLOW_INVALID", "APPROVAL_NEEDS_PERSON", "CONTINUE_NEEDS_APPROVER",
  ],
  "POST /workflows/runs/:runId/steps/:stepId/retry": [
    "ISSUE_GIVEN_BACK",
    "RUN_NOT_FOUND", "WORKFLOW_FORBIDDEN", "STEP_NOT_FOUND", "STEP_NOT_RETRYABLE", "RUN_REVISION_CHANGED", "RUN_HANDED_OVER", "CLEANUP_RAN", "CONTINUE_FILES_GONE",
    "RUN_NOT_RESUMABLE", "NODE_RUN_NEEDS_PERSON", "NODE_RUN_BUSY", "RUN_LIMIT_REACHED", "GROUP_BUSY", "SESSION_TAKEN", "SESSION_MAY_BE_ANOTHER", "SESSION_CLOSED", "SESSION_NOT_PICKED", "HOST_NOT_FOUND", "AGENT_STILL_WAITING", "SESSION_NOT_READY", "WORKFLOW_INVALID",
    "LEASE_INTERVENED", "AGENT_RUN_STOPPING", "SERVER_DRAINING",
  ],
  "POST /workflows/runs/:runId/steps/:stepId/skip": [
    "RUN_NOT_FOUND", "WORKFLOW_FORBIDDEN", "STEP_NOT_FOUND", "STEP_NOT_RETRYABLE", "SKIP_BRANCH_REQUIRED", "SKIP_BRANCH_INVALID", "SKIP_DECIDES_APPROVAL",
    "SKIP_NEEDS_APPROVER", "RUN_REVISION_CHANGED", "RUN_HANDED_OVER", "CLEANUP_RAN", "RUN_NOT_RESUMABLE", "RUN_LIMIT_REACHED", "GROUP_BUSY", "SESSION_TAKEN", "SESSION_CLOSED",
    "SESSION_NOT_PICKED", "LEASE_INTERVENED", "AGENT_RUN_STOPPING", "SERVER_DRAINING", "CONTINUE_FILES_GONE", "WORKFLOW_INVALID", "APPROVAL_NEEDS_PERSON",
  ],
  // A step's type is not a person's to set on the page, so its two refusals (NODE_TYPE_CHANGED, NODE_TYPE_INVALID) have no sentence.
  "POST /workflows/runs/:runId/edits": [
    "RUN_NOT_FOUND", "WORKFLOW_FORBIDDEN", "RUN_FINISHED", "RUN_REVISION_CHANGED", "STEP_STARTED", "NODE_NOT_FOUND", "NODE_IS_TRIGGER", "NODE_BRANCHES", "WORKFLOW_INVALID",
    "TEXT_TOO_COMPLEX", "FLEET_ADMIN_REQUIRED", "APPROVAL_NEEDS_PERSON", "EDIT_NEEDS_APPROVER",
  ],
  "POST /workflows/runs/:runId/start-now": [
    "WORKFLOWS_DISABLED", "RUN_NOT_FOUND", "WORKFLOW_FORBIDDEN", "APPROVAL_NEEDS_PERSON", "RUN_REVISION_CHANGED", "GROUP_NOT_WAITING", "OWNER_RUN_LIMIT",
    "RUN_LIMIT_REACHED", "OWNER_UNAUTHORIZED", "WORKFLOW_INVALID", "SERVER_DRAINING",
  ],
  "POST /workflows/runs/:runId/leases/:leaseId/acknowledge": [
    "APPROVAL_NEEDS_PERSON", "RUN_NOT_FOUND", "WORKFLOW_FORBIDDEN", "RUN_FINISHED", "LEASE_NOT_FOUND", "LEASE_INTERVENED", "RUN_REVISION_CHANGED",
  ],
  "POST /workflows/:workflowId/runs": [
    "WORKFLOWS_DISABLED", "WORKFLOW_NOT_FOUND", "WORKFLOW_FORBIDDEN", "TEXT_NOT_STORABLE", "TEXT_TOO_COMPLEX", "WORKFLOW_DISABLED", "WORKFLOW_INVALID",
    "DRY_RUN_MANUAL_ONLY",
  ],
  "POST /workflows/:workflowId/node-runs": [
    "WORKFLOWS_DISABLED", "WORKFLOW_NOT_FOUND", "WORKFLOW_FORBIDDEN", "NODE_RUN_NEEDS_PERSON", "TEXT_TOO_COMPLEX", "WORKFLOW_INVALID", "FLEET_ADMIN_REQUIRED",
    "APPROVER_NOT_MEMBER", "NODE_NOT_FOUND", "RUN_NOT_FOUND", "WORKFLOW_VERSION_NOT_FOUND", "NODE_RUN_VALUES_MISSING", "HOST_NOT_FOUND", "HOST_OUT_OF_SCOPE", "NODE_RUN_BUSY",
  ],
  "POST /workflows/approvals/:stepId": [
    "APPROVAL_NOT_FOUND", "APPROVAL_TIMED_OUT", "WORKFLOW_FORBIDDEN", "APPROVAL_STARTED_BY_THIS_KEY", "APPROVAL_OPTION_INVALID",
    "APPROVAL_GRANT_NEEDS_PERSON", "APPROVAL_DECIDED", "APPROVAL_CLOSED",
  ],
};

/**
 * Thrown in this folder, answered only by other routes (save, pause, trace, webhook, clean-up, claims). The conversation's own
 * are said where it is shown, and the page's spec asks for each in both languages (TC-PDAUTO-380).
 */
const OTHER_ROUTES: readonly string[] = [
  "CLAIM_NO_LEASE", "CLEANUP_NOT_RUNNING", "RUN_NOT_PAUSED", "RUN_NOT_RUNNING",
  "CONVERSATION_CHANGED", "CONVERSATION_LINK", "CONVERSATION_MISSING", "CONVERSATION_NONE", "CONVERSATION_NOT_FILE", "CONVERSATION_NOT_JSONL", "CONVERSATION_NO_ANSWER",
  "CONVERSATION_NO_HOME", "CONVERSATION_OUTSIDE_HOME", "CONVERSATION_PROTECTED", "CONVERSATION_SOON", "CONVERSATION_UNREADABLE",
  "TIER_INSUFFICIENT", "WEBHOOK_NOT_FOUND", "WEBHOOK_SIGNATURE_INVALID", "WORKFLOW_NOT_WEBHOOK", "WORKFLOW_RUNNING", "WORKFLOW_SCHEDULE_INVALID",
];

function errorsIn(language: string): Record<string, string> {
  const catalogue = JSON.parse(readFileSync(join(__dirname, `../../../web/src/lib/i18n/catalogs/app/${language}.json`), "utf8")) as { workflows: { errors: Record<string, string> } };
  return catalogue.workflows.errors;
}

function thrownHere(): Set<string> {
  const codes = new Set<string>();
  for (const name of readdirSync(__dirname)) {
    // A fixture's refusals stand in for another service's: no route here answers with them.
    if (!name.endsWith(".ts") || name.includes(".spec.") || name.includes(".fixture.")) continue;
    for (const match of readFileSync(join(__dirname, name), "utf8").matchAll(/AppException\(\s*"([A-Z][A-Z0-9_]+)"/g)) codes.add(match[1]!);
  }
  return codes;
}

describe("[TC-PDFLOW-666] the codes of the continue, retry, skip, edit, start and approval routes are said in words", () => {
  const answered = new Set([...COMMON, ...Object.values(ROUTES).flat()]);

  for (const language of ["en", "ko"]) {
    it(`each has a sentence in ${language}`, () => {
      const errors = errorsIn(language);
      const silent = [...answered].filter((code) => typeof errors[code] !== "string" || errors[code]!.trim() === "").sort();
      expect(silent).toEqual([]);
    });
  }

  it("[TC-PDAUTO-582] the refusal to go past an approval says who may", () => {
    for (const code of ["SKIP_NEEDS_APPROVER", "EDIT_NEEDS_APPROVER"]) {
      expect(errorsIn("en")[code]).toContain("Only someone who can answer that approval");
      expect(errorsIn("ko")[code]).toMatch(/\p{Script=Hangul}/u);
    }
  });

  it("[TC-PDAUTO-630] the refusal to skip says what is open instead: the failed step, not its group", () => {
    expect(errorsIn("en").SKIP_NEEDS_APPROVER).toContain("skip that step, not the group");
    // The other language says it too: as many sentences.
    const sentences = (language: string): number => errorsIn(language).SKIP_NEEDS_APPROVER!.split(/\.(?:\s|$)/).filter(Boolean).length;
    expect([sentences("en"), sentences("ko")]).toEqual([3, 3]);
  });

  it("[TC-PDAUTO-583] the refusal to continue a run nobody let start says who may", () => {
    expect(errorsIn("en").CONTINUE_NEEDS_APPROVER).toContain("Only someone who can answer its start approval");
    expect(errorsIn("ko").CONTINUE_NEEDS_APPROVER).toMatch(/\p{Script=Hangul}/u);
  });

  it("every code this folder throws is listed under a route or under OTHER_ROUTES", () => {
    const unplaced = [...thrownHere()].filter((code) => !answered.has(code) && !OTHER_ROUTES.includes(code)).sort();
    expect(unplaced).toEqual([]);
    // And the other list only names codes still thrown here, so it cannot hide a route's code.
    expect(OTHER_ROUTES.filter((code) => !thrownHere().has(code) || answered.has(code))).toEqual([]);
  });
});

/**
 * [TC-PDWEB-381] Every code a step or a run can end with has a sentence in `workflows.runView.codes` (or the clean-up's),
 * in both languages: without one, a Korean page showed the server's English message ("gt and lt compare numbers").
 *
 * The list was found by reading where a step or a run takes its code: the engine's `fail(...)` and its direct writes
 * (time-outs, cancel, skip, clean-up), the results of `@pdmux/core` the engine passes on (conditions, templates, repeat
 * groups), the judge, the issue and claim steps, and the codes the host agent answers a step with. A ratchet keeps the
 * engine's side honest: a new `fail("CODE", …)` in this folder fails until the code is listed here, with its sentences.
 */
const STEP_CODES: readonly string[] = [
  "AGENT_BUSY", "AGENT_DISCONNECTED", "AGENT_EXITED", "AGENT_SILENT", "AGENT_TOO_OLD", "AGENT_TURN_FAILED", "AGENT_TURN_INTERRUPTED", "AI_NONE_LEFT", "AI_NOT_ALLOWED", "AI_NO_OTHER_PROGRAM", "AI_UNKNOWN",
  "ALREADY_RUNNING", "APPROVAL_TIMED_OUT", "APPROVAL_TIMEOUT", "ASK_CHANGED", "AUTOMATION_DISABLED", "AUTOMATION_PAUSED", "BAD_PATTERN",
  "BYPASS_NOT_ALLOWED", "CANCELLED", "CHECK_FAILED", "CHECK_INVALID", "CHECK_NO_RECORD", "CHECK_PROMPT_NOT_SENT", "CHECK_UNANSWERED",
  "CHECK_UNAVAILABLE", "CLAIMS_UNAVAILABLE", "CLAIM_BRANCH_INVALID", "CLAIM_ISSUE_INVALID", "CLAIM_LIMIT_REACHED", "CLAIM_NO_LEASE",
  "CLAIM_PATHS_TOO_MANY", "CLAIM_PATH_INVALID", "CLAIM_REPO_INVALID", "CLAIM_SESSION_NOT_FOUND", "CLAIM_TTL_INVALID", "CLEANUP_ENDED",
  "CLEANUP_STOPPED", "CLEANUP_TIMED_OUT", "COMMAND_NOT_FOUND", "CONNECTION_NOT_FOUND", "CONNECTION_NOT_TRACKER", "DISPATCH_DISABLED",
  "DISPATCH_FAILED", "DISPATCH_NOT_SENT", "DISPATCH_TIMEOUT", "DISPATCH_UNCONFIRMED", "DISPATCH_UNSUPPORTED", "EXEC_BUSY", "EXEC_DETACHED_UNSUPPORTED", "EXEC_FAILED",
  "EXEC_NOT_SENT", "EXEC_OUTCOME_PATTERN", "EXEC_PENDING_TIMEOUT", "EXEC_STOPPED", "EXEC_STOP_UNCONFIRMED", "EXEC_TIMEOUT", "EXEC_UNCONFIRMED", "EXIT_NONZERO", "GRANT_LIMIT_REACHED", "GRANT_NO_LEASE", "GROUP_BUSY", "GROUP_WAIT_EXPIRED",
  "HOST_BUSY", "HOST_DISABLED", "HOST_DISPATCH_UNSUPPORTED", "HOST_EXEC_UNSUPPORTED", "HOST_NOT_FOUND", "HOST_OFFLINE",
  "HOST_OUT_OF_SCOPE", "HTTP_CONNECT_FAILED", "HTTP_FAILED", "HTTP_HOST_NOT_FOUND", "HTTP_METHOD_NOT_ALLOWED", "HTTP_ORIGIN_MISMATCH",
  "HTTP_PATH_INVALID", "HTTP_PRIVATE_ADDRESS", "HTTP_REDIRECT_NOT_FOLLOWED", "HTTP_STATUS", "HTTP_TIMEOUT", "HTTP_UNAVAILABLE",
  "HTTP_UNCONFIRMED", "INTERRUPT_NO_EFFECT", "INVALID_SESSION_ACTION", "ISSUE_ACCOUNT_UNKNOWN", "ISSUE_ASSIGNEE_INVALID", "ISSUE_ASSIGNEE_REFUSED",
  "ISSUE_KEY_INVALID", "ISSUE_LABEL_CONFLICT", "ISSUE_LABEL_INVALID", "ISSUE_NOT_FOUND", "ISSUE_PROJECT_INVALID", "ISSUE_PROJECT_REQUIRED", "ISSUE_PROJECT_NOT_LISTED", "ISSUE_PROJECT_OFF", "ISSUE_PROJECTS_FAILED",
  "ISSUE_QUERY_UNSUPPORTED", "ISSUE_READ_TIMEOUT", "ISSUE_RESULT_UNSTORABLE", "ISSUE_STATUS_INVALID", "ISSUE_STEP_TIME_UP",
  "ISSUE_TRACKER_ANSWER_INVALID", "ISSUE_TRACKER_ANSWER_TOO_LARGE", "ISSUE_TRACKER_DENIED", "ISSUE_TRACKER_FAILED",
  "ISSUE_TRACKER_RATE_LIMITED", "ISSUE_TRACKER_REFUSED", "ISSUE_TRACKER_UNAVAILABLE", "ISSUE_TRANSITION_NOT_FOUND", "ISSUE_UNCONFIRMED", "AGENT_RUN_CONVERSATION_BUSY",
  "AGENT_RUN_HOST_REMOVED", "AGENT_RUN_NO_CONVERSATION", "AGENT_RUN_NOT_STARTED", "AGENT_RUN_PROMPT_TOO_LONG", "AGENT_RUN_STOPPED", "AGENT_RUN_TIMEOUT", "JOBS_UNSUPPORTED", "JOB_LIMIT",
  "JUDGE_FAILED", "JUDGE_NO_ANSWER", "JUDGE_NO_HOSTS", "JUDGE_PROMPT_TOO_LONG", "KEYS_EMPTY", "KEYS_NO_EFFECT", "KEYS_TEXT_UNWRITTEN", "KEY_UNKNOWN",
  "LEASE_INTERVENED", "LEASE_NOT_FOUND", "LOOK_PICK_INVALID", "NODE_MISSING", "NOTIFIER_UNAVAILABLE", "NOTIFY_KEYS_FULL", "NOTIFY_KEY_EMPTY", "NOT_AI_CLI",
  "NOT_A_NUMBER", "NOT_JUDGED", "NOT_READY", "NOT_SHELL", "NOT_WAITING", "NO_SESSION", "OWNER_AUTHORITY_REDUCED", "OWNER_UNAUTHORIZED",
  "PASTE_UNCONFIRMED", "PATTERN_BUSY", "PATTERN_TIMEOUT", "PROGRAM_NOT_STARTABLE", "QUEUE_EXPIRED", "REPEAT_ENTRY", "REPEAT_MAX_INVALID",
  "RUN_ENDED", "SAVE_CONFLICT", "SAVE_FAILED", "SAVE_FOLDER_INVALID", "SAVE_LINK", "SAVE_TIMEOUT", "SAVE_UNAVAILABLE", "SEND_EMPTY",
  "SEND_FOREGROUND_CHANGED", "SEND_FOREGROUND_UNKNOWN", "SEND_INPUT_CHANGED", "SEND_INVALID", "SEND_INVALID_KEY", "SEND_INVALID_TEXT",
  "SEND_MULTILINE_UNMARKED", "SEND_OUTPUT_CHANGED", "SEND_PASTE_IN_PROGRESS", "SEND_TIMEOUT", "SEND_TOO_LONG", "SESSION_AUTOMATION_OFF",
  "SESSION_BUSY", "SESSION_ENGINE_UPDATE_REQUIRED", "SESSION_GONE", "SESSION_INPUT_BUSY", "SESSION_INPUT_LIMIT", "SESSION_LEASED",
  "SESSION_NOT_FOUND", "SESSION_NOT_PICKED", "SETTING_TOO_LONG", "SKIPPED_BY_PERSON", "START_APPROVAL_EXPIRED", "START_FAILED", "START_REJECTED",
  "STAGE_UNKNOWN", "START_TIMEOUT", "START_WAITING", "STEP_CONFLICT", "STEP_ERROR", "STEP_FAILED", "STOP_ASKED", "STOP_ASKING", "STOP_BUSY",
  "STOP_DRAFT", "STOP_NOT_AI", "STOP_NO_COMMAND", "STOP_PROMPT_RETURNED", "STOP_QUESTION_REFUSED", "STOP_UNCONFIRMED", "SUBMIT_UNCONFIRMED", "TAGS_NO_LEASE",
  "TASK_PATTERN_INVALID", "TASK_RESULT_UNSUPPORTED", "TEMPLATE_MISSING", "TEMPLATE_SYNTAX", "TEXT_TOO_LONG", "TIER_INSUFFICIENT",
  "SUBJECT_MISSING", "SUBJECT_STATE_BUSY", "SUBJECT_STATE_FULL", "SUBJECT_VALUE_TOO_LONG", "ISSUE_ELSEWHERE",
  "UNKNOWN_NODE_TYPE", "WAIT_TIMEOUT",
];

function stepSentences(language: string): Record<string, string> {
  const catalogue = JSON.parse(readFileSync(join(__dirname, `../../../web/src/lib/i18n/catalogs/app/${language}.json`), "utf8")) as {
    workflows: { runView: { codes: Record<string, string>; cleanup: { codes: Record<string, string> } } };
  };
  return { ...catalogue.workflows.runView.codes, ...catalogue.workflows.runView.cleanup.codes };
}

describe("[TC-PDWEB-381] the codes a step or a run ends with are said in words", () => {
  for (const language of ["en", "ko"]) {
    it(`each has a sentence in ${language}`, () => {
      const sentences = stepSentences(language);
      expect(STEP_CODES.filter((code) => typeof sentences[code] !== "string" || sentences[code]!.trim() === "")).toEqual([]);
    });
  }

  it("every code this folder fails a step with is listed", () => {
    const failed = new Set<string>();
    for (const name of readdirSync(__dirname)) {
      if (!name.endsWith(".ts") || name.includes(".spec.")) continue;
      for (const match of readFileSync(join(__dirname, name), "utf8").matchAll(/\bfail\(\s*"([A-Z][A-Z0-9_]+)"/g)) failed.add(match[1]!);
    }
    expect(failed.size).toBeGreaterThan(20);
    expect([...failed].filter((code) => !STEP_CODES.includes(code)).sort()).toEqual([]);
  });
});
