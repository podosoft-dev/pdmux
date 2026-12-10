import type { NotifySeverity } from "@pdmux/core";
import type { Repository } from "typeorm";
import type { McpTier } from "../mcp/mcp-tier";
import type { NotifyActionHandler, NotifyActionRequest } from "../notify/notify-service";
import type { WorkflowEvents, WorkflowNotice, WorkflowNotifier } from "../workflows/workflow-engine";
import type { Workflow, WorkflowRun, WorkflowRunStatus, WorkflowStep } from "../workflows/workflow.entity";
import type { PdmuxNotices } from "./pdmux-notices";

/** The notifier action an approval's buttons run. */
export const WORKFLOW_DECIDE_ACTION = "pdmux.workflow.decide";

/** PodoKit's notifier takes at most five actions; an approval with more is answered on its page. */
const MAX_ACTIONS = 5;
const MIN_ACTION_TTL_SECONDS = 60;
const MAX_ACTION_TTL_SECONDS = 7 * 24 * 60 * 60;

const LEVEL_SEVERITY: Record<WorkflowNotice["level"], NotifySeverity> = { info: "info", warning: "warning", error: "critical" };

interface ApprovalOption {
  id: string;
  label: string;
}

export interface WorkflowNoticeDependencies {
  workflows: Pick<Repository<Workflow>, "findOne">;
  steps: Pick<Repository<WorkflowStep>, "findOne">;
  authority: { ceilingFor(userId: string, scopeId: string): Promise<McpTier | null> };
  /** The engine's own decision path, so a button and the approvals page are one decision. */
  decide(step: WorkflowStep, option: string, by: { id: string; name: string }): Promise<void>;
  userName(userId: string): Promise<string | null>;
  now?: () => number;
}

function optionsOf(output: Record<string, unknown> | null | undefined): ApprovalOption[] {
  const options = Array.isArray(output?.options) ? output.options : [];
  return options.flatMap((option: unknown) => {
    if (typeof option !== "object" || option === null) return [];
    const { id, label } = option as { id?: unknown; label?: unknown };
    return typeof id === "string" && typeof label === "string" ? [{ id, label }] : [];
  });
}

function payloadOf(payload: unknown): { stepId: string; option: string } | null {
  if (typeof payload !== "object" || payload === null) return null;
  const { stepId, option } = payload as { stepId?: unknown; option?: unknown };
  return typeof stepId === "string" && typeof option === "string" ? { stepId, option } : null;
}

function styleOf(option: ApprovalOption): NotifyActionRequest["style"] {
  if (option.id === "approve") return "primary";
  if (option.id === "reject") return "danger";
  return undefined;
}

/**
 * Workflow transitions as notifier events, the notify node's delivery, and the approval
 * buttons. ⚠ A RUN'S CONTENTS STAY ON THE SERVER: events name the workflow, the status
 * and a code — never a step's output, which holds command output and screen text. Only
 * a notify node sends text, and that text is what its author wrote into the node.
 */
export class WorkflowNotices implements WorkflowNotifier, WorkflowEvents {
  private readonly now: () => number;

  constructor(private readonly notices: Pick<PdmuxNotices, "emit">, private readonly deps: WorkflowNoticeDependencies) {
    this.now = deps.now ?? Date.now;
  }

  async notify(notice: WorkflowNotice): Promise<void> {
    await this.notices.emit({
      event: "workflow.notify",
      severity: LEVEL_SEVERITY[notice.level],
      title: notice.title,
      message: notice.message || notice.title,
      path: `/workflows/runs/${notice.runId}`,
      linkTitle: "Open the run",
    });
  }

  run(run: WorkflowRun, status: WorkflowRunStatus, code: string | null): void {
    void this.sendRun(run, status, code);
  }

  stepFailed(run: WorkflowRun, step: WorkflowStep, code: string | null): void {
    void this.withName(run, (name) => this.notices.emit({
      event: "workflow.step.failed",
      title: `${name}: step ${step.nodeId} failed`,
      message: `The step ${step.nodeId} (${step.nodeType}) of ${name} failed${code ? ` with ${code}` : ""}.`,
      path: `/workflows/runs/${run.id}`,
      linkTitle: "Open the run",
      dedupeKey: `workflow.step.failed:${step.id}`,
    }));
  }

