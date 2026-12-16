import type { Page, Route } from "@playwright/test";

type Json = Record<string, unknown>;
export const TYPED_AT = "2026-12-16T00:04:05.000Z";
export const TYPED_AGAIN_AT = "2026-12-16T00:06:07.000Z";
export const SESSION = "fix-the-sign-in-page-after-a-password-reset";
export const HOST = "build-seoul-02.internal.example.test";
const START = "2026-12-16T00:00:00.000Z";

const step = (nodeId: string, nodeType: string, status: string, extra: Json = {}): Json => ({
  id: `step-${nodeId}`, nodeId, nodeType, status, attempt: 1, branch: null, code: null, message: null, output: null, hostId: null, waitingFor: null, deadlineAt: null,
  decision: null, started: true, carriedFromRunId: null, cleanup: false, pass: 0, createdAt: START, startedAt: START, finishedAt: status === "succeeded" ? START : null, ...extra,
});

/** A run as `GET /workflows/runs/:runId` answers one whose first turn is under way; `extra` on top. */
export function runOf(extra: Json = {}): Json {
  return {
    id: "run-1", workflowId: "wf-1", workflowName: "Fix an issue", version: 3, status: "running", revision: 4, trigger: "manual", code: null, message: null,
    ownerId: "owner", ownerName: "Kim Minji", startedByName: "Kim Minji", continuedFrom: null, subject: null, cleanup: { status: "none", deadlineAt: null }, group: null,
    createdAt: START, startedAt: START, finishedAt: null, inputs: {}, definition: null, changes: [], judgeCostUsd: null, continuedBy: [], stopped: [],
    steps: [
      step("start", "trigger.manual", "succeeded"),
      step("pick", "session.pick", "succeeded", { output: { hostId: "h1", hostLabel: HOST, backend: "tmux", sessionKey: "$1", sessionName: SESSION, leaseId: "lease-1" } }),
      step("first", "agent.prompt", "succeeded"),
      step("turn", "agent.wait", "waiting", { waitingFor: "session" }),
    ],
    ...extra,
  };
}

export const stoppedBy = (intervenedBy: Json | null, intervenedAt = TYPED_AT): Json => ({
  leaseId: "lease-1", nodeId: "pick", hostId: "h1", hostLabel: HOST, backend: "tmux", sessionKey: "$1", sessionName: SESSION, intervenedAt, intervenedBy,
});

/** A run that failed at its second prompt: no clean-up, so the step can be tried again. */
export function failedRun(extra: Json = {}): Json {
  const run = runOf({ status: "failed", finishedAt: "2026-12-16T00:03:00.000Z", typedSinceEnd: [], ...extra });
  const steps = (run.steps as Json[]).map((one) => (one.nodeId === "turn" ? { ...one, status: "succeeded", waitingFor: null, finishedAt: START } : one));
  return { ...run, steps: [...steps, step("second", "agent.prompt", "failed", { code: "SUBMIT_UNCONFIRMED", message: "The prompt was not submitted", finishedAt: "2026-12-16T00:03:00.000Z" })] };
}

export const typedSince = (typedBy: Json | null, typedAt = TYPED_AT): Json => ({ nodeId: "pick", hostId: "h1", hostLabel: HOST, backend: "tmux", sessionKey: "$1", sessionName: SESSION, typedAt, typedBy });

/** The API behind the page: the run as `state.run` has it now, and what a POST to it answers. Returns what was posted. */
export async function serve(page: Page, state: { run: Json }, answer: (path: string, body: Json) => { status: number; json: Json }): Promise<Array<{ path: string; body: Json }>> {
  const posted: Array<{ path: string; body: Json }> = [];
  await page.route("**/api/**", async (route: Route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (request.method() === "POST") {
      const body = request.postDataJSON() as Json;
      posted.push({ path, body });
      return route.fulfill(answer(path, body));
    }
    if (path.endsWith("/workflows/runs/run-1")) return route.fulfill({ json: { run: state.run } });
    return route.fulfill({ json: { workflows: [], runs: [], items: [], groups: [] } });
  });
  return posted;
}

/** A refusal as the API's error envelope carries one. */
export const refused = (code: string, details: Json = {}): { status: number; json: Json } => ({ status: 409, json: { error: { code, message: "English from the server", details } } });

export async function open(page: Page, query: string): Promise<void> {
  await page.goto(`/?${query}`);
  await page.getByTestId("part").waitFor();
}
