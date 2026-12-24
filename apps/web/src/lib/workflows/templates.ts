/**
 * The template gallery: what "New workflow" starts from.
 *
 * Each template is a whole `pdmux.workflow/v1` definition that `parseWorkflow` accepts
 * as it is — a spec holds every one of them to that — so the first thing a person sees
 * after choosing one is a graph with no red on it. The words (name, prompt, approval
 * question) come from the catalogue, since they are what the person will read and edit.
 */
import { CLEANUP_ENTRY_TYPE, GITHUB_REPO_PATTERN, ISSUE_AUTHOR_PATTERN, ISSUE_LABEL_PATTERN, ISSUE_PROJECT_PATTERN, REPEAT_TYPE, TASK_TYPE, type WorkflowDefinition, type WorkflowNode } from "@pdmux/core";
import type { Messages } from "#lib/i18n/messages.js";
import { labelsIn } from "./outcome-labels";
import { issueDelivery } from "./issue-delivery-template";
import { release } from "./release-template";
import { AI_ANSWERS, GALLERY_ISSUE_SKIP, build, githubWeb, namedProgram, node, pullRequestPattern } from "./template-parts";
import { storedScheduleConfig } from "./time";

export { GALLERY_ISSUE_SKIP, pullRequestPattern };

export const WORKFLOW_TEMPLATE_IDS = ["blank", "issueEndToEnd", "issueDelivery", "release", "githubIssues", "jiraIssues", "issueToSession", "alertInvestigation", "chooseHost", "scheduledCheck", "approveThenCommand"] as const;
export type WorkflowTemplateId = (typeof WORKFLOW_TEMPLATE_IDS)[number];

type Copy = Messages["workflows"]["templates"];

function chain(ids: readonly string[]): WorkflowDefinition["edges"] {
  return ids.slice(1).map((to, index) => ({ id: `e${index + 1}`, from: ids[index] ?? "", to, when: "success" }));
}

/**
 * What a template's coding steps run: an AI or a list of them by name, or, where none is on, a program the person chose.
 * ⚠ NO TEMPLATE NAMES A PROGRAM BY ITSELF: which one an organization pays for is its own to say.
 */
export type TemplateCoder = { ai: string } | { program: string };
/** A name in the shape of an AI's, for a template nobody has answered yet. */
export const EXAMPLE_CODER: TemplateCoder = { ai: "coding" };
/** The tracker an issue template's steps speak to, and whether the person may name labels that mark its progress. */
export interface TemplateQuestions {
  /** The kind of connection asked for. Its project is `owner/repo` on GitHub and a project key on Jira. Null: it reads no tracker. */
  tracker: "github" | "jira" | null;
  /** Whether to offer the switch for the started, done and blocked labels. */
  progress: boolean;
  /**
   * The questions of a template that works in a repository on the host and carries the result further, in place of how it
   * runs, the label and the author. Each part is a block of its own, so another template asks only for what it needs.
   */
  delivery?: { checkout: boolean; stages: boolean; merges: boolean };
  /** The questions of the template that releases: a host, a checkout on it, four commands, and whether a person is asked. No coding CLI. */
  release?: true;
}

/** Of a template that works on issues. */
type TrackerQuestions = TemplateQuestions & { tracker: "github" | "jira" };

const QUESTIONS = {
  issueEndToEnd: { tracker: "github", progress: false },
  issueDelivery: { tracker: "github", progress: false, delivery: { checkout: true, stages: true, merges: true } },
  githubIssues: { tracker: "github", progress: true },
  jiraIssues: { tracker: "jira", progress: true },
  release: { tracker: null, progress: false, release: true },
} as const satisfies Record<string, TemplateQuestions>;

/** What a template asks before it is made. A template not named here is made on the click. */
export const TEMPLATE_QUESTIONS: Partial<Record<WorkflowTemplateId, TemplateQuestions>> = QUESTIONS;

/** The labels a queue moves an issue through, each optional: an empty one is never written. */
export interface ProgressLabels {
  started: string;
  done: string;
  blocked: string;
}

/**
 * How an issue template's run goes. `alone`: to the end without a person: the CLI starts in
 * auto mode, an AI answers what it asks, and no step waits for an approval. `asks`: the
 * approvals the templates always had, and the host account's own mode.
 */
export const TEMPLATE_RUNS = ["alone", "asks"] as const;
export type TemplateRuns = (typeof TEMPLATE_RUNS)[number];

/** Who merges: a person on GitHub, or the workflow once the repository's own checks passed. */
export const DELIVERY_MERGES = ["person", "itself"] as const;
export type DeliveryMerges = (typeof DELIVERY_MERGES)[number];

/** The labels an open issue carries on its way; without one of them it waits in the queue. None is made up by pdmux. */
export interface DeliveryStages {
  working: string;
  /** Waiting for a review, or merged, by who merges. */
  finished: string;
  person: string;
}

export interface DeliveryAnswers {
  /** The repository's checkout on the host: an absolute path, or one from the home (`~/`). */
  folder: string;
  /** One command line for `sh`, run in a new folder that holds the commit alone. */
  tests: string;
  merges: DeliveryMerges;
  stages: DeliveryStages;
  /** Only hosts with this tag; empty takes any. */
  tag: string;
  /** How many issues at once, as typed: 1 to `DELIVERY_AT_ONCE`, each on a host of its own. */
  atOnce: string;
}

/** One place under the owner's default limit of five runs stays free for a run the person starts. */
export const DELIVERY_AT_ONCE = 4;

/** Whether a person is asked between the test environment and production. */
export const RELEASE_APPROVALS = ["person", "none"] as const;
export type ReleaseApproval = (typeof RELEASE_APPROVALS)[number];
export const RELEASE_COMMAND_FIELDS = ["deployTest", "checkTest", "deployProduction", "checkProduction"] as const;

