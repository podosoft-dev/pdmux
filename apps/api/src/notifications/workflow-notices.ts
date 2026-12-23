import { approvalOptionGrants as optionGrants, approvalOptionLabel, approvalWords, workflowBlockStepId, type NotifySeverity, type WorkflowDefinition } from "@pdmux/core";
import type { Repository } from "typeorm";
import type { McpTier } from "../mcp/mcp-tier";
import { refuseAction, type NotifyActionHandler } from "../notify/notify-service";
import { AppException } from "../common/app-exception";
import { startedThroughShare } from "../workflows/approval-access";
import type { ApprovalReminder, WorkflowEvents, WorkflowNotice, WorkflowNotifier } from "../workflows/workflow-engine";
import type { Workflow, WorkflowDecisionVia, WorkflowRun, WorkflowRunStatus, WorkflowStep, WorkflowVersion } from "../workflows/workflow.entity";
import { durationText, fill, NOTICE_COPY, noticeLabels, noticeLocale, noticeText, type NoticeCopy, type NoticeLocale } from "./notice-copy";
import type { NoticeAction, PdmuxNotices } from "./pdmux-notices";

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
  labels?: Record<string, unknown>;
  /** Permissions choosing it grants: such an answer is chosen on the run's page, never with a button. */
  grants?: string[];
}

export interface WorkflowNoticeDependencies {
  workflows: Pick<Repository<Workflow>, "findOne">;
  versions?: Pick<Repository<WorkflowVersion>, "findOne">;
  steps: Pick<Repository<WorkflowStep>, "findOne">;
  authority: { ceilingFor(userId: string, scopeId: string): Promise<McpTier | null> };
  /** The engine's own decision path, so a button and the approvals page are one decision. */
  decide(step: WorkflowStep, option: string, by: { id: string; name: string; via?: WorkflowDecisionVia }): Promise<void>;
  userName(userId: string): Promise<string | null>;
  /**
   * The language a person reads a button's answer in: their account's, else the site's.
   * Null (or no lookup) is English.
   */
  userLocale?(userId: string): Promise<string | null>;
  now?: () => number;
}

/**
 * An approval's answer in `copy`'s language. The engine's own start approval (a webhook
 * run waiting to begin) has pdmux's words; any other approval's answers are what its
 * author typed, in this language when the author wrote it (`labels`), else as typed.
 */
function optionLabel(output: Record<string, unknown> | null | undefined, option: ApprovalOption, copy: NoticeCopy, locale: NoticeLocale): string {
  if (output?.start !== true) return approvalOptionLabel(option, locale);
  if (option.id === "approve") return copy.workflow.approval.start.approve;
  if (option.id === "reject") return copy.workflow.approval.start.reject;
  return option.label;
}

/** The first answer an `APPROVAL_DECIDED` refusal carries, when `error` is one. */
function decisionOf(error: unknown): { option: string; byName: string } | null {
  if (!(error instanceof AppException) || error.code !== "APPROVAL_DECIDED") return null;
  const details: unknown = error.details;
  if (typeof details !== "object" || details === null || !("decision" in details)) return null;
  const decision: unknown = details.decision;
  if (typeof decision !== "object" || decision === null || !("option" in decision) || !("byName" in decision)) return null;
  const { option, byName } = decision;
  return typeof option === "string" && typeof byName === "string" ? { option, byName } : null;
}

function optionsOf(output: Record<string, unknown> | null | undefined): ApprovalOption[] {
  const options = Array.isArray(output?.options) ? output.options : [];
  return options.flatMap((option: unknown) => {
    if (typeof option !== "object" || option === null) return [];
    const { id, label, labels } = option as { id?: unknown; label?: unknown; labels?: unknown };
    if (typeof id !== "string" || typeof label !== "string") return [];
    const grants = optionGrants(option);
    return [{
      id,
      label,
      ...(typeof labels === "object" && labels !== null && !Array.isArray(labels) ? { labels: labels as Record<string, unknown> } : {}),
      ...(grants.length > 0 ? { grants } : {}),
    }];
  });
}

function payloadOf(payload: unknown): { stepId: string; option: string } | null {
  if (typeof payload !== "object" || payload === null) return null;
  const { stepId, option } = payload as { stepId?: unknown; option?: unknown };
  return typeof stepId === "string" && typeof option === "string" ? { stepId, option } : null;
}

