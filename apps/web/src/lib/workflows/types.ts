/**
 * What the workflow routes answer, as the screens read it. Mirrors the API's
 * `workflows.service.ts` views; the definition itself is `@pdmux/core`'s type, so the
 * editor and the server agree on it by construction.
 */
import type { WorkflowDefinition } from "@pdmux/core";

export type WorkflowRunStatus = "pending" | "queued" | "running" | "needs-attention" | "succeeded" | "failed" | "cancelled";

export interface WorkflowSummary {
  id: string;
  name: string;
  description: string | null;
  enabled: boolean;
  triggerType: string;
  currentVersion: number;
  ownerId: string;
  ownerName: string;
  lastRun: { id: string; status: WorkflowRunStatus; createdAt: string } | null;
  last24h: { succeeded: number; failed: number };
  updatedAt: string;
}

export interface WorkflowDetail extends WorkflowSummary {
  definition: WorkflowDefinition;
  webhook: { configured: boolean; signature: boolean } | null;
}

export interface WorkflowRunView {
  id: string;
  workflowId: string;
  workflowName: string | null;
  version: number;
  status: WorkflowRunStatus;
  trigger: string;
  code: string | null;
  message: string | null;
  ownerName: string;
  startedByName: string | null;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
}

export interface WebhookCredentials {
  url: string;
  token: string;
  secret: string | null;
}
