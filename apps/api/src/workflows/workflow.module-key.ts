import type { WorkflowAisService } from "../ais/workflow-ais.service";
import type { ServiceKey } from "../core/services";
import type { WorkflowEngine } from "./workflow-engine";
import type { WorkflowDrain } from "./workflow-drain";
import type { WorkflowsService } from "./workflows.service";

export interface WorkflowServices {
  engine: WorkflowEngine;
  service: WorkflowsService;
  /** The AIs a scope names, which its steps choose from (`docs/WORKFLOWS.md`). */
  ais: WorkflowAisService;
  /** Holding new runs back before an upgrade: a server administrator's (`workflow-drain.ts`). */
  drain: WorkflowDrain;
  /** The `workflowsEnabled` app flag, read fail-closed. */
  enabled: () => Promise<boolean>;
  /** Whether a user is a server administrator now, read on every call: a key's approval right lasts only while its giver is one (`approval-right.ts`). */
  isServerAdmin: (userId: string) => Promise<boolean>;
}

export const WORKFLOWS = Symbol("pdmux.workflows") as ServiceKey<WorkflowServices>;
