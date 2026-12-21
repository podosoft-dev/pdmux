/**
 * Every workflow call the browser makes. Paths live here, not in components, for the
 * reason `dashboard/api.ts` gives: a route rename is one edit.
 */
import type { TraceGiven, TraceResult, WorkflowDefinition } from "@pdmux/core";
import { api } from "#lib/api.js";
import type { WorkflowMember } from "./approval-facts";
import type { StepConversationView } from "./conversation";
import type { LiveStepView } from "./live-output";
import type { NodeRunRequest } from "./node-run-view";
import { ISSUE_PAGE, type IssueForgotten, type IssueMove, type IssueMoves, type IssuePage } from "./workflow-issues-contract";
import type { DrainView, LockGroupView, TraceView, WebhookCredentials, WorkflowApprovalView, WorkflowDetail, WorkflowRunDetail, WorkflowRunEdit, WorkflowRunStatus, WorkflowRunView, WorkflowSummary, WorkflowTypedSinceEnd } from "./types";

type RunPage = { runs: WorkflowRunView[]; quietHidden?: number };
const runPage = (page: RunPage): { runs: WorkflowRunView[]; quietHidden: number } => ({ runs: page.runs, quietHidden: page.quietHidden ?? 0 });
const runPath = (runId: string): string => `/workflows/runs/${encodeURIComponent(runId)}`;

/** The typing since a run ended, as the person who tries it again read it; nothing when there was none. */
const seenTyping = (typed: readonly WorkflowTypedSinceEnd[]): { typed?: Array<{ nodeId: string; seen: string }> } =>
  typed.length > 0 ? { typed: typed.map((one) => ({ nodeId: one.nodeId, seen: one.typedAt })) } : {};

