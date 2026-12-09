/**
 * Every workflow call the browser makes. Paths live here, not in components, for the
 * reason `dashboard/api.ts` gives: a route rename is one edit.
 */
import type { WorkflowDefinition } from "@pdmux/core";
import { api } from "#lib/api.js";
import type { WebhookCredentials, WorkflowDetail, WorkflowRunView, WorkflowSummary } from "./types";

export const workflowsApi = {
  list: async (): Promise<WorkflowSummary[]> => (await api.get<{ workflows: WorkflowSummary[] }>("/workflows")).workflows,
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
  run: async (id: string, inputs: Record<string, string | number | boolean>): Promise<WorkflowRunView> =>
    (await api.post<{ run: WorkflowRunView }>(`/workflows/${id}/runs`, { inputs })).run,
  runs: async (workflowId: string, limit = 50): Promise<WorkflowRunView[]> =>
    (await api.get<{ runs: WorkflowRunView[] }>(`/workflows/runs?workflowId=${encodeURIComponent(workflowId)}&limit=${limit}`)).runs,
};
