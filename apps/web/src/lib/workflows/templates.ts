/**
 * The template gallery: what "New workflow" starts from.
 *
 * Each template is a whole `pdmux.workflow/v1` definition that `parseWorkflow` accepts
 * as it is — a spec holds every one of them to that — so the first thing a person sees
 * after choosing one is a graph with no red on it. The words (name, prompt, approval
 * question) come from the catalogue, since they are what the person will read and edit.
 */
import { WORKFLOW_SCHEMA, type WorkflowDefinition, type WorkflowNode } from "@pdmux/core";
import type { Messages } from "#lib/i18n/messages.js";
import { autoLayout } from "./graph";
import { storedScheduleConfig } from "./time";

export const WORKFLOW_TEMPLATE_IDS = ["blank", "githubIssues", "jiraIssues", "issueToSession", "alertInvestigation", "scheduledCheck", "approveThenCommand"] as const;
export type WorkflowTemplateId = (typeof WORKFLOW_TEMPLATE_IDS)[number];

type Copy = Messages["workflows"]["templates"];

const origin = { x: 0, y: 0 };

function node(id: string, type: string, config: Record<string, unknown> = {}, extra: Partial<WorkflowNode> = {}): WorkflowNode {
  return { id, type, config, position: origin, ...extra };
}

function chain(ids: readonly string[]): WorkflowDefinition["edges"] {
  return ids.slice(1).map((to, index) => ({ id: `e${index + 1}`, from: ids[index] ?? "", to, when: "success" }));
}

function build(name: string, nodes: WorkflowNode[], edges: WorkflowDefinition["edges"], rest: Partial<WorkflowDefinition> = {}): WorkflowDefinition {
  return autoLayout({ schema: WORKFLOW_SCHEMA, name, inputs: [], nodes, edges, ...rest });
}

/** The labels an issue queue moves an issue through. The same for both trackers: Jira's may not hold a space. */
const QUEUE_LABELS = { queued: "pdmux-auto", working: "pdmux-working", done: "pdmux-done", blocked: "pdmux-blocked" } as const;

/**
 * A queue of issues worked one at a time: take the oldest labelled one, claim it, ask a
 * person, hand it to a coding CLI, ask again, and leave the outcome on the issue. The two
 * trackers differ only in the connection, how a project is named and what "done" is.
 */
function issueQueue(copy: Copy, tracker: { name: string; connection: string; project: string; doneStatus: string }): WorkflowDefinition {
  const key = "{{ nodes.find.output.key }}";
  const words = copy.issueQueue;
  const connection = tracker.connection;
  const nodes = [
    node("schedule", "trigger.schedule", storedScheduleConfig({ kind: "minutes", every: 30, start: 0 })),
    node("find", "issue.find", { connection, project: tracker.project, labels: [QUEUE_LABELS.queued], order: "oldest" }),
    node("claim", "issue.update", { connection, issue: key, addLabels: [QUEUE_LABELS.working], removeLabels: [QUEUE_LABELS.queued] }),
    node("gate", "approval", {
      title: `${key} {{ nodes.find.output.title }}`,
      message: "{{ nodes.find.output.url }}",
      options: [{ id: "start", label: words.start }, { id: "skip", label: words.skip }],
    }),
    node("unclaim", "issue.update", { connection, issue: key, addLabels: [QUEUE_LABELS.queued], removeLabels: [QUEUE_LABELS.working] }),
    node("pick", "session.pick", { want: "shell", program: "claude" }),
    node("launch", "agent.start", { program: "claude", permissionMode: "default" }),
    node("ask", "agent.prompt", { text: words.prompt }),
    node("wait", "agent.wait", {}, { timeoutMs: 3_600_000 }),
    node("review", "approval", { title: `${key} ${words.reviewTitle}`, options: [{ id: "done", label: words.done }, { id: "blocked", label: words.blocked }] }),
    node("finish", "issue.update", { connection, issue: key, addLabels: [QUEUE_LABELS.done], removeLabels: [QUEUE_LABELS.working], status: tracker.doneStatus, comment: words.doneComment }),
    node("hold", "issue.update", { connection, issue: key, addLabels: [QUEUE_LABELS.blocked], removeLabels: [QUEUE_LABELS.working], comment: words.blockedComment }),
    node("release", "lease.release"),
  ];
  const edge = (id: string, from: string, to: string, when: string): WorkflowDefinition["edges"][number] => ({ id, from, to, when });
  const edges = [
    edge("e1", "schedule", "find", "success"),
    edge("e2", "find", "claim", "found"),
    edge("e3", "claim", "gate", "success"),
    edge("e4", "gate", "pick", "start"),
    edge("e5", "gate", "unclaim", "skip"),
    edge("e6", "pick", "launch", "success"),
    edge("e7", "launch", "ask", "success"),
    edge("e8", "ask", "wait", "success"),
    edge("e9", "wait", "review", "idle"),
    edge("e10", "wait", "review", "waiting"),
    edge("e11", "review", "finish", "done"),
    edge("e12", "review", "hold", "blocked"),
    edge("e13", "finish", "release", "success"),
    edge("e14", "hold", "release", "success"),
  ];
  return build(tracker.name, nodes, edges, { concurrency: { maxRuns: 1 } });
}