function styleOf(option: ApprovalOption): NoticeAction["style"] {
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
    // The node's text is its author's, the same in every language; only the link is pdmux's.
    const text = { title: notice.title, message: notice.message || notice.title };
    await this.notices.emit({
      event: "workflow.notify",
      severity: LEVEL_SEVERITY[notice.level],
      ...noticeText(() => text),
      path: `/workflows/runs/${notice.runId}`,
      link: "run",
    });
  }

  /** ⚠ `paused` SAYS THAT THE WORKFLOW WAS PAUSED, NEVER WHY: the reason can quote a host, and stays on the page. */
  run(run: WorkflowRun, status: WorkflowRunStatus, code: string | null, paused = false): Promise<void> {
    return this.sendRun(run, status, code, paused);
  }

  issueNotGivenBack(run: WorkflowRun, code: string, moveId: string): Promise<void> {
    return this.withName(run, (name) => this.notices.emit({
      event: "workflow.issue.not-given-back",
      ...noticeText(({ workflow }, locale) => {
        const words = workflow.run.notGivenBack;
        const values = { workflow: name[locale] };
        return {
          title: fill(words.title, values),
          message: withCode(fill(words.message, values), code, workflow.run.code),
        };
      }),
      path: `/workflows/runs/${run.id}`,
      link: "run",
      dedupeKey: `workflow.issue.not-given-back:${moveId}`,
    }));
  }

  /** Only the ids leave in a failure notice. A double underscore alone may belong to an ordinary step. */
  private async failedStep(run: WorkflowRun, id: string): Promise<string> {
    if (!run.definition || !id.includes("__") || !this.deps.versions) return id;
    const version = await this.deps.versions.findOne({ where: { id: run.versionId }, select: { definition: true } });
    if (!version) return id;
    const source = JSON.parse(version.definition) as WorkflowDefinition;
    for (const call of source.nodes) {
      if (call.type !== "block.call") continue;
      const block = source.blocks?.find((item) => item.id === call.config.block);
      const step = block?.nodes.find((item) => workflowBlockStepId(call.id, item.id) === id);
      if (step) return `${call.id} › ${step.id}`;
    }
    return id;
  }

  async stepFailed(run: WorkflowRun, step: WorkflowStep, code: string | null): Promise<void> {
    const label = await this.failedStep(run, step.nodeId).catch(() => step.nodeId);
    return this.withName(run, (name) => this.notices.emit({
      event: "workflow.step.failed",
      ...noticeText(({ workflow }, locale) => {
        const values = { workflow: name[locale], step: label, type: step.nodeType, ...(code ? { code } : {}) };
        return {
          title: fill(workflow.step.failed.title, values),
          message: withCode(fill(workflow.step.failed.message, values), code, workflow.run.code),
        };
      }),
      path: `/workflows/runs/${run.id}`,
      link: "run",
      dedupeKey: `workflow.step.failed:${step.id}`,
    }));
  }

  approval(run: WorkflowRun, step: WorkflowStep, output: Record<string, unknown> | null): void {
    this.sendApproval(run, step, output, null);
  }

  /**
   * A reminder is the approval's notice again: the same event, so the same rules and targets hear
   * it, the same buttons (so an answer that grants still has none), and words saying which reminder
   * it is and how long the approval has waited. Its own dedupe key, so a throttle on the first
   * notice does not swallow it. ⚠ NOTHING NEW LEAVES THE SERVER: the same names and answers as the
   * first notice, and a duration.
   */
  reminded(run: WorkflowRun, step: WorkflowStep, output: Record<string, unknown> | null, reminder: ApprovalReminder): void {
    this.sendApproval(run, step, output, reminder);
  }

  private sendApproval(run: WorkflowRun, step: WorkflowStep, output: Record<string, unknown> | null, reminder: ApprovalReminder | null): void {
    void this.withName(run, (name) => {
      const options = optionsOf(output);
      // ⚠ AN ANSWER THAT GRANTS A PERMISSION HAS NO BUTTON. Only a person signed in to the web
      // app chooses it; the notice's link to the run's page is where. The engine refuses it from
      // a button anyway (`APPROVAL_GRANT_NEEDS_PERSON`), so a button would only fail.
      const pressable = options.filter((option) => !option.grants);
      const onPage = options.filter((option) => option.grants);
      const actions = pressable.length > 0 && options.length <= MAX_ACTIONS
        ? pressable.map((option): NoticeAction => ({
          handler: WORKFLOW_DECIDE_ACTION,
          label: optionLabel(output, option, NOTICE_COPY.en, "en"),
          labels: noticeLabels((copy, locale) => optionLabel(output, option, copy, locale)),
          payload: { stepId: step.id, option: option.id },
          ...(styleOf(option) ? { style: styleOf(option) } : {}),
        }))
        : [];
      const left = step.deadlineAt ? Math.floor((step.deadlineAt.getTime() - this.now()) / 1000) : MAX_ACTION_TTL_SECONDS;
      return this.notices.emit({
        event: "workflow.approval.requested",
        ...noticeText((copy, locale) => {
          const { approval } = copy.workflow;
          // The engine's start approval stores English words of its own; say them in this language.
          const title = output?.start === true ? approval.start.title : (approvalWords(output, locale).title ?? approval.defaultTitle);
          const answers = options.map((option) => optionLabel(output, option, copy, locale)).join(" / ");
          const values = { workflow: name[locale], title, options: answers, ...(reminder ? { n: reminder.n, of: reminder.of, waited: durationText(reminder.waitedMs, copy) } : {}) };
          const words = reminder ? approval.reminder : approval.requested;
          const message = fill(answers ? words.message : words.messageOpen, values);
          const pageOnly = onPage.map((option) => optionLabel(output, option, copy, locale)).join(" / ");
          return {
            title: fill(words.title, values),
            message: pageOnly ? `${message} ${fill(approval.onPage, { options: pageOnly })}` : message,
          };
        }),
        path: `/workflows/runs/${run.id}`,
        link: "run",
        dedupeKey: reminder ? `workflow.approval.requested:${step.id}:reminder:${reminder.n}` : `workflow.approval.requested:${step.id}`,
        // In the personal feed only for the people who may answer it, as `GET /workflows/approvals` decides.
        personal: { organizationId: run.organizationId, hostId: null, hostName: null, session: null, audience: { approvalOwnerId: run.ownerId } },
        actions,
        actionTtlSeconds: Math.max(MIN_ACTION_TTL_SECONDS, Math.min(MAX_ACTION_TTL_SECONDS, left)),
      });
    });
  }

  /**
   * A question of the coding CLI the AI handed to a person while the run waits for the session. Told
   * as an approval is (the same event, so the same rules and targets hear it, and the owner's personal
   * feed), with no buttons: it is answered in the session. Once per question (`held.id`).
   * ⚠ NOTHING FROM THE SCREEN: the question's words can hold a secret; only the workflow's name leaves.
   */
  question(run: WorkflowRun, step: WorkflowStep, held: { id: string; kind: string }): void {
    void this.withName(run, (name) => this.notices.emit({
      event: "workflow.approval.requested",
      ...noticeText((copy, locale) => {
        const words = copy.workflow.approval.question;
        return { title: fill(words.title, { workflow: name[locale] }), message: fill(words.message, { workflow: name[locale] }) };
      }),
      path: `/workflows/runs/${run.id}`,
      link: "run",
      dedupeKey: `workflow.approval.requested:${step.id}:question:${held.id}`,
      personal: { organizationId: run.organizationId, hostId: null, hostName: null, session: null, audience: { approvalOwnerId: run.ownerId } },
    }));
  }

  /**
   * A run that has waited long for its lock group. The event is the one for a run that needs a person, so the rules and
   * targets that hear of those hear of this; the words are its own. ⚠ NO SUBJECT: the run's status has not changed, so a
   * workflow that starts when a run needs attention does not start on this.
   */
  groupWaiting(run: WorkflowRun, group: string, waitedMs: number): void {
    void this.withName(run, (name) => this.notices.emit({
      event: "workflow.run.needs-attention",
      ...noticeText((copy, locale) => {
        const words = copy.workflow.run.groupWaiting;
        const values = { workflow: name[locale], group, waited: durationText(waitedMs, copy) };
        return { title: fill(words.title, values), message: fill(words.message, values) };
      }),
      path: `/workflows/runs/${run.id}`,
      link: "run",
      dedupeKey: `group-wait:${run.id}`,
    }));
  }

  decided(run: WorkflowRun, step: WorkflowStep, option: string, by: { id: string; name: string }): void {
    void this.withName(run, (name) => {
      const chosen = optionsOf(step.output).find((candidate) => candidate.id === option);
      return this.notices.emit({
        event: "workflow.approval.decided",
        ...noticeText((copy, locale) => {
          const values = { workflow: name[locale], person: by.name, option: chosen ? optionLabel(step.output, chosen, copy, locale) : option };
          return { title: fill(copy.workflow.approval.decided.title, values), message: fill(copy.workflow.approval.decided.message, values) };
        }),
        path: `/workflows/runs/${run.id}`,
        link: "run",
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
        // ⚠ As on the page: the member who started a shared run never answers its approvals (`WorkflowsService.answerRight`).
        if (startedThroughShare(target.run) && target.run.startedById === userId) return false;
        const ceiling = await this.deps.authority.ceilingFor(userId, target.run.organizationId);
        return ceiling !== null && (target.run.ownerId === userId || ceiling === "admin");
      },
      // The answer goes back to the person who pressed, in their language.
      run: async ({ userId, payload, via }) => {
        const locale = noticeLocale(await this.localeOf(userId));
        const copy = NOTICE_COPY[locale];
        const { approval } = copy.workflow;
        const target = await this.approvalOf(payload);
        if (!target) return approval.ended;
        const chosen = optionsOf(target.step.output).find((option) => option.id === target.option);
        if (!chosen) return approval.notAnOption;
        // A button left from before, or one made by hand: the page is where this answer is chosen.
        if (chosen.grants) throw refuseAction(approval.onPageOnly, "APPROVAL_GRANT_NEEDS_PERSON");
        const name = (await this.deps.userName(userId)) ?? userId;
        try {
          // Where the button was pressed goes with the answer, so the run says so as the audit entry does.
          await this.deps.decide(target.step, target.option, { id: userId, name, via: { kind: via } });
        } catch (error) {
          // Answered on the run's page, through a key or with another notification's button: say who
          // and what, and leave this notification's buttons unanswered rather than claim a choice.
          const first = decisionOf(error);
          if (first) throw this.answered(target.step, first, copy, locale);
          if (error instanceof AppException && error.code === "APPROVAL_TIMED_OUT") throw refuseAction(approval.timedOut, "APPROVAL_TIMED_OUT");
          throw error;
        }
        return fill(approval.chose, { option: optionLabel(target.step.output, chosen, copy, locale) });
      },
    };
  }

  private answered(step: WorkflowStep, decision: { option: string; byName: string }, copy: NoticeCopy, locale: NoticeLocale): AppException {
    const option = optionsOf(step.output).find((candidate) => candidate.id === decision.option);
    const label = option ? optionLabel(step.output, option, copy, locale) : decision.option;
    return refuseAction(fill(copy.workflow.approval.answered, { person: decision.byName, option: label }), "APPROVAL_DECIDED");
  }

  private async localeOf(userId: string): Promise<string | null> {
    try {
      return (await this.deps.userLocale?.(userId)) ?? null;
    } catch {
      return null;
    }
  }

  private async approvalOf(payload: unknown): Promise<{ step: WorkflowStep; run: WorkflowRun; option: string } | null> {
    const parsed = payloadOf(payload);
    if (!parsed) return null;
    const step = await this.deps.steps.findOne({ where: { id: parsed.stepId }, relations: { run: true } });
    // A decided approval stays one, so a late press can hear who answered it; one that ran out of time says so.
    if (!step?.run || (step.wakeKind !== "approval" && !step.decision && step.output?.timedOut !== true)) return null;
    return { step, run: step.run, option: parsed.option };
  }

  private async sendRun(run: WorkflowRun, status: WorkflowRunStatus, code: string | null, paused: boolean): Promise<void> {
    const event = runEventOf(status);
    if (!event) return;
    await this.withName(run, (name) => this.notices.emit({
      event,
      ...noticeText(({ workflow }, locale) => {
        const words = workflow.run[RUN_COPY[event]];
        const message = withCode(fill(words.message, { workflow: name[locale] }), code, workflow.run.code);
        return { title: fill(words.title, { workflow: name[locale] }), message: paused ? `${message} ${workflow.run.paused}` : message };
      }),
      path: `/workflows/runs/${run.id}`,
      link: "run",
      dedupeKey: `${event}:${run.id}`,
      subject: {
        organizationId: run.organizationId,
        workflow: { id: run.workflowId, name: name.en, runId: run.id, ...(code ? { code } : {}) },
        depth: eventDepthOf(run),
      },
    }));
  }

  private async withName(run: WorkflowRun, send: (name: Record<NoticeLocale, string>) => Promise<void>): Promise<void> {
    try {
      const workflow = await this.deps.workflows.findOne({ where: { id: run.workflowId }, select: { id: true, name: true } });
      await send(noticeLabels((copy) => workflow?.name ?? copy.workflow.defaultName));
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

/** The words of each run event in the notice copy. */
const RUN_COPY = {
  "workflow.run.started": "started",
  "workflow.run.succeeded": "succeeded",
  "workflow.run.failed": "failed",
  "workflow.run.cancelled": "cancelled",
  "workflow.run.needs-attention": "needsAttention",
  "workflow.run.handed-over": "handedOver",
} as const satisfies Record<NonNullable<ReturnType<typeof runEventOf>>, keyof NoticeCopy["workflow"]["run"]>;

/** A sentence, then the error code that ended it when there is one. */
function withCode(sentence: string, code: string | null, template: string): string {
  return code ? `${sentence} ${fill(template, { code })}` : sentence;
}

function runEventOf(
  status: WorkflowRunStatus,
): "workflow.run.started" | "workflow.run.succeeded" | "workflow.run.failed" | "workflow.run.cancelled" | "workflow.run.needs-attention" | "workflow.run.handed-over" | null {
  switch (status) {
    case "running": return "workflow.run.started";
    case "succeeded": return "workflow.run.succeeded";
    case "failed": return "workflow.run.failed";
    case "cancelled": return "workflow.run.cancelled";
    case "needs-attention": return "workflow.run.needs-attention";
    // The run's own words stay on its page: the notice names the workflow, as a failure's does.
    case "handed-over": return "workflow.run.handed-over";
    default: return null;
  }
}
