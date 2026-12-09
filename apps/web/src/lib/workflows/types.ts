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
  ownerId: string;
  ownerName: string;
  startedByName: string | null;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
}

/** One node's execution in a run, as `GET /workflows/runs/:runId` lists it. */
export interface WorkflowStepView {
  id: string;
  nodeId: string;
  nodeType: string;
  status: WorkflowStepStatus;
  attempt: number;
  branch: string | null;
  code: string | null;
  message: string | null;
  output: Record<string, unknown> | null;
  hostId: string | null;
  waitingFor: string | null;
  deadlineAt: string | null;
  decision: { option: string; byName: string; at: string } | null;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
}

export type WorkflowStepStatus = "queued" | "running" | "waiting" | "succeeded" | "failed" | "skipped" | "cancelled" | "needs-attention";

export interface WorkflowRunDetail extends WorkflowRunView {
  inputs: Record<string, string | number | boolean>;
  steps: WorkflowStepView[];
}

/** A question a run is waiting on: `start` asks whether it may begin, `step` is an approval node. */
export interface WorkflowApprovalView {
  stepId: string;
  runId: string;
  workflowId: string;
  workflowName: string | null;
  nodeId: string;
  kind: "start" | "step";
  title: string;
  message: string;
  options: Array<{ id: string; label: string }>;
  ownerName: string;
  createdAt: string;
  deadlineAt: string | null;
}

export interface WebhookCredentials {
  url: string;
  token: string;
  secret: string | null;
}