/** Each command is one line for `sh`, run in a new folder that holds the commit, with its hash in `PDMUX_RELEASE_COMMIT`. */
export interface ReleaseAnswers extends Record<(typeof RELEASE_COMMAND_FIELDS)[number], string> {
  hostId: string;
  /** The repository's checkout on the host, as `DeliveryAnswers.folder`. */
  folder: string;
  approval: ReleaseApproval;
}

export interface TemplateAnswers {
  /** A saved connection's name; empty when there is none to choose, so the editor asks for it. */
  connection: string;
  /** `owner/repo` on GitHub, a project key on Jira. */
  project: string;
  /** The label an issue must carry to be taken, read and never changed; empty takes every open issue. */
  label: string;
  /** Null while the switch is off. */
  progress: ProgressLabels | null;
  /** The author issues are picked by: a GitHub login or a Jira account id; empty or left out takes anybody's. */
  author?: string;
  /** Left out, the run asks as the templates always did (`asks`). */
  runs?: TemplateRuns;
  /**
   * The origin of the chosen connection's API base (`HttpConnectionRow.origin`): a pull request's address and the
   * claim's repository are on the GitHub it reaches. Left out (answers made before it was passed), github.com.
   */
  connectionOrigin?: string;
  /** Only where the template asks for it (`TemplateQuestions.delivery`). */
  delivery?: DeliveryAnswers;
  /** Only where the template asks for it (`TemplateQuestions.release`). */
  release?: ReleaseAnswers;
}

export type TemplateAnswerField = "connection" | "project" | "label" | "author" | "folder" | "tests" | "tag" | "atOnce" | "host" | (typeof RELEASE_COMMAND_FIELDS)[number] | keyof DeliveryStages | keyof ProgressLabels;
export type TemplateAnswerProblem = "required" | "repo" | "key" | "label" | "tooLong" | "labelSpace" | "duplicate" | "author" | "folder" | "command" | "tag" | "atOnce";

const PROGRESS_FIELDS = ["started", "done", "blocked"] as const;
export const DELIVERY_STAGE_FIELDS = ["working", "finished", "person"] as const;

/** Well inside the 4,000 characters a definition saves of one argument. */
const FOLDER_LENGTH = 1000;
const COMMAND_LENGTH = 2000;
/** A control character ends a line or hides in one, and a double brace would be read as a template. */
const UNFIT = /[\x00-\x1f\x7f]|\{\{|\}\}/;

function folderProblem(folder: string): TemplateAnswerProblem | null {
  if (folder === "") return "required";
  return /^(?:\/|~\/|~$)/.test(folder) && !UNFIT.test(folder) && folder.length <= FOLDER_LENGTH ? null : "folder";
}

function commandProblem(command: string): TemplateAnswerProblem | null {
  if (command === "") return "required";
  return !UNFIT.test(command) && command.length <= COMMAND_LENGTH ? null : "command";
}