  approval(run: WorkflowRun, step: WorkflowStep, output: Record<string, unknown> | null): void {
    void this.withName(run, (name) => {
      const options = optionsOf(output);
      const title = typeof output?.title === "string" && output.title ? output.title : "Approval";
      const actions = options.length > 0 && options.length <= MAX_ACTIONS
        ? options.map((option): NotifyActionRequest => ({
          handler: WORKFLOW_DECIDE_ACTION,
          label: option.label,
          payload: { stepId: step.id, option: option.id },
          ...(styleOf(option) ? { style: styleOf(option) } : {}),
        }))
        : [];
      const left = step.deadlineAt ? Math.floor((step.deadlineAt.getTime() - this.now()) / 1000) : MAX_ACTION_TTL_SECONDS;
      return this.notices.emit({
        event: "workflow.approval.requested",
        title: `${name}: ${title}`.slice(0, 250),
        message: `${name} is waiting for a decision: ${options.map((option) => option.label).join(" / ") || "open the run"}.`,
        path: `/workflows/runs/${run.id}`,
        linkTitle: "Open the run",
        dedupeKey: `workflow.approval.requested:${step.id}`,
        actions,
        actionTtlSeconds: Math.max(MIN_ACTION_TTL_SECONDS, Math.min(MAX_ACTION_TTL_SECONDS, left)),
      });
    });
  }

  decided(run: WorkflowRun, step: WorkflowStep, option: string, by: { id: string; name: string }): void {
    void this.withName(run, (name) => {
      const label = optionsOf(step.output).find((candidate) => candidate.id === option)?.label ?? option;
      return this.notices.emit({
        event: "workflow.approval.decided",
        title: `${name}: ${by.name} chose ${label}`,
        message: `${by.name} chose ${label} for ${name}.`,
        path: `/workflows/runs/${run.id}`,
        linkTitle: "Open the run",
        dedupeKey: `workflow.approval.decided:${step.id}`,
      });
    });
  }

  /**
   * What an approval button does. Only a signed-in person who may decide this run's
   * approvals on its approvals page may decide it here: the run's owner while they are
   * still in the fleet, or that fleet's administrator.
   */
  actionHandler(): NotifyActionHandler {
    return {
      authorize: async ({ userId, payload }) => {
        const target = await this.approvalOf(payload);
        if (!target) return false;
        const ceiling = await this.deps.authority.ceilingFor(userId, target.run.organizationId);
        return ceiling !== null && (target.run.ownerId === userId || ceiling === "admin");
      },
      run: async ({ userId, payload }) => {
        const target = await this.approvalOf(payload);
        if (!target) return "This approval has already ended";
        const label = optionsOf(target.step.output).find((option) => option.id === target.option)?.label;
        if (!label) return "That is not one of this approval's options";
        const name = (await this.deps.userName(userId)) ?? userId;
        await this.deps.decide(target.step, target.option, { id: userId, name });
        return `Chose ${label}`;
      },
    };
  }

  private async approvalOf(payload: unknown): Promise<{ step: WorkflowStep; run: WorkflowRun; option: string } | null> {
    const parsed = payloadOf(payload);
    if (!parsed) return null;
    const step = await this.deps.steps.findOne({ where: { id: parsed.stepId }, relations: { run: true } });
    if (!step?.run || step.wakeKind !== "approval") return null;
    return { step, run: step.run, option: parsed.option };
  }

  private async sendRun(run: WorkflowRun, status: WorkflowRunStatus, code: string | null): Promise<void> {
    const event = runEventOf(status);
    if (!event) return;
    await this.withName(run, (name) => this.notices.emit({
      event,
      title: `${name}: ${status === "running" ? "started" : status}`,
      message: `The run of ${name} is ${status === "running" ? "running" : status}${code ? ` (${code})` : ""}.`,
      path: `/workflows/runs/${run.id}`,
      linkTitle: "Open the run",
      dedupeKey: `${event}:${run.id}`,
      subject: {
        organizationId: run.organizationId,
        workflow: { id: run.workflowId, name, runId: run.id, ...(code ? { code } : {}) },
        depth: eventDepthOf(run),
      },
    }));
  }

  private async withName(run: WorkflowRun, send: (name: string) => Promise<void>): Promise<void> {
    try {
      const workflow = await this.deps.workflows.findOne({ where: { id: run.workflowId }, select: { id: true, name: true } });
      await send(workflow?.name ?? "A workflow");
    } catch {
      // A notice never fails the transition that caused it; PdmuxNotices logs send failures.
    }
  }
}

/** How many event-started runs led to `run`: its own trigger's count, or none. */
function eventDepthOf(run: WorkflowRun): number {
  const event = run.triggerData?.event;
  if (typeof event !== "object" || event === null) return 0;
  const depth = (event as { depth?: unknown }).depth;
  return typeof depth === "number" && Number.isInteger(depth) && depth > 0 ? depth : 0;
}

function runEventOf(status: WorkflowRunStatus): "workflow.run.started" | "workflow.run.succeeded" | "workflow.run.failed" | "workflow.run.cancelled" | "workflow.run.needs-attention" | null {
  switch (status) {
    case "running": return "workflow.run.started";
    case "succeeded": return "workflow.run.succeeded";
    case "failed": return "workflow.run.failed";
    case "cancelled": return "workflow.run.cancelled";
    case "needs-attention": return "workflow.run.needs-attention";
    default: return null;
  }
}