/** The definition a template starts from, worded in the reader's language. */
export function workflowTemplate(id: WorkflowTemplateId, copy: Copy): WorkflowDefinition {
  switch (id) {
    case "blank":
      return build(copy.blank.name, [node("start", "trigger.manual")], []);
    case "githubIssues":
      return issueQueue(copy, { name: copy.githubIssues.name, connection: "github", project: "owner/repo", doneStatus: "closed" });
    case "jiraIssues":
      return issueQueue(copy, { name: copy.jiraIssues.name, connection: "jira", project: "PROJ", doneStatus: "Done" });
    case "issueToSession": {
      // A webhook's run waits for a person before it starts (WORKFLOWS.md §6): an issue
      // body is somebody else's text going into a coding CLI.
      const nodes = [
        node("issue", "trigger.webhook", { signature: true }),
        node("pick", "session.pick", { want: "shell", program: "claude" }),
        node("launch", "agent.start", { program: "claude", permissionMode: "default" }),
        node("ask", "agent.prompt", { text: copy.issueToSession.prompt }),
        node("wait", "agent.wait", {}, { timeoutMs: 3_600_000 }),
        node("review", "approval", { title: copy.issueToSession.reviewTitle, options: [{ id: "done", label: copy.issueToSession.done }] }),
        node("release", "lease.release"),
      ];
      const edges = [
        ...chain(["issue", "pick", "launch", "ask", "wait"]),
        { id: "e5", from: "wait", to: "review", when: "idle" },
        { id: "e6", from: "review", to: "release", when: "done" },
      ];
      return build(copy.issueToSession.name, nodes, edges);
    }
    case "alertInvestigation": {
      const nodes = [
        node("alert", "trigger.webhook", { signature: true }),
        node("pick", "session.pick", { want: "shell", program: "claude" }),
        node("launch", "agent.start", { program: "claude", permissionMode: "default" }),
        node("ask", "agent.prompt", { text: copy.alertInvestigation.prompt }),
        node("wait", "agent.wait", {}, { timeoutMs: 3_600_000 }),
        node("tell", "notify", { title: copy.alertInvestigation.notifyTitle, level: "warning" }),
        node("release", "lease.release"),
      ];
      const edges = [
        ...chain(["alert", "pick", "launch", "ask", "wait"]),
        { id: "e5", from: "wait", to: "tell", when: "idle" },
        { id: "e6", from: "tell", to: "release", when: "success" },
      ];
      return build(copy.alertInvestigation.name, nodes, edges);
    }
    case "scheduledCheck": {
      const nodes = [
        node("schedule", "trigger.schedule", storedScheduleConfig({ kind: "weekdays", hour: 9, minute: 0 })),
        node("pick", "session.pick", { want: "shell" }),
        node("check", "host.exec", { command: "df", args: ["-h"] }),
        node("release", "lease.release"),
        node("ok", "condition", { left: "{{ nodes.check.output.exitCode }}", op: "eq", right: "0" }),
        node("tell", "notify", { title: copy.scheduledCheck.notifyTitle, message: "{{ nodes.check.output.stderr }}", level: "error" }),
      ];
      const edges = [
        ...chain(["schedule", "pick", "check", "release", "ok"]),
        { id: "e5", from: "ok", to: "tell", when: "false" },
      ];
      return build(copy.scheduledCheck.name, nodes, edges);
    }
    case "approveThenCommand": {
      const nodes = [
        node("start", "trigger.manual"),
        node("ask", "approval", {
          title: copy.approveThenCommand.approvalTitle,
          message: "{{ inputs.reason }}",
          options: [{ id: "approve", label: copy.approveThenCommand.approve }, { id: "reject", label: copy.approveThenCommand.reject }],
        }),
        node("pick", "session.pick", { want: "shell" }),
        node("run", "host.exec", { command: "uptime" }),
        node("release", "lease.release"),
        node("tell", "notify", { title: copy.approveThenCommand.rejectedTitle, level: "info" }),
      ];
      const edges = [
        { id: "e1", from: "start", to: "ask", when: "success" },
        { id: "e2", from: "ask", to: "pick", when: "approve" },
        ...chain(["pick", "run", "release"]).map((edge, index) => ({ ...edge, id: `e${index + 3}` })),
        { id: "e5", from: "ask", to: "tell", when: "reject" },
      ];
      return build(copy.approveThenCommand.name, nodes, edges, {
        inputs: [{ key: "reason", label: copy.approveThenCommand.reasonLabel, type: "text", required: true }],
      });
    }
  }
}
