/**
 * The template gallery: what "New workflow" starts from.
 *
 * Each template is a whole `pdmux.workflow/v1` definition that `parseWorkflow` accepts
 * as it is — a spec holds every one of them to that — so the first thing a person sees
 * after choosing one is a graph with no red on it. The words (name, prompt, approval
 * question) come from the catalogue, since they are what the person will read and edit.
 */
import { CLEANUP_ENTRY_TYPE, ISSUE_SKIP_DEFAULT, REPEAT_TYPE, TASK_TYPE, WORKFLOW_SCHEMA, workflowLanguage, type WorkflowDefinition, type WorkflowNode } from "@pdmux/core";
import type { Messages } from "#lib/i18n/messages.js";
import { autoLayout } from "./graph";
import { storedScheduleConfig } from "./time";

export const WORKFLOW_TEMPLATE_IDS = ["blank", "issueEndToEnd", "githubIssues", "jiraIssues", "issueToSession", "alertInvestigation", "scheduledCheck", "approveThenCommand"] as const;
export type WorkflowTemplateId = (typeof WORKFLOW_TEMPLATE_IDS)[number];

type Copy = Messages["workflows"]["templates"];

const origin = { x: 0, y: 0 };

/** An outcome's name in the language a template is made in: its `labels`, left out for English, where the name already reads as itself. */
function labelsIn(locale: string, word: string): { labels?: Record<string, string> } {
  const language = workflowLanguage(locale);
  return language === "" || language === "en" ? {} : { labels: { [language]: word } };
}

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
    // The session's head already shows the issue key (the run's chip); the title says what it is.
    node("tag", "session.tag", { tags: ["{{ nodes.find.output.title }}"] }, { onError: "continue" }),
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
    edge("e6", "pick", "tag", "success"),
    edge("e6b", "tag", "launch", "success"),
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

/**
 * One GitHub issue from finding it to a pull request, with no labels: the queue's own skip
 * holds the issue while the run is open and passes over the ones this workflow tried.
 *
 * - The CLI starts with no mode flag, so the host account's own default mode applies: a gallery
 *   template is saved by whoever picks it, and only a fleet administrator may save `allowBypass`
 *   (WORKFLOWS.md §3.8, §6).
 * - A person who types in the session during a pass stops the run's hold (§4): the task takes
 *   `intervened`, which acknowledges that typing, to a hand-over that says so. Without it the next
 *   prompt, of the next pass or of the push, is refused and the run fails.
 * - A pass ends in the `repeat` node, so both hand-overs hang off it, and each says why: a
 *   blocked task what the CLI wrote, spent passes how many were used (§5.5).
 * - The clean-up only comments: the lease, the claim and the grant end with the run.
 * - In a dry run the save answers with the folder it would have used, so the task's prompt
 *   reads the same as in a real run (§5.6).
 */
function issueEndToEnd(copy: Copy, locale: string): WorkflowDefinition {
  const words = copy.issueEndToEnd;
  const connection = "github";
  const nodes = [
    node("start", "trigger.manual"),
    node("find", "issue.find", { connection, project: "owner/repo", order: "oldest", skip: { ...ISSUE_SKIP_DEFAULT } }),
    node("pick", "session.pick", { want: "shell", program: "claude" }),
    node("read", "issue.get", { connection, issue: "{{ subject.key }}", attachments: true, session: "pick", save: { attachments: true } }),
    node("claim", "claim.set", { session: "pick", repo: "github.com/owner/repo", issue: "{{ subject.key }}", branch: "pdmux/{{ nodes.find.output.number }}", stage: "implement" }),
    node("launch", "agent.start", { session: "pick", program: "claude", permissionMode: "default" }),
    node("tries", REPEAT_TYPE, { max: 3 }),
    // A `session.tag` that shows the pass goes first in the pass, before the task, once that
    // node exists; the issue's key shows by itself.
    node("work", TASK_TYPE, {
      session: "pick",
      text: words.task,
      result: "line",
      outcomes: [{ name: "done", pattern: "^DONE\\b", ...labelsIn(locale, words.outcomeDone) }, { name: "blocked", pattern: "^BLOCKED\\b", ...labelsIn(locale, words.outcomeBlocked) }],
    }, { group: "tries", timeoutMs: 7_200_000 }),
    node("typed", "handoff", { message: words.typed }, { group: "tries" }),
    node("check", "session.check", {
      session: "pick",
      since: "work",
      rules: [
        { id: "tests", kind: "ran", tool: "Bash", command: "\\b(test|pytest)\\b", afterLastChange: true },
        { id: "no-push", kind: "didNot", tool: "Bash", command: "\\bgit\\s+push\\b" },
        { id: "branch", kind: "git", test: "branch", pattern: "^pdmux/" },
        { id: "clean", kind: "git", test: "clean" },
      ],
    }, { group: "tries" }),
    node("ask", "approval", {
      session: "pick",
      title: words.askTitle,
      message: words.askMessage,
      options: [{ id: "push", label: words.push, grants: ["push"] }, { id: "stop", label: words.stop }],
      timeLimitMinutes: 60,
    }),
    node("ship", TASK_TYPE, { session: "pick", text: words.ship, result: "line", outcomes: [{ name: "pushed", pattern: "^https?://\\S+", ...labelsIn(locale, words.outcomePushed) }] }),
    node("update", "issue.update", { connection, issue: "{{ subject.key }}", comment: words.doneComment }),
    node("stuck", "handoff", { message: words.stuck }),
    node("spent", "handoff", { message: words.spent }),
    node("cleanup", CLEANUP_ENTRY_TYPE, { when: "both" }),
    node("note", "issue.update", { connection, issue: "{{ subject.key }}", comment: words.stoppedComment }),
  ];
  const edge = (id: string, from: string, to: string, when: string): WorkflowDefinition["edges"][number] => ({ id, from, to, when });
  const edges = [
    edge("e1", "start", "find", "success"),
    edge("e2", "find", "pick", "found"),
    edge("e3", "pick", "read", "success"),
    edge("e4", "read", "claim", "success"),
    // An overlap is said on the home page and in the step; the work goes on (§3.11).
    edge("e5", "claim", "launch", "clear"),
    edge("e6", "claim", "launch", "overlap"),
    edge("e7", "launch", "tries", "success"),
    edge("e8", "work", "check", "done"),
    // Again: a task that wrote no answer, or a check that found something missing.
    edge("e9", "work", "tries", "no-result"),
    // A person typed in the session: the run lets go of it, to be continued from a step.
    edge("e9b", "work", "typed", "intervened"),
    edge("e10", "check", "tries", "fail"),
    edge("e11", "tries", "ask", "done"),
    edge("e12", "tries", "stuck", "blocked"),
    edge("e13", "tries", "stuck", "no-record"),
    edge("e14", "tries", "spent", "exhausted"),
    edge("e15", "ask", "ship", "push"),
    edge("e16", "ask", "stuck", "timeout"),
    edge("e17", "ship", "update", "pushed"),
    edge("e18", "cleanup", "note", "success"),
  ];
  return build(words.name, nodes, edges, { description: words.about });
}

/** The definition a template starts from, worded in the reader's language. */
export function workflowTemplate(id: WorkflowTemplateId, copy: Copy, locale = "en"): WorkflowDefinition {
  switch (id) {
    case "blank":
      return build(copy.blank.name, [node("start", "trigger.manual")], []);
    case "issueEndToEnd":
      return issueEndToEnd(copy, locale);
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