export const workflowsApi = {
  /** Holding new runs back on the whole server: a server administrator's. */
  drain: async (): Promise<DrainView> => (await api.get<{ drain: DrainView }>("/workflows/drain")).drain,
  setDrain: async (draining: boolean): Promise<DrainView> => (await api.put<{ drain: DrainView }>("/workflows/drain", { draining })).drain,
  list: async (period?: number): Promise<WorkflowSummary[]> => (await api.get<{ workflows: WorkflowSummary[] }>(period ? `/workflows?period=${period}` : "/workflows")).workflows,
  get: async (id: string): Promise<WorkflowDetail> => (await api.get<{ workflow: WorkflowDetail }>(`/workflows/${id}`)).workflow,
  create: (definition: WorkflowDefinition): Promise<WorkflowDetail> => api.post<WorkflowDetail>("/workflows", { definition }),
  /** An exported document as it is; the server checks all of it. */
  importDocument: (document: unknown): Promise<WorkflowDetail> => api.post<WorkflowDetail>("/workflows/import", document),
  /** Saves the next version; an unchanged definition saves nothing. */
  save: (id: string, definition: WorkflowDefinition): Promise<WorkflowDetail> => api.put<WorkflowDetail>(`/workflows/${id}`, { definition }),
  setEnabled: (id: string, enabled: boolean): Promise<WorkflowDetail> => api.patch<WorkflowDetail>(`/workflows/${id}`, { enabled }),
  remove: (id: string): Promise<{ id: string; name: string }> => api.del<{ id: string; name: string }>(`/workflows/${id}`),
  exportDefinition: (id: string): Promise<WorkflowDefinition> => api.get<WorkflowDefinition>(`/workflows/${id}/export`),
  rotateWebhook: (id: string): Promise<WebhookCredentials> => api.post<WebhookCredentials>(`/workflows/${id}/webhook`, {}),
  /** `dryRun` starts a dry run: what writes to an outside service is recorded, not sent. `dryRunFiles` lets it save its issue files until it ends. */
  run: async (id: string, inputs: Record<string, string | number | boolean>, options: { dryRun?: boolean; dryRunFiles?: boolean } = {}): Promise<WorkflowRunView> =>
    (await api.post<{ run: WorkflowRunView }>(`/workflows/${id}/runs`, { inputs, ...(options.dryRun ? { dryRun: true } : {}), ...(options.dryRun && options.dryRunFiles ? { dryRunFiles: true } : {}) })).run,
  /**
   * A workflow's runs. Runs that only checked are left out unless `showQuiet`; `quietHidden` is how many were left out
   * under the same filters (an API from before it answers without, which reads as none).
   */
  runs: async (workflowId: string, limit = 50, subject = "", showQuiet = false): Promise<{ runs: WorkflowRunView[]; quietHidden: number }> =>
    runPage(await api.get<RunPage>(`/workflows/runs?workflowId=${encodeURIComponent(workflowId)}&limit=${limit}${subject ? `&subject=${encodeURIComponent(subject)}` : ""}${showQuiet ? "&checkOnly=show" : ""}`)),
  /** The latest runs of every workflow, newest first (the overview dashboard), without those that only checked unless `showQuiet`. */
  recent: async (limit = 50, showQuiet = false): Promise<{ runs: WorkflowRunView[]; quietHidden: number }> =>
    runPage(await api.get<RunPage>(`/workflows/runs?limit=${limit}${showQuiet ? "&checkOnly=show" : ""}`)),
  runsWith: async (status: WorkflowRunStatus, limit = 50): Promise<WorkflowRunView[]> =>
    (await api.get<{ runs: WorkflowRunView[] }>(`/workflows/runs?status=${status}&limit=${limit}`)).runs,
  /** What a step's command has printed so far; a text that is still the one `since` names is not sent again. */
  stepOutput: async (runId: string, stepId: string, since: string | null): Promise<LiveStepView> =>
    (await api.get<{ output: LiveStepView }>(`${runPath(runId)}/steps/${encodeURIComponent(stepId)}/output${since ? `?since=${encodeURIComponent(since)}` : ""}`)).output,
  /** The conversation a step's AI had, read from the host now: an earlier attempt's by its number. One that is still the one `since` names is not sent again. `before` asks for the part that ends at that byte, where one read before began. */
  stepConversation: async (runId: string, stepId: string, attempt: number | null, since: string | null, before?: number): Promise<StepConversationView> => {
    const asked = new URLSearchParams({ ...(attempt === null ? {} : { attempt: String(attempt) }), ...(since === null ? {} : { since }), ...(before === undefined ? {} : { before: String(before) }) }).toString();
    return (await api.get<{ conversation: StepConversationView }>(`${runPath(runId)}/steps/${encodeURIComponent(stepId)}/conversation${asked ? `?${asked}` : ""}`)).conversation;
  },
  getRun: async (runId: string): Promise<WorkflowRunDetail> => (await api.get<{ run: WorkflowRunDetail }>(`/workflows/runs/${encodeURIComponent(runId)}`)).run,
  /** Cancels the run at the revision the screen showed; one that moved on since is refused. */
  /** `interrupt` overrides the workflow's `onCancel` for this cancel; left out, the setting decides. */
  cancelRun: async (runId: string, revision?: number, interrupt?: boolean): Promise<WorkflowRunView> =>
    (await api.post<{ run: WorkflowRunView }>(`${runPath(runId)}/cancel`, {
      ...(revision === undefined ? {} : { revision }),
      ...(interrupt === undefined ? {} : { interrupt }),
    })).run,
  /**
   * A new run that continues an ended one from `nodeId`; the old run is not changed. `confirm`
   * says the person agreed to a step that types into a session; `typed` as for `retryStep`.
   */
  continueRun: async (runId: string, nodeId: string, confirm: boolean, typed: readonly WorkflowTypedSinceEnd[] = []): Promise<WorkflowRunView> =>
    (await api.post<{ run: WorkflowRunView }>(`${runPath(runId)}/continue`, { nodeId, ...(confirm ? { confirm } : {}), ...seenTyping(typed) })).run,
  /** Stops the clean-up running after the run ended; the run's own end stays as it was. */
  stopCleanup: async (runId: string): Promise<WorkflowRunDetail> => (await api.post<{ run: WorkflowRunDetail }>(`${runPath(runId)}/cleanup/stop`, {})).run,
  /** A change to a step still ahead; the answer is the run as it is after it. */
  editRun: async (runId: string, revision: number, edit: WorkflowRunEdit): Promise<{ run: WorkflowRunDetail; nodeId: string }> =>
    api.post<{ run: WorkflowRunDetail; nodeId: string }>(`${runPath(runId)}/edits`, { revision, ...edit }),
  pauseRun: async (runId: string, revision: number): Promise<WorkflowRunDetail> => (await api.post<{ run: WorkflowRunDetail }>(`${runPath(runId)}/pause`, { revision })).run,
  resumeRun: async (runId: string, revision: number): Promise<WorkflowRunDetail> => (await api.post<{ run: WorkflowRunDetail }>(`${runPath(runId)}/resume`, { revision })).run,
  /** Lets the run type again into a session a person typed into, up to the typing `seen` names. */
  letGoOn: async (runId: string, leaseId: string, seen: string): Promise<WorkflowRunDetail> => (await api.post<{ run: WorkflowRunDetail }>(`${runPath(runId)}/leases/${encodeURIComponent(leaseId)}/acknowledge`, { seen })).run,
  /** Starts a run that waits for its lock group now: only a signed-in person, at the revision they saw. */
  startNow: async (runId: string, revision: number): Promise<WorkflowRunDetail> => (await api.post<{ run: WorkflowRunDetail }>(`${runPath(runId)}/start-now`, { revision })).run,
  /** The lock groups of the organization: who holds each, who waits, and which workflows name it. */
  lockGroups: async (): Promise<LockGroupView[]> => (await api.get<{ groups: LockGroupView[] }>("/workflows/groups")).groups,
  /** `typed` is what the person read of the typing into the run's sessions; the API refuses when more came since. */
  retryStep: async (runId: string, stepId: string, revision: number, typed: readonly WorkflowTypedSinceEnd[] = []): Promise<{ run: WorkflowRunDetail; outcome: "retried" | "continued" }> =>
    api.post<{ run: WorkflowRunDetail; outcome: "retried" | "continued" }>(`${runPath(runId)}/steps/${encodeURIComponent(stepId)}/retry`, { revision, ...seenTyping(typed) }),
  /** `branch` is the way the run goes on; left out, it follows the step's line for success, and a step without one is refused. */
  skipStep: async (runId: string, stepId: string, revision: number, branch: string | null = null, typed: readonly WorkflowTypedSinceEnd[] = []): Promise<WorkflowRunDetail> =>
    (await api.post<{ run: WorkflowRunDetail }>(`${runPath(runId)}/steps/${encodeURIComponent(stepId)}/skip`, { revision, ...(branch === null ? {} : { branch }), ...seenTyping(typed) })).run,
  /**
   * Where a definition goes with the outputs it is given. Reads only: nothing is sent or stored on the server.
   * `definition` is the editor's draft, saved or not; `fromRunId` takes its outputs from a past run.
   */
  trace: async (id: string, request: { definition: WorkflowDefinition; fromRunId?: string; outputs?: TraceGiven[]; trigger?: Record<string, unknown>; inputs?: Record<string, unknown>; evaluatePatterns?: boolean; subject?: string; subjectUrl?: string }): Promise<TraceView> =>
    (await api.post<{ trace: TraceView }>(`/workflows/${encodeURIComponent(id)}/trace`, request)).trace,
  /** Runs one judge node by itself, with values put in for the steps before it. ⚠ It asks the AI for real. */
  runNode: async (id: string, request: NodeRunRequest): Promise<WorkflowRunView> => (await api.post<{ run: WorkflowRunView }>(`/workflows/${encodeURIComponent(id)}/node-runs`, request)).run,
  /** The definition a run was started from: a run keeps its version while the workflow moves on. */
  version: async (workflowId: string, version: number): Promise<WorkflowDefinition> =>
    (await api.get<{ definition: WorkflowDefinition }>(`/workflows/${encodeURIComponent(workflowId)}/versions/${version}`)).definition,
  /** What the workflow remembers of its issues, a page at a time, the issue that changed last first. `search` is part of a key. */
  issues: (id: string, asked: { search?: string; stage?: string; cursor?: string | null } = {}): Promise<IssuePage> => {
    const query = new URLSearchParams({ ...(asked.search ? { search: asked.search } : {}), ...(asked.stage ? { stage: asked.stage } : {}), ...(asked.cursor ? { cursor: asked.cursor } : {}), limit: String(ISSUE_PAGE) });
    return api.get<IssuePage>(`/workflows/${encodeURIComponent(id)}/issues?${query}`);
  },
  issueMoves: async (id: string, subject: string): Promise<IssueMove[]> =>
    (await api.get<IssueMoves>(`/workflows/${encodeURIComponent(id)}/issues/moves?${new URLSearchParams({ subject })}`)).moves,
  /** Forgets the named values of one issue; without names every value and how often it was tried. The tracker is not touched. */
  forgetIssue: (id: string, subject: string, names?: readonly string[]): Promise<IssueForgotten> =>
    api.post<IssueForgotten>(`/workflows/${encodeURIComponent(id)}/issues/forget`, { subject, ...(names ? { names } : {}) }),
  approvals: async (): Promise<WorkflowApprovalView[]> => (await api.get<{ approvals: WorkflowApprovalView[] }>("/workflows/approvals")).approvals,
  /**
   * The active organization's members, for choosing an approval's approvers: the auth server's own list, which
   * answers only a member of that organization. Without an active organization (a personal scope) nobody can be named.
   */
  members: async (): Promise<WorkflowMember[]> => {
    const { data, error } = await api.auth.organization.listMembers({ query: { limit: 500 } });
    if (error) {
      if (error.status === 400) return [];
      throw new Error(error.message ?? "The members could not be read");
    }
    const rows = (data as { members?: Array<{ userId: string; user?: { name?: string | null; email?: string | null } }> } | null)?.members ?? [];
    return rows.map((row) => ({ id: row.userId, name: row.user?.name || row.user?.email || row.userId }));
  },
  decide: (stepId: string, option: string): Promise<{ stepId: string; option: string; runId: string }> =>
    api.post<{ stepId: string; option: string; runId: string }>(`/workflows/approvals/${encodeURIComponent(stepId)}`, { option }),
};