/** A label's characters as the definition's check reads them, without its bound on the length. */
const LABEL_CHARACTERS = /^(?=\S)[^,"\\\x00-\x1f\x7f]+(?<=\S)$/;

/** The release's answers where nobody was asked. The host stands for one to be chosen: the gallery never makes a workflow from it. */
const EXAMPLE_RELEASE: ReleaseAnswers = {
  hostId: "00000000-0000-4000-8000-000000000000",
  folder: "~/repo",
  deployTest: "./deploy.sh test",
  checkTest: "./check.sh test",
  deployProduction: "./deploy.sh production",
  checkProduction: "./check.sh production",
  approval: "person",
};

/** The answers a template is made from when nobody was asked: the shapes the editor shows to be replaced. */
function exampleAnswers(questions: TemplateQuestions): TemplateAnswers {
  const delivery: DeliveryAnswers = { folder: "~/repo", tests: "npm ci && npm test", merges: "person", stages: { working: "working", finished: "finished", person: "needs a person" }, tag: "", atOnce: "1" };
  return { connection: "", project: questions.tracker === "jira" ? "PROJ" : "owner/repo", label: "", progress: null, ...(questions.delivery ? { delivery } : {}), ...(questions.release ? { release: EXAMPLE_RELEASE } : {}) };
}

function trimmed(answers: TemplateAnswers): TemplateAnswers {
  const { progress, delivery, release: asked } = answers;
  return {
    connection: answers.connection.trim(),
    project: answers.project.trim(),
    label: answers.label.trim(),
    ...(answers.author !== undefined ? { author: answers.author.trim() } : {}),
    ...(answers.runs !== undefined ? { runs: answers.runs } : {}),
    ...(answers.connectionOrigin !== undefined ? { connectionOrigin: answers.connectionOrigin } : {}),
    ...(delivery !== undefined
      ? {
          delivery: {
            folder: delivery.folder.trim(),
            tests: delivery.tests.trim(),
            merges: delivery.merges,
            stages: { working: delivery.stages.working.trim(), finished: delivery.stages.finished.trim(), person: delivery.stages.person.trim() },
            tag: delivery.tag.trim(),
            atOnce: delivery.atOnce.trim(),
          },
        }
      : {}),
    ...(asked !== undefined
      ? {
          release: {
            hostId: asked.hostId,
            folder: asked.folder.trim(),
            deployTest: asked.deployTest.trim(),
            checkTest: asked.checkTest.trim(),
            deployProduction: asked.deployProduction.trim(),
            checkProduction: asked.checkProduction.trim(),
            approval: asked.approval,
          },
        }
      : {}),
    progress: progress ? { started: progress.started.trim(), done: progress.done.trim(), blocked: progress.blocked.trim() } : null,
  };
}

function projectProblem(tracker: TrackerQuestions["tracker"], project: string): TemplateAnswerProblem | null {
  if (project === "") return "required";
  if (tracker === "github") {
    const repo = project.split("/")[1] ?? "";
    return GITHUB_REPO_PATTERN.test(project) && repo !== "." && repo !== ".." ? null : "repo";
  }
  // The schema's own project pattern, on its Jira side: a key holds no slash.
  return ISSUE_PROJECT_PATTERN.test(project) && !project.includes("/") ? null : "key";
}

function labelProblem(tracker: TrackerQuestions["tracker"], label: string): TemplateAnswerProblem | null {
  if (label === "") return null;
  if (!LABEL_CHARACTERS.test(label)) return "label";
  // The bound is the definition's own check, which counts code points as every bound on text does:
  // an emoji is one of its 100.
  if (!ISSUE_LABEL_PATTERN.test(label)) return "tooLong";
  return tracker === "jira" && /\s/.test(label) ? "labelSpace" : null;
}

/**
 * What is wrong with the answers, field by field: an empty object means the template can
 * be made. The project is checked by the pattern the definition's own check uses, and so
 * is every label; a label written twice is refused, since one step would then add and
 * remove it, or move the label the person said pdmux only reads. Twice is without letter
 * case on GitHub, whose labels ignore it, and exact on Jira, whose labels keep it.
 * `offered` is how many saved connections the dialog lists: with one or more, one is chosen.
 */
export function templateAnswerProblems(questions: TemplateQuestions, raw: TemplateAnswers, offered = 0): Partial<Record<TemplateAnswerField, TemplateAnswerProblem>> {
  const answers = trimmed(raw);
  const problems: Partial<Record<TemplateAnswerField, TemplateAnswerProblem>> = {};
  if (questions.tracker !== null && offered > 0 && answers.connection === "") problems.connection = "required";
  if (questions.release) {
    const { release: asked } = answers;
    if (!asked?.hostId) problems.host = "required";
    const folder = folderProblem(asked?.folder ?? "");
    if (folder) problems.folder = folder;
    for (const field of RELEASE_COMMAND_FIELDS) {
      const problem = commandProblem(asked?.[field] ?? "");
      if (problem) problems[field] = problem;
    }
  }
  if (questions.tracker === null) return problems;
  const same = (label: string): string => (questions.tracker === "github" ? label.toLowerCase() : label);
  const project = projectProblem(questions.tracker, answers.project);
  if (project) problems.project = project;
  if (answers.author && !ISSUE_AUTHOR_PATTERN.test(answers.author)) problems.author = "author";
  const seen = new Set<string>();
  const fields: Array<[TemplateAnswerField, string]> = [["label", answers.label]];
  if (questions.progress && answers.progress) for (const field of PROGRESS_FIELDS) fields.push([field, answers.progress[field]]);
  const { delivery } = answers;
  const required = new Set<TemplateAnswerField>();
  if (questions.delivery?.checkout) {
    const [folder, tests] = [folderProblem(delivery?.folder ?? ""), commandProblem(delivery?.tests ?? "")];
    if (folder) problems.folder = folder;
    if (tests) problems.tests = tests;
    // The definition's own pattern of a tag, without a comma: the editor would read it as two.
    if (delivery?.tag && !/^[^\s,]{1,64}$/.test(delivery.tag)) problems.tag = "tag";
    if (!/^[1-9]$/.test(delivery?.atOnce ?? "") || Number(delivery?.atOnce) > DELIVERY_AT_ONCE) problems.atOnce = "atOnce";
  }
  if (questions.delivery?.stages) {
    for (const field of DELIVERY_STAGE_FIELDS) {
      fields.push([field, delivery?.stages[field] ?? ""]);
      required.add(field);
    }
  }
  for (const [field, label] of fields) {
    const problem = label === "" && required.has(field) ? "required" : labelProblem(questions.tracker, label);
    if (problem) problems[field] = problem;
    else if (label !== "" && seen.has(same(label))) problems[field] = "duplicate";
    if (label !== "") seen.add(same(label));
  }
  return problems;
}

/**
 * Whether a run without a person still lacks the filter it needs: anybody can write an issue in
 * a public repository, and the CLI may do what an issue asks, so such a run picks issues by a
 * label or by an author, at least one. A run that asks a person first needs neither.
 */
export function templateNeedsFilter(raw: TemplateAnswers): boolean {
  const answers = trimmed(raw);
  // A delivery takes only issues that members of the repository's organization opened, and a release takes none.
  if (answers.delivery || answers.release) return false;
  return answers.runs === "alone" && answers.label === "" && !answers.author;
}

/** `issue.find`'s filters: the label and the author written, and nothing for the ones that were not. */
function findBy(answers: TemplateAnswers): { labels?: string[]; author?: string } {
  return { ...(answers.label ? { labels: [answers.label] } : {}), ...(answers.author ? { author: answers.author } : {}) };
}

/**
 * The connection a definition names. A definition must name one to be saved, so when none
 * was chosen it names the tracker's kind, which the editor then shows as a connection that
 * does not exist, to be chosen there.
 */
function connectionOf(questions: TrackerQuestions, answers: TemplateAnswers): string {
  return answers.connection !== "" ? answers.connection : questions.tracker;
}

/**
 * The CLI's words for the person who wrote the issue: the lines after the first of its result
 * file, as the run made them fit to quote in public (WORKFLOWS.md §3.9.2). Absent when it wrote none.
 */
const said = (task: string): string => `{{ nodes.${task}.output.words }}`;

/**
 * A comment that quotes the CLI's words when it wrote some, and says what it said before when not:
 * the condition `id` in front of `quoted` and `plain`. What led to the comment leads to `id`.
 */
function saidOrNot(id: string, task: string, quoted: string, plain: string): { node: WorkflowNode; links: Array<[string, string, string]> } {
  return {
    node: node(id, "condition", { left: said(task), op: "exists" }),
    links: [[id, quoted, "true"], [id, plain, "false"], [id, plain, "failure"]],
  };
}

/** `addLabels` and `removeLabels` for the labels that were written; nothing for the ones that were not. */
function moved(add: string, remove: string): { addLabels?: string[]; removeLabels?: string[] } {
  return { ...(add ? { addLabels: [add] } : {}), ...(remove ? { removeLabels: [remove] } : {}) };
}

/**
 * A queue of issues worked one at a time: take the oldest one, ask a person, hand it to a
 * coding CLI, ask again, and leave the outcome on the issue. The two trackers differ only in
 * the connection, how a project is named and what "done" is.
 *
 * - Labels are the person's: the one issues are picked by is only read, and the started, done
 *   and blocked ones are written only when given. A claim with no started label would change
 *   nothing, so it and its undoing are left out and the find goes straight to the question.
 * - The find always passes over an issue a run of any workflow holds, one this workflow tried
 *   three times or tried within half an hour (`GALLERY_ISSUE_SKIP`): with no label moved, nothing
 *   else keeps the next run, or another queue on the same repository, off the same issue.
 */
function issueQueue(copy: Copy, locale: string, tracker: { name: string; doneStatus: string }, questions: TrackerQuestions, answers: TemplateAnswers, coder: TemplateCoder): WorkflowDefinition {
  if (answers.runs === "alone") return issueQueueAlone(copy, locale, tracker, questions, answers, coder);
  const key = "{{ nodes.find.output.key }}";
  const words = copy.issueQueue;
  const connection = connectionOf(questions, answers);
  const progress: ProgressLabels = (questions.progress ? answers.progress : null) ?? { started: "", done: "", blocked: "" };
  const claims = progress.started !== "";
  const nodes = [
    node("schedule", "trigger.schedule", storedScheduleConfig({ kind: "minutes", every: 30, start: 0 })),
    node("find", "issue.find", { connection, project: answers.project, ...findBy(answers), order: "oldest", skip: { ...GALLERY_ISSUE_SKIP } }),
    ...(claims ? [node("claim", "issue.update", { connection, issue: key, ...moved(progress.started, "") })] : []),
    node("gate", "approval", {
      title: `${key} {{ nodes.find.output.title }}`,
      message: "{{ nodes.find.output.url }}",
      options: [{ id: "start", label: words.start }, { id: "skip", label: words.skip }],
    }),
    ...(claims ? [node("unclaim", "issue.update", { connection, issue: key, ...moved("", progress.started) })] : []),
    node("pick", "session.pick", { want: "shell", ...coder }),
    // The session's head already shows the issue key (the run's chip); the title says what it is.
    node("tag", "session.tag", { tags: ["{{ nodes.find.output.title }}"] }, { onError: "continue" }),
    node("launch", "agent.start", { ...namedProgram(coder), permissionMode: "default" }),
    node("ask", "agent.prompt", { text: words.prompt }),
    node("wait", "agent.wait", {}, { timeoutMs: 3_600_000 }),
    node("review", "approval", { title: `${key} ${words.reviewTitle}`, options: [{ id: "done", label: words.done }, { id: "blocked", label: words.blocked }] }),
    node("finish", "issue.update", { connection, issue: key, ...moved(progress.done, progress.started), status: tracker.doneStatus, comment: words.doneComment }),
    node("hold", "issue.update", { connection, issue: key, ...moved(progress.blocked, progress.started), comment: words.blockedComment }),
    node("release", "lease.release"),
  ];
  const links: Array<[string, string, string]> = [
    ["schedule", "find", "success"],
    ...(claims
      ? ([["find", "claim", "found"], ["claim", "gate", "success"], ["gate", "unclaim", "skip"]] as Array<[string, string, string]>)
      : ([["find", "gate", "found"]] as Array<[string, string, string]>)),
    ["gate", "pick", "start"],
    ["pick", "tag", "success"],
    ["tag", "launch", "success"],
    ["launch", "ask", "success"],
    ["ask", "wait", "success"],
    ["wait", "review", "idle"],
    ["wait", "review", "waiting"],
    ["review", "finish", "done"],
    ["review", "hold", "blocked"],
    ["finish", "release", "success"],
    ["hold", "release", "success"],
  ];
  const edges = links.map(([from, to, when], index) => ({ id: `e${index + 1}`, from, to, when }));
  // However the turn ended, a person says whether the work is done.
  return build(tracker.name, nodes, edges, { concurrency: { maxRuns: 1 }, defaults: { kinds: { "agent.wait": { interrupted: "review", intervened: "review" } } } });
}

/**
 * The same queue with no person in it: no question before the start, and instead of the prompt,
 * the wait and the question "is the work done?", one task whose answer is the outcome. The CLI
 * starts in auto mode and an AI answers what it asks; the issue's comment is the review.
 *
 * - DONE closes the issue only after the session's repository is checked (`check`, WORKFLOWS.md
 *   §3.9, `scope: "run"`): the run left no change uncommitted and made at least one commit of its
 *   own (`own`: what the reflogs of HEAD record as `git commit`s since the run's note, absent when
 *   the run put work aside in a stash or a file could not be decided, or from an older agent). A
 *   pull, a checkout or a reset to somebody else's commits is not the run's work. The
 *   CLI names its commits on the DONE line, and the closing comment quotes that line, which the
 *   pattern allows to hold only commit hashes. Nothing is pushed, and the comment says so; a CLI
 *   that pushed by itself gets a comment that says that instead.
 * - Everything else ends handed over to a person (§5.4) with ONE comment that says where it
 *   stopped and what a person can do, in words of its own: nothing the CLI wrote or the screen
 *   showed, which could hold a secret. A question the AI gives to a person is the `waiting` branch.
 * - The issue is tried once (`maxAttempts: 1`): a run that handed it over or failed leaves it to the
 *   person, instead of taking it again every half hour.
 * - The clean-up does the same for a run that failed or was cancelled where no branch led to a
 *   person. Labels only as the person wrote them: the started one is taken off, the blocked one put on.
 */
function issueQueueAlone(copy: Copy, locale: string, tracker: { name: string; doneStatus: string }, questions: TrackerQuestions, answers: TemplateAnswers, coder: TemplateCoder): WorkflowDefinition {
  const key = "{{ nodes.find.output.key }}";
  const words = copy.issueQueue;
  const connection = connectionOf(questions, answers);
  const progress: ProgressLabels = (questions.progress ? answers.progress : null) ?? { started: "", done: "", blocked: "" };
  const claims = progress.started !== "";
  const done = { connection, issue: key, ...moved(progress.done, progress.started), status: tracker.doneStatus };
  const held = (id: string, comment: string): WorkflowNode => node(id, "issue.update", { connection, issue: key, ...moved(progress.blocked, progress.started), comment });
  const reason = "{{ nodes.check.output.verdicts.0.reason }}";
  // The run's own commits: absent (an older agent, work put aside, a file undecided) fails the condition, which goes to a person.
  const own = "{{ nodes.check.output.verdicts.0.own }}";
  // Each comment after the CLI's answer quotes its words when it wrote some.
  const saidDone = saidOrNot("saidDone", "work", "finishSaid", "finish");
  const saidPushed = saidOrNot("saidPushed", "work", "finishPushedSaid", "finishPushed");
  // The commits a comment names are the hashes of the CLI's line (`detail`); where it named none, a comment says so.
  const named = (id: string): WorkflowNode => node(id, "condition", { left: "{{ nodes.work.output.detail }}", op: "exists" });
  const saidBlocked = saidOrNot("saidBlocked", "work", "heldBlockedSaid", "heldBlocked");
  const saidUnchecked = saidOrNot("saidUnchecked", "work", "heldUncheckedSaid", "heldUnchecked");
  const nodes = [
    node("schedule", "trigger.schedule", storedScheduleConfig({ kind: "minutes", every: 30, start: 0 })),
    node("find", "issue.find", { connection, project: answers.project, ...findBy(answers), order: "oldest", skip: { ...GALLERY_ISSUE_SKIP, maxAttempts: 1 } }),
    ...(claims ? [node("claim", "issue.update", { connection, issue: key, ...moved(progress.started, "") })] : []),
    node("pick", "session.pick", { want: "shell", ...coder }),
    node("tag", "session.tag", { tags: ["{{ nodes.find.output.title }}"] }, { onError: "continue" }),
    node("launch", "agent.start", { ...namedProgram(coder), permissionMode: "auto" }),
    node("work", TASK_TYPE, {
      text: words.task,
      result: "line",
      // DONE holds only commit hashes and spaces after it, so the closing comment can quote the line.
      outcomes: [{ name: "done", pattern: "^DONE [0-9a-f][0-9a-f ]{6,190}$", ...labelsIn(locale, words.done) }, { name: "blocked", pattern: "^BLOCKED\\b", ...labelsIn(locale, words.blocked) }],
      ...AI_ANSWERS,
    }, { timeoutMs: 3_600_000 }),
    node("check", "session.check", { since: "work", rules: [{ id: "work", kind: "git", test: "clean", scope: "run" }] }),
    // Not passed: committed and not pushed is the outcome wanted here, every other reason is not.
    node("kept", "condition", { left: reason, op: "matches", right: "^run-(unpushed|no-upstream)$" }),
    // Passed: committed and pushed, by the CLI itself; a run that changed nothing passes too, with no file.
    node("pushed", "condition", { left: "{{ nodes.check.output.verdicts.0.count }}", op: "gt", right: "0" }),
    // Either way, only work the run committed itself closes the issue.
    node("keptOwn", "condition", { left: own, op: "gt", right: "0" }),
    node("pushedOwn", "condition", { left: own, op: "gt", right: "0" }),
    named("namedDone"),
    node("finishUnnamed", "issue.update", { ...done, comment: words.doneAloneUnnamed }),
    saidDone.node,
    node("finish", "issue.update", { ...done, comment: words.doneAloneComment }),
    node("finishSaid", "issue.update", { ...done, comment: words.doneAloneSaid }),
    named("namedPushed"),
    node("finishPushedUnnamed", "issue.update", { ...done, comment: words.donePushedUnnamed }),
    saidPushed.node,
    node("finishPushed", "issue.update", { ...done, comment: words.donePushedComment }),
    node("finishPushedSaid", "issue.update", { ...done, comment: words.donePushedSaid }),
    saidBlocked.node,
    held("heldBlocked", words.heldBlocked),
    held("heldBlockedSaid", words.heldBlockedSaid),
    held("heldQuestion", words.heldQuestion),
    held("heldStopped", words.heldStopped),
    saidUnchecked.node,
    held("heldUnchecked", words.heldUnchecked),
    held("heldUncheckedSaid", words.heldUncheckedSaid),
    node("person", "handoff", { message: words.handedOver }),
    node("release", "lease.release"),
    node("cleanup", CLEANUP_ENTRY_TYPE, { when: "both" }),
    held("note", words.stoppedAlone),
  ];
  const links: Array<[string, string, string]> = [
    ["schedule", "find", "success"],
    ...(claims ? ([["find", "claim", "found"], ["claim", "pick", "success"]] as Array<[string, string, string]>) : ([["find", "pick", "found"]] as Array<[string, string, string]>)),
    ["pick", "tag", "success"],
    ["tag", "launch", "success"],
    ["launch", "work", "success"],
    ["pick", "heldStopped", "failure"],
    ["launch", "heldStopped", "failure"],
    ["work", "check", "done"],
    ["work", "saidBlocked", "blocked"],
    ["work", "heldQuestion", "waiting"],
    ["work", "heldStopped", "no-result"],
    ["work", "heldStopped", "intervened"],
    ["work", "heldStopped", "interrupted"],
    ["work", "heldStopped", "failure"],
    ["check", "pushed", "pass"],
    ["check", "kept", "fail"],
    ["check", "saidUnchecked", "no-record"],
    ["check", "saidUnchecked", "failure"],
    ["kept", "keptOwn", "true"],
    ["namedDone", "saidDone", "true"],
    ["namedDone", "finishUnnamed", "false"],
    ["namedDone", "finishUnnamed", "failure"],
    ["kept", "saidUnchecked", "false"],
    ["kept", "saidUnchecked", "failure"],
    ["pushed", "pushedOwn", "true"],
    ["namedPushed", "saidPushed", "true"],
    ["namedPushed", "finishPushedUnnamed", "false"],
    ["namedPushed", "finishPushedUnnamed", "failure"],
    ["pushed", "saidUnchecked", "false"],
    ["pushed", "saidUnchecked", "failure"],
    ...saidDone.links,
    ...saidPushed.links,
    ...saidBlocked.links,
    ...saidUnchecked.links,
    ["finish", "release", "success"],
    ["finishUnnamed", "release", "success"],
    ["finishPushedUnnamed", "release", "success"],
    ["finishSaid", "release", "success"],
    ["finishPushed", "release", "success"],
    ["finishPushedSaid", "release", "success"],
    ["heldBlocked", "person", "success"],
    ["heldBlockedSaid", "person", "success"],
    ["heldQuestion", "person", "success"],
    ["heldStopped", "person", "success"],
    ["heldUnchecked", "person", "success"],
    ["heldUncheckedSaid", "person", "success"],
    ["cleanup", "note", "success"],
    // Last, so the edges before keep their ids.
    ["keptOwn", "namedDone", "true"],
    ["keptOwn", "saidUnchecked", "false"],
    ["keptOwn", "saidUnchecked", "failure"],
    ["pushedOwn", "namedPushed", "true"],
    ["pushedOwn", "saidUnchecked", "false"],
    ["pushedOwn", "saidUnchecked", "failure"],
  ];
  const edges = links.map(([from, to, when], index) => ({ id: `e${index + 1}`, from, to, when }));
  return build(tracker.name, nodes, edges, { concurrency: { maxRuns: 1 } });
}

/**
 * One GitHub issue from finding it to a pull request, with no labels: the queue's own skip
 * (`GALLERY_ISSUE_SKIP`) holds the issue while any run is about it and passes over the ones
 * this workflow tried.
 *
 * - The CLI starts with no mode flag, so the host account's own default mode applies: a gallery
 *   template is saved by whoever picks it, and only a fleet administrator may save `allowBypass`
 *   (WORKFLOWS.md §3.8, §6).
 * - A person who types in the session during a pass stops the run's hold (§4): the task takes
 *   `intervened`, which acknowledges that typing, to a hand-over that says so. Without it the next
 *   prompt, of the next pass or of the push, is refused and the run fails.
 * - A pass ends in the `repeat` node, so both hand-overs hang off it, and each says why: a
 *   blocked task what the CLI wrote, spent passes how many were used (§5.5).
 * - A push that fails hands the run over with the step that says why (`unshipped`): a person who
 *   typed after the work's turn, during the check or the hour of the question, makes the push's
 *   prompt refused.
 * - The clean-up only comments: the lease, the claim and the grant end with the run.
 * - In a dry run the save answers with the folder it would have used, so the task's prompt
 *   reads the same as in a real run (§5.6).
 */
function issueEndToEnd(copy: Copy, locale: string, questions: TrackerQuestions, answers: TemplateAnswers, coder: TemplateCoder): WorkflowDefinition {
  const words = copy.issueEndToEnd;
  const connection = connectionOf(questions, answers);
  const repo = answers.project;
  const web = githubWeb(answers);
  // Without a person: auto mode, an AI answers in both tasks, and no question before the push.
  const alone = answers.runs === "alone";
  const answered = alone ? AI_ANSWERS : {};
  const nodes = [
    node("start", "trigger.manual"),
    node("find", "issue.find", { connection, project: repo, ...findBy(answers), order: "oldest", skip: { ...GALLERY_ISSUE_SKIP } }),
    node("pick", "session.pick", { want: "shell", ...coder }),
    node("read", "issue.get", { connection, issue: "{{ subject.key }}", attachments: true, session: "pick", save: { attachments: true } }),
    node("claim", "claim.set", { session: "pick", repo: `${new URL(web).host}/${repo}`, issue: "{{ subject.key }}", branch: "pdmux/{{ nodes.find.output.number }}", stage: "implement" }),
    node("launch", "agent.start", { session: "pick", ...namedProgram(coder), permissionMode: alone ? "auto" : "default" }),
    node("tries", REPEAT_TYPE, { max: 3 }),
    // A `session.tag` that shows the pass goes first in the pass, before the task, once that
    // node exists; the issue's key shows by itself.
    node("work", TASK_TYPE, {
      session: "pick",
      // Without a person the CLI also writes its words for the issue's writer, which the comment quotes.
      text: alone ? `${words.task}\n\n${words.taskWords}` : words.task,
      result: "line",
      outcomes: [{ name: "done", pattern: "^DONE\\b", ...labelsIn(locale, words.outcomeDone) }, { name: "blocked", pattern: "^BLOCKED\\b", ...labelsIn(locale, words.outcomeBlocked) }],
      ...answered,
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
    ...(alone
      ? []
      : [
          node("ask", "approval", {
            session: "pick",
            title: words.askTitle,
            message: words.askMessage,
            options: [{ id: "push", label: words.push, grants: ["push"] }, { id: "stop", label: words.stop }],
            timeLimitMinutes: 60,
          }),
        ]),
    // Every way but a pull request's address, a failure too, goes on to the issue's comment and the hand-over.
    node("ship", TASK_TYPE, { session: "pick", text: words.ship, result: "line", outcomes: [{ name: "pushed", pattern: pullRequestPattern(repo, web), ...labelsIn(locale, words.outcomePushed) }], ...answered }, { onError: "continue" }),
    ...(alone ? [node("saidShipped", "condition", { left: said("work"), op: "exists" })] : []),
    node("update", "issue.update", { connection, issue: "{{ subject.key }}", comment: words.doneComment }),
    ...(alone ? [node("updateSaid", "issue.update", { connection, issue: "{{ subject.key }}", comment: words.doneSaid })] : []),
    node("stuck", "handoff", { message: words.stuck }),
    node("spent", "handoff", { message: words.spent }),
    node("unshipped", "handoff", { message: alone ? words.unshippedAlone : words.unshipped }),
    // Whatever kept the push from naming a pull request, the issue hears it before the person takes over.
    node("unshippedNote", "issue.update", { connection, issue: "{{ subject.key }}", comment: words.unshippedComment }, { onError: "continue" }),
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
    // Without a person the checked work goes straight to the push: no grant, so a host whose push hook asks pdmux refuses it.
    edge("e11", "tries", alone ? "ship" : "ask", "done"),
    edge("e12", "tries", "stuck", "blocked"),
    edge("e13", "tries", "stuck", "no-record"),
    edge("e14", "tries", "spent", "exhausted"),
    ...(alone ? [] : [edge("e15", "ask", "ship", "push"), edge("e16", "ask", "stuck", "timeout")]),
    // Without a person the comment quotes the words the CLI wrote after its last pass's answer, when it wrote some.
    ...(alone
      ? [{ ...edge("e17", "ship", "saidShipped", "pushed"), main: true as const }, edge("e17c", "saidShipped", "updateSaid", "true"), edge("e17d", "saidShipped", "update", "false"), edge("e17e", "saidShipped", "update", "failure")]
      : [{ ...edge("e17", "ship", "update", "pushed"), main: true as const }]),
    // Whatever stopped the push (a person typed after the work's turn, the CLI could not
    // push, said BLOCKED or wrote no address), the issue is told and the run is handed over
    // from that step: no branch of the push ends the run succeeded without a pull request.
    // A person who answers the CLI's own question during the push does not intervene.
    edge("e17b", "ship", "unshippedNote", "success"),
    edge("e18", "cleanup", "note", "success"),
    edge("e19", "unshippedNote", "unshipped", "success"),
  ];
  // A pass whose task waited past the person's time or was interrupted checked nothing: the group ends with that
  // branch and a person takes over, instead of the pass ending "done" and the push starting.
  const defaults = { kinds: { [REPEAT_TYPE]: { waiting: "stuck", interrupted: "stuck" } } };
  return build(words.name, nodes, edges, { description: alone ? words.aboutAlone : words.about, defaults });
}

/** Who decides which host to take where a look at them does not settle it: a script that scores them, or an AI. */
export const HOST_DECIDERS = ["script", "ai"] as const;
export type HostDecider = (typeof HOST_DECIDERS)[number];

/** What `chooseHost` asks before it is made. Both steps run on a host of their own: no session is held yet, and the save wants one named. */
export interface HostChoiceAnswers {
  decides: HostDecider;
  hostId: string;
}

/** The answers where nobody was asked. The host stands for one to be chosen: the gallery never makes a workflow from it. */
export const EXAMPLE_HOST_CHOICE: HostChoiceAnswers = { decides: "script", hostId: "00000000-0000-4000-8000-000000000000" };

/**
 * Prints the id of the host with the best score, from the hosts of a look in its first argument. Nothing but the shell: no
 * JSON reader is on every host. A field is found by its name between plain quotes, and JSON writes each quote inside a text with
 * a backslash before it, so no name, tag or account can pass for a field. They are compared and cut, never run. What a host did
 * not report counts as half.
 */
const HOST_SCORE = `number() {
  case $1 in *"\\"$2\\":"*) ;; *) echo "$3"; return ;; esac
  found=\${1#*"\\"$2\\":"}
  found=\${found%%[!0-9]*}
  echo "\${found:-$3}"
}
rest=$1 best= top=0
while case $rest in *'"hostId":"'*) true ;; *) false ;; esac; do
  rest=\${rest#*'"hostId":"'}
  host=\${rest%%'"hostId":"'*}
  score=$(( $(number "$host" remainingPct 50) * 2 - $(number "$host" memPct 50) ))
  case $host in *'"blocked":"'*) score=$((score - 1000)) ;; esac
  if [ -z "$best" ] || [ "$score" -gt "$top" ]; then best=\${host%%'"'*} top=$score; fi
done
printf '%s\\n' "$best"
[ -n "$best" ]`;

/**
 * A look at the hosts, and a script or an AI only where that leaves it open. Whatever it answers is a wish the pick tries first;
 * its failure carries on to the pick, as does a host that went away while the script ran (`retryLost`), so no run ends here. One
 * line each way is all it draws: two lines between the same two cards would lie on each other's names.
 */
function chooseHost(words: Copy["chooseHost"], { decides, hostId }: HostChoiceAnswers, coder: TemplateCoder): WorkflowDefinition {
  const script = decides === "script";
  const decide = script
    ? node("decide", "host.exec", { hostId, command: "sh", args: ["-c", `# ${words.scriptNote}\n${HOST_SCORE}`, "score", "{{ nodes.look.output.hosts }}"], readOnly: true, retryLost: true, execTimeoutMs: 10_000 }, { name: words.scriptName, onError: "continue" })
    : node("decide", "agent.judge", { hostId, prompt: words.judgePrompt, choicesFrom: "look", ...("ai" in coder ? coder : {}) }, { name: words.judgeName, onError: "continue" });
  const nodes = [
    node("start", "trigger.manual"),
    node("look", "session.look", { pick: "pick" }),
    decide,
    node("pick", "session.pick", { want: "shell", ...coder, order: "mostRemaining", prefer: script ? "{{ nodes.decide.output.stdout }}" : "{{ nodes.decide.output.hostId }}" }),
    node("launch", "agent.start", { ...namedProgram(coder), permissionMode: "default" }),
    node("ask", "agent.prompt", { text: "{{ inputs.task }}" }),
    node("wait", "agent.wait", {}, { timeoutMs: 3_600_000 }),
    node("tell", "notify", { title: words.notifyTitle, level: "info" }),
    node("release", "lease.release"),
    node("person", "handoff", { message: words.handedOver }),
  ];
  const edges: WorkflowDefinition["edges"] = [
    { id: "e1", from: "start", to: "look", when: "success" },
    { id: "e2", from: "look", to: "decide", when: "unclear", main: true },
    // Both other outcomes, clear and no host at all, go straight to the pick, which waits for a session by itself.
    { id: "e3", from: "look", to: "pick", when: "success" },
    // ⚠ `success` FOR THE AI AS WELL, NOT `decided`: a failure that carries on follows the `success` line and no other.
    ...chain(["decide", "pick", "launch", "ask", "wait"]).map((edge, index) => ({ ...edge, id: `e${index + 4}` })),
    { id: "e8", from: "wait", to: "tell", when: "idle" },
    { id: "e9", from: "tell", to: "release", when: "success" },
  ];
  // A turn that did not end idle did not finish the task: a person takes the session.
  return build(words.name, nodes, edges, {
    inputs: [{ key: "task", label: words.taskLabel, type: "text", required: true }],
    defaults: { kinds: { "agent.wait": { waiting: "person", interrupted: "person", intervened: "person" } } },
  });
}

/**
 * The definition a template starts from, worded in the reader's language and made from the
 * answers to its questions (`TEMPLATE_QUESTIONS`). Without answers an issue template names
 * the shapes the editor shows to be replaced, and no label.
 */
export function workflowTemplate(id: WorkflowTemplateId, copy: Copy, locale = "en", answers?: TemplateAnswers, hostChoice: HostChoiceAnswers = EXAMPLE_HOST_CHOICE, coder: TemplateCoder = EXAMPLE_CODER): WorkflowDefinition {
  const given = (questions: TemplateQuestions): TemplateAnswers => trimmed(answers ?? exampleAnswers(questions));
  switch (id) {
    case "blank":
      return build(copy.blank.name, [node("start", "trigger.manual")], []);
    case "issueEndToEnd":
      return issueEndToEnd(copy, locale, QUESTIONS.issueEndToEnd, given(QUESTIONS.issueEndToEnd), coder);
    case "issueDelivery": {
      const questions = QUESTIONS.issueDelivery;
      const example = exampleAnswers(questions);
      const made = given(questions);
      return issueDelivery(copy, locale, connectionOf(questions, made), made, made.delivery ?? (example.delivery as DeliveryAnswers), coder);
    }
    case "release":
      return release(copy, locale, given(QUESTIONS.release).release ?? EXAMPLE_RELEASE);
    case "githubIssues":
      return issueQueue(copy, locale, { name: copy.githubIssues.name, doneStatus: "closed" }, QUESTIONS.githubIssues, given(QUESTIONS.githubIssues), coder);
    case "jiraIssues":
      return issueQueue(copy, locale, { name: copy.jiraIssues.name, doneStatus: "Done" }, QUESTIONS.jiraIssues, given(QUESTIONS.jiraIssues), coder);
    case "issueToSession": {
      // A webhook's run waits for a person before it starts (WORKFLOWS.md §6): an issue
      // body is somebody else's text going into a coding CLI.
      const nodes = [
        node("issue", "trigger.webhook", { signature: true }),
        node("pick", "session.pick", { want: "shell", ...coder }),
        node("launch", "agent.start", { ...namedProgram(coder), permissionMode: "default" }),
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
      // However the turn ended, a person looks before the session is let go.
      return build(copy.issueToSession.name, nodes, edges, { defaults: { kinds: { "agent.wait": { waiting: "review", interrupted: "review", intervened: "review" } } } });
    }
    case "alertInvestigation": {
      const nodes = [
        node("alert", "trigger.webhook", { signature: true }),
        node("pick", "session.pick", { want: "shell", ...coder }),
        node("launch", "agent.start", { ...namedProgram(coder), permissionMode: "default" }),
        node("ask", "agent.prompt", { text: copy.alertInvestigation.prompt }),
        node("wait", "agent.wait", {}, { timeoutMs: 3_600_000 }),
        node("tell", "notify", { title: copy.alertInvestigation.notifyTitle, level: "warning" }),
        node("release", "lease.release"),
        node("person", "handoff", { message: copy.alertInvestigation.handedOver }),
      ];
      const edges = [
        ...chain(["alert", "pick", "launch", "ask", "wait"]),
        { id: "e5", from: "wait", to: "tell", when: "idle" },
        { id: "e6", from: "tell", to: "release", when: "success" },
      ];
      // A turn that did not end idle did not finish the look: a person takes the session.
      return build(copy.alertInvestigation.name, nodes, edges, { defaults: { kinds: { "agent.wait": { waiting: "person", interrupted: "person", intervened: "person" } } } });
    }
    case "chooseHost":
      return chooseHost(copy.chooseHost, hostChoice, coder);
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
