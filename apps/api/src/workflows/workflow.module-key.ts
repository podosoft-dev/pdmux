import type { ServiceKey } from "../core/services";
import type { WorkflowEngine } from "./workflow-engine";
import type { WorkflowsService } from "./workflows.service";

export interface WorkflowServices {
  engine: WorkflowEngine;
  service: WorkflowsService;
  /** The `workflowsEnabled` app flag, read fail-closed. */
  enabled: () => Promise<boolean>;
}

export const WORKFLOWS = Symbol("pdmux.workflows") as ServiceKey<WorkflowServices>;
