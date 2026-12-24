/**
 * The node settings form, read off `WORKFLOW_NODE_TYPES`.
 *
 * ⚠ THE FORM HAS NO RULES OF ITS OWN. Which fields a node has, which are required, their
 * bounds and choices all come from the spec in `@pdmux/core` that the API validates
 * with, and whether a value is acceptable is `parseWorkflow`'s answer, shown on the
 * field it names. What lives here is only presentation: which control draws a field,
 * and the choices that depend on the fleet (programs the hosts reported, the picks a
 * node can work on).
 */
import { isOutcomeListIssue } from "./exec-outcomes";
import { ANSWER_FIELDS, choosesHost, unclearCounted } from "./host-choice-form";
import { isProjectListIssue, lookedAtSummary } from "./issue-project-form";
import { asksSeveral, choicesForOneAnswer } from "./judge-votes";
import {
  AI_PROGRAM_IDS,
  ancestorsOf,
  cleanupNodeIds,
  answerKeys,
  AGENT_RUN_PERMISSION_MODES,
  approvalGrants,
  approvalOptionLabel,
  outcomeNameLabel,
  approvalWords,
  CHECK_SHELL_TOOL,
  CHECK_SINCE_TYPES,
  checkRuleFields,
  checkSentence,
  CLEANUP_ENTRY_TYPE,
  edgeConditions,
  effectiveEdges,
  eventNamesProgram,
  handoffMessage,
  hostInWorkflowScope,
  installedPrograms,
  QUESTIONS_MAX,
  QUESTIONS_NEW,
  WAIT_BACKGROUND_DEFAULT,
  QUESTIONS_PERSON_MINUTES,
  REPEAT_TYPE,
  repeatBody,
  sessionNodeOf,
  TASK_RESULT_FIELDS,
  TASK_TYPE,
  taskFormat,
  taskOutcomes,
  execOutcomeBranches,
  triggerOf,
  type CheckVerdict,
  type SessionCheckRule,
  WORKFLOW_NODE_TYPES,
  type WorkflowDefinition,
  type WorkflowField,
  findOnlyLooks,
  type HttpConnectionKind,
  type WorkflowIssue,
  type WorkflowNode,
  workflowLanguage,
} from "@pdmux/core";
import { DISPATCH_KEYS } from "@pdmux/protocol";
import { fmt } from "#lib/i18n/index.js";
import type { Messages } from "#lib/i18n/messages.js";
import { labelsIn } from "./outcome-labels";
import { valueLabel } from "./value-label";
import { issueField, type NodeWords } from "./graph";
import { assigneeSummary } from "./queue-text";
import { scheduleSummary } from "./schedule-text";

export type FieldWidget = "text" | "textarea" | "number" | "switch" | "select" | "lines" | "tags" | "keys" | "options" | "judgeChoices" | "judgeUndecided" | "answersFrom" | "pick" | "unclearWhen" | "runEnds" | "checkRules" | "since" | "session" | "program" | "ai" | "aiNames" | "aiLabels" | "aiStep" | "model" | "effort" | "permission" | "schedule" | "hosts" | "host" | "connection" | "json" | "localized" | "choices" | "outcomes" | "execOutcomes" | "skip" | "save" | "facts" | "approvers" | "questions" | "resume" | "detached" | "issueMemory" | "issueStage" | "issueProjects";

export interface FieldSpec {
  name: string;
  field: WorkflowField;
  widget: FieldWidget;
}

/** A template longer than this is a paragraph, and gets a text area. */
const PARAGRAPH = 1_024;

/** The steps that start a coding CLI with a model, an effort and a permission mode of their own. */
const STARTS_CLI: ReadonlySet<string> = new Set(["agent.start", "agent.run"]);

function widgetOf(type: string, name: string, field: WorkflowField): FieldWidget {
  if (name === "program") return "program";
  if (name === "ai") return "ai";
  if (name === "aiFrom") return "aiNames";
  if (name === "labelsOf" || name === "aiOtherThan") return "aiStep";
  if (name === "cron" && type === "trigger.schedule") return "schedule";
  if (name === "model" && STARTS_CLI.has(type)) return "model";
  if (name === "effort" && STARTS_CLI.has(type)) return "effort";
  if (name === "permissionMode" && STARTS_CLI.has(type)) return "permission";
  if (name === "connection" && (type === "http.request" || type.startsWith("issue."))) return "connection";
  // A label never holds a comma (`ISSUE_LABEL_PATTERN`), so a comma list is the natural way to type several.
  if (type.startsWith("issue.") && (name === "labels" || name === "withoutLabels" || name === "addLabels" || name === "removeLabels")) return "tags";
  // A path is one line however long it may be; a text area would invite a line break the path refuses.
  if (name === "path" && type === "http.request") return "text";
  if (name === "hostIds") return "hosts";
  if (name === "hostId") return "host";
  // A run tag is a template that may hold a comma, so it is one per line, like the claim paths.
  if (name === "tags" && type !== "session.tag") return "tags";
  // Keys are short names that hold no comma, typed in order: `down, down, enter`.
  if (name === "keys" && type === "agent.answer") return "keys";
  // One of the node's own choices, chosen and never typed.
  if (name === "undecided" && type === "agent.judge") return "judgeUndecided";
  // Whether a judge answers with answers of its own or with one of a look's hosts, and which session pick a look is about.
  if (name === "choicesFrom" && type === "agent.judge") return "answersFrom";
  if (name === "pick" && type === "session.look") return "pick";
  if (name === "unclearWhen" && type === "session.look") return "unclearWhen";
  // The step a check counts from is one of the steps before it, chosen, never typed.
  if (name === "since" && type === "session.check") return "since";
  // So is the step an `agent.run` goes on with.
  if (name === "resume" && type === "agent.run") return "resume";
  // The switch brings its time limit with it (`DRAWN_WITH`).
  if (name === "detached" && type === "host.exec") return "detached";
  if (type === "issue.find" && name === "stage") return "issueStage";
  if (type === "issue.move" && (name === "from" || name === "to")) return "issueStage";
  switch (field.kind) {
    case "stageRule":
      return "issueStage";
    case "issueProjects":
      return "issueProjects";
    case "stateValues":
    case "stateFilter":
      return "issueMemory";
    case "sessionRef":
      return "session";
    case "enum":
      return "select";
    case "runEnds":
      return "runEnds";
    case "boolean":
      return "switch";
    case "number":
      return "number";
    case "strings":
    case "templates":
      return "lines";
    case "options":
      return "options";
    case "judgeChoices":
      return "judgeChoices";
    case "checkRules":
      return "checkRules";
    case "template":
      return (field.maxLength ?? 0) > PARAGRAPH ? "textarea" : "text";
    case "string":
    case "nodeRef":
      return "text";
    case "aiLabels":
      return "aiLabels";
    case "json":
      return "json";
    case "localized":
      return "localized";
    case "choices":
      return "choices";
    case "taskOutcomes":
      return "outcomes";
    case "execOutcomes":
      return "execOutcomes";
    case "skip":
      return "skip";
    case "save":
      return "save";
    case "facts":
      return "facts";
    case "approvers":
      return "approvers";
    case "questions":
      return "questions";
  }
}

/**
 * Fields a person never edits by hand: a schedule's zone follows its cron, which the
 * schedule editor writes for both.
 */
const DERIVED_FIELDS: Readonly<Record<string, readonly string[]>> = { "trigger.schedule": ["timezone"] };

/** Fields another field's control draws: a command's time limit in minutes is the job's, asked for where the job is switched on. */
const DRAWN_WITH: Readonly<Record<string, readonly string[]>> = { "host.exec": ["timeLimitMinutes"] };

/** What an `agent.run` that goes on with another may not say itself (`AGENT_RUN_RESUME_PLACE`): it runs where that one ran. */
export const RESUME_PLACES: readonly string[] = ["session", "hostId", "cwd"];

/** How a step names its AI besides `ai` itself. */
const AI_DETAILS: readonly string[] = ["aiFrom", "aiByLabel", "labelsOf", "aiOtherThan", "aiSameIfAlone"];

/**
 * Fields that mean nothing for the node's other settings: an event trigger's program, for an
 * event about no program; a task's outcomes and reminders, for a task that reads no result
 * file, and its JSON field, for a result read by its first line; an approval's session, when
 * no answer grants anything to it.
 */
function inapplicable(type: string, name: string, config: Record<string, unknown>): boolean {
  if (type === "session.pick" && name === "holdAccount") return !config.program && !config.ai;
  // An AI is started in an empty shell, and it brings its own program.
  if (type === "session.pick" && name === "ai") return config.want !== "shell";
  if (type === "session.pick" && name === "program") return config.ai !== undefined;
  // Only an AI that an earlier step answers has a list of names it may come to, and the rest goes with an AI.
  if (AI_DETAILS.includes(name) && config.ai === undefined) return true;
  if (name === "aiFrom") return typeof config.ai !== "string" || !config.ai.includes("{{");
  if (name === "labelsOf") return config.aiByLabel === undefined;
  if (name === "aiSameIfAlone") return config.aiOtherThan === undefined;
  if ((type === "agent.judge" || type === "agent.run") && (name === "model" || name === "effort" || name === "command")) return config.ai !== undefined;
  // What is opened is an empty shell.
  if (type === "session.pick" && name === "open") return config.want !== "shell";
  if (type === "session.pick" && name === "closeLeftAfterHours") return config.want !== "shell" || config.open !== true;
  if (type === "approval" && name === "session") return approvalGrants(config).size === 0;
  if (type === TASK_TYPE) {
    const format = taskFormat(config);
    if (name === "field") return format !== "json";
    return format === null && (TASK_RESULT_FIELDS as readonly string[]).includes(name);
  }
  // A judge that chooses among a look's hosts is asked once and has no answers of its own.
  if (type === "agent.judge" && (name === "choices" || name === "votes")) return choosesHost(config);
  if (type === "agent.judge" && name === "undecided") return choosesHost(config) || !asksSeveral(config);
  // How near counts as close says nothing where close does not count.
  if (type === "session.look" && name === "closePct") return !unclearCounted(config).includes("close");
  // It runs where the step it goes on with ran, and a job of the host has a time limit of its own.
  if (type === "agent.run" && RESUME_PLACES.includes(name)) return config.resume !== undefined;
  if (type === "host.exec" && name === "execTimeoutMs") return config.detached === true;
  if (type === "host.exec" && name === "timeLimitMinutes") return config.detached !== true;
  // `skip` chooses an issue to take, and a find that only looks takes none; "lately" is asked only of such a look.
  // A list of repositories stands in place of the one.
  if (type === "issue.find" && name === "project") return config.projects !== undefined;
  if (type === "issue.find" && (name === "skip" || name === "reopen")) return findOnlyLooks(config);
  if (type === "issue.find" && (name === "recentMinutes" || name === "count")) return !findOnlyLooks(config);
  // Asking what is new reads no comment, and the definition is refused with both.
  if (type === "issue.find" && (name === "lastCommentBy" || name === "quietMinutes" || name === "state")) return config.recentMinutes !== undefined;
  // Where an issue is saved to means nothing to a node that does not save, and a host that is named is the whole answer.
  if (type === "issue.get" && (name === "session" || name === "hostId") && config.save === undefined) return true;
  if (type === "issue.get" && name === "session" && config.hostId !== undefined) return true;
  return type === "trigger.event" && name === "program" && !eventNamesProgram(config.event);
}

/** Fields drawn before another one of the spec's: a choice that says what the fields after it are about. */
const LEADS: Readonly<Record<string, Readonly<Record<string, string>>>> = { "session.pick": { ai: "program" }, "issue.find": { projects: "project", order: "state", reopen: "peek", count: "recentMinutes" }, "agent.judge": { choicesFrom: "choices" }, "session.look": { unclearWhen: "closePct" }, "agent.run": { resume: "session" }, "host.exec": { detached: "execTimeoutMs" } };

function inOrder(type: string, names: readonly string[]): string[] {
  const order = [...names];
  for (const [name, before] of Object.entries(LEADS[type] ?? {})) {
    order.splice(order.indexOf(name), 1);
    order.splice(order.indexOf(before), 0, name);
  }
  return order;
}

/** The fields that take others away while they are set (`inapplicable`), and which. */
export const TAKES_AWAY: Readonly<Record<string, readonly string[]>> = { resume: RESUME_PLACES, detached: ["execTimeoutMs"], choicesFrom: ANSWER_FIELDS, want: ["open", "closeLeftAfterHours", "ai"], ai: ["program", "model", "effort", "command"], open: ["closeLeftAfterHours"], projects: ["project"] };

/**
 * Whether a field that another one has taken away is written all the same, by a definition made elsewhere: shown, it can
 * be emptied. Hidden, it would refuse every save with nothing to see.
 */
function heldAnyway(name: string, config: Record<string, unknown>): boolean {
  return config[name] !== undefined && Object.entries(TAKES_AWAY).some(([taker, taken]) => config[taker] !== undefined && taken.includes(name));
}

/** Whether a connection of this kind has no such thing as the field asks for: Jira does not say who is a member of an organization, and the run is refused. */
function unknownTo(kind: HttpConnectionKind | undefined, type: string, name: string): boolean {
  return kind === "jira" && type === "issue.find" && name === "fromMembers";
}

/**
 * An answer's grants as typed: names separated by commas or spaces, in lower case. A name the
 * contract refuses is kept, so the parser names it under the answers.
 */
export function grantsOf(text: string): string[] {
  return text.split(/[\s,]+/).map((name) => name.trim().toLowerCase()).filter((name) => name.length > 0);
}

/**
 * What an optional choice means when it is left out, where that is one of its own values. The editor
 * shows that value as chosen, offers no separate "unset", and writes nothing for it.
 */
export const CHOICE_DEFAULTS: Readonly<Record<string, string>> = { waitBackground: WAIT_BACKGROUND_DEFAULT, order: "listed", offered: "available" };

/** That value for one step's field. None where its field of that name does not have it: the `order` of `issue.find` is another choice. */
export function choiceDefault({ name, field }: Pick<FieldSpec, "name" | "field">): string | undefined {
  const value = CHOICE_DEFAULTS[name];
  return value !== undefined && field.values?.includes(value) ? value : undefined;
}

/** What the editor writes for a choice: nothing where the value is what leaving it out means. */
export function choiceWritten(name: string, value: string): string | undefined {
  return Object.hasOwn(CHOICE_DEFAULTS, name) && CHOICE_DEFAULTS[name] === value ? undefined : value;
}

/**
 * The fields a node type's form shows, in the spec's order, given what the node is set to. `connection`: the kind of the
 * connection it names, where the page knows it. A field that connection does not know is not offered, except where a
 * definition made elsewhere has it switched on: hidden, it would fail every run with nothing to switch off.
 */
export function nodeFields(type: string, config: Record<string, unknown> = {}, connection?: HttpConnectionKind): FieldSpec[] {
  if (type === "block.call") return [{ name: "session", widget: "session", field: { kind: "sessionRef" } }];
  const spec = WORKFLOW_NODE_TYPES[type];
  if (!spec) return [];
  const apart = [...(DERIVED_FIELDS[type] ?? []), ...(DRAWN_WITH[type] ?? [])];
  return inOrder(type, Object.keys(spec.fields))
    .filter((name) => !apart.includes(name) && (!inapplicable(type, name, config) || heldAnyway(name, config)) && (!unknownTo(connection, type, name) || config[name] === true))
    .flatMap((name) => {
      const field = spec.fields[name];
      return field ? [{ name, field, widget: widgetOf(type, name, field) }] : [];
    });
}

/**
 * A config after one field changes, with the fields that change makes meaningless
 * removed: a hidden field the parser would still refuse is a problem nobody can see.
 * `connection`: when the change names another connection, that one's kind, which may not know a field either.
 */
export function configWith(type: string, config: Record<string, unknown>, name: string, value: unknown, connection?: HttpConnectionKind): Record<string, unknown> {
  // ⚠ The one list whose empty form says something: no reason counts. Left out, every one does.
  let next = type === "session.look" && name === "unclearWhen" && value !== undefined ? { ...config, unclearWhen: value } : withField(config, name, value);
  const meaningless = (other: string): boolean => other !== name && ((inapplicable(type, other, next) && (TAKES_AWAY[name] !== undefined || !heldAnyway(other, next))) || (name === "connection" && unknownTo(connection, type, other)));
  // Until none is left: one that goes can be what another one was about (the account an AI is held on).
  for (let gone = Object.keys(next).find(meaningless); gone !== undefined; gone = Object.keys(next).find(meaningless)) next = withField(next, gone, undefined);
  if (type === "agent.judge" && name === "votes" && !asksSeveral(next)) next = withField(next, "choices", choicesForOneAnswer(next.choices));
  return next;
}

/**
 * A config that no longer has such a field, with what the field had taken away as `before` held it: a person who only
 * looked has not lost the host and the folder. The keys stand as they stood, so that the draft is what was saved.
 */
export function configBack(config: Record<string, unknown>, before: Record<string, unknown> | undefined, taken: readonly string[]): Record<string, unknown> {
  if (!before) return config;
  const all = { ...Object.fromEntries(taken.filter((name) => before[name] !== undefined).map((name) => [name, before[name]])), ...config };
  return Object.fromEntries([...new Set([...Object.keys(before), ...Object.keys(config)])].filter((name) => Object.hasOwn(all, name)).map((name) => [name, all[name]]));
}

/**
 * A config with a field that takes others away unset again, and those back. ⚠ THEY COME BACK FIRST: what goes by one of them
 * (an account is held for a program) would otherwise be dropped as meaningless a moment before it is not.
 */
export function configUntaken(type: string, config: Record<string, unknown>, name: string, before: Record<string, unknown> | undefined): Record<string, unknown> {
  return configWith(type, configBack(withField(config, name, undefined), before, TAKES_AWAY[name] ?? []), name, undefined);
}

export interface ScopedHost {
  id: string;
  label: string;
  tags: readonly string[];
  aiPrograms?: unknown;
  /** As the host's agent names it; absent where it never said. */
  os?: string | null;
}

/** Where no `sh` script of a template runs. */
export const runsWindows = (host: ScopedHost): boolean => (host.os ?? "").toLowerCase().startsWith("windows");

export interface ProgramChoices {
  programs: string[];
  /** No host in scope has reported its CLIs, so `programs` is every known one. */
  unknown: boolean;
}

/** The pick a node's session comes from: itself for a pick, else the one it works on. */
function pickConfig(definition: WorkflowDefinition, node: WorkflowNode): Record<string, unknown> {
  if (node.type === "session.pick") return node.config;
  const pickId = sessionNodeOf(definition, node);
  return definition.nodes.find((candidate) => candidate.id === pickId)?.config ?? {};
}

/**
 * The AI CLIs a node may name: those the hosts it can land on reported installed.
 *
 * The hosts are the ones `session.pick` looks at (`hostInWorkflowScope`, the engine's
 * rule). Hosts whose agent never said are not counted as "none installed" — but when NO
 * host in scope has said, the form falls back to every profile the agent knows and says
 * so, rather than offering nothing on a fleet whose agents predate the report.
 */
export function programChoices(hosts: readonly ScopedHost[], definition: WorkflowDefinition, node: WorkflowNode, known: readonly string[] = AI_PROGRAM_IDS): ProgramChoices {
  const config = pickConfig(definition, node);
  const reported = hosts
    .filter((host) => hostInWorkflowScope(host, definition.hostScope, config))
    .map((host) => installedPrograms(host.aiPrograms))
    .filter((programs): programs is string[] => programs !== null);
  if (reported.length === 0) return { programs: [...known], unknown: true };
  const union = new Set(reported.flat());
  const ordered = [...known.filter((id) => union.has(id)), ...[...union].filter((id) => !known.includes(id)).sort()];
  return { programs: ordered, unknown: false };
}

/**
 * The `session.pick` nodes that run before `node`, which its `session` may name. No pick runs in
 * a clean-up, so a clean-up step names one of the run's (the parser holds it to that).
 */
export function sessionChoices(definition: WorkflowDefinition, node: WorkflowNode): string[] {
  const cleanup = cleanupNodeIds(definition);
  const before = cleanup.has(node.id) ? null : ancestorsOf(definition, node.id);
  return definition.nodes
    .filter((candidate) => candidate.type === "session.pick" && (before ? before.has(candidate.id) : !cleanup.has(candidate.id)))
    .map((candidate) => candidate.id);
}

/**
 * The steps a `session.check` may count from: the ones before it that start, prompt, answer or
 * give a task to the session it checks. The parser holds `since` to the same rule (`CHECK_SINCE_INVALID`).
 */
export function sinceChoices(definition: WorkflowDefinition, node: WorkflowNode): string[] {
  const before = ancestorsOf(definition, node.id);
  const session = sessionNodeOf(definition, node);
  return definition.nodes
    .filter((candidate) => (CHECK_SINCE_TYPES as readonly string[]).includes(candidate.type) && before.has(candidate.id))
    .filter((candidate) => session === null || sessionNodeOf(definition, candidate) === session)
    .map((candidate) => candidate.id);
}

/**
 * A step an `agent.run` might go on with, and what there is to know of it: it does not run before, so it cannot be chosen
 * (`later`); or there is a way here past it, and a run that takes it finds no conversation (`maybe`).
 */
export interface EarlierRun {
  id: string;
  about: "later" | "maybe" | null;
}

/** Whether a way leads from the trigger to `node` past `earlier`: with the lines that leave it cut, the trigger still comes before. */
function waysPast(definition: WorkflowDefinition, earlier: WorkflowNode, node: Pick<WorkflowNode, "id" | "group">): boolean {
  const trigger = triggerOf(definition);
  // A repeat group always starts its first step: from outside, past that one means past the group.
  const first = earlier.group !== undefined && earlier.group !== node.group && repeatBody(definition, earlier.group).entry === earlier.id;
  const cut = first ? earlier.group : earlier.id;
  return trigger !== null && ancestorsOf({ ...definition, edges: effectiveEdges(definition).filter((edge) => edge.from !== cut) }, node.id).has(trigger.id);
}

/** The other steps that run Claude, those that can come before it first. A save holds `resume` to the same rule (`AGENT_RUN_RESUME_INVALID`). */
export function resumeChoices(definition: WorkflowDefinition, node: Pick<WorkflowNode, "id" | "group">): EarlierRun[] {
  const before = ancestorsOf(definition, node.id);
  const runs = definition.nodes
    .filter((candidate) => candidate.type === "agent.run" && candidate.id !== node.id)
    .map((candidate): EarlierRun => ({ id: candidate.id, about: !before.has(candidate.id) ? "later" : waysPast(definition, candidate, node) ? "maybe" : null }));
  return [...runs.filter((run) => run.about !== "later"), ...runs.filter((run) => run.about === "later")];
}

/** A check's rules as the form edits them: records, in order. */
export function checkRulesOf(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value) ? value.map((rule) => record(rule)) : [];
}

/** A new rule: a shell command that ran and succeeded, under the first `ruleN` id not taken. */
export function newCheckRule(rules: readonly Record<string, unknown>[]): Record<string, unknown> {
  const taken = new Set(rules.map((rule) => rule.id));
  let n = rules.length + 1;
  while (taken.has(`rule${n}`)) n++;
  return { id: `rule${n}`, kind: "ran", tool: CHECK_SHELL_TOOL };
}

/**
 * A rule with one field changed. Changing its kind or its git test drops the fields the new
 * shape does not read (a hidden field the parser refuses is a problem nobody can see) and gives
 * the new shape its first answer: the shell tool for a call rule, a clean tree for a git rule.
 * An empty value removes the field.
 */
export function ruleWith(rule: Record<string, unknown>, name: string, value: unknown): Record<string, unknown> {
  let next = withField(rule, name, value);
  if (name === "kind") {
    if ((value === "ran" || value === "didNot") && next.tool === undefined) next = { ...next, tool: CHECK_SHELL_TOOL };
    if (value === "git" && next.test === undefined) next = { ...next, test: "clean" };
  }
  if (name === "tool") next = withField(next, value === CHECK_SHELL_TOOL ? "input" : "command", undefined);
  const allowed = checkRuleFields(next.kind, next.test);
  for (const key of Object.keys(next)) if (!allowed.includes(key)) delete next[key];
  return next;
}

/** A rule's conditions on the tool's input as the form edits them, in order. */
export function ruleInputsOf(rule: Record<string, unknown>): Record<string, unknown>[] {
  return Array.isArray(rule.input) ? rule.input.map((condition) => record(condition)) : [];
}

/** A rule with one part of condition `index` changed; an empty one is absent, so the save says it is required. */
export function ruleWithInput(rule: Record<string, unknown>, index: number, name: "field" | "pattern", value: string): Record<string, unknown> {
  return ruleWith(rule, "input", ruleInputsOf(rule).map((condition, at) => (at === index ? withField(condition, name, value) : condition)));
}

/** Whether a rule's form draws its input conditions: a call rule whose tool is named and is not the shell. */
export function ruleTakesInput(rule: Record<string, unknown>): boolean {
  return checkRuleFields(rule.kind, rule.test).includes("input") && rule.tool !== CHECK_SHELL_TOOL;
}

/** The problems the parser filed under rule `index` of a check, by the rule's field (`null` for the rule itself). */
export function ruleIssues(issues: readonly Pick<WorkflowIssue, "code" | "path">[], index: number): Array<{ field: string | null; code: string }> {
  const at = `.config.rules[${index}]`;
  return issues.flatMap((issue) => {
    const start = issue.path.indexOf(at);
    if (start < 0) return [];
    const rest = issue.path.slice(start + at.length);
    return [{ field: rest === "" ? null : rest.slice(1), code: issue.code }];
  });
}

/**
 * The problems of rule `index` that sit on a field its form draws no box for: a field an import
 * brought that the rule's kind does not read, a command on a tool other than the shell, or input
 * conditions on the shell. The form says them under the rule, or the save is refused with nothing on screen to say why.
 */
export function strayRuleIssues(issues: readonly Pick<WorkflowIssue, "code" | "path">[], index: number, rule: Record<string, unknown>): Array<{ field: string | null; code: string }> {
  const boxes = checkRuleFields(rule.kind, rule.test).filter((field) => (field === "command" ? rule.tool === CHECK_SHELL_TOOL : field !== "input" || ruleTakesInput(rule)));
  // A condition's problem (`input[0].pattern`) is drawn with the conditions.
  return ruleIssues(issues, index).filter((issue) => issue.field !== null && !boxes.includes(issue.field.replace(/\[.*$/, "")));
}

/** Whether an issue is about a check's rule list as a whole, not one of its rules. */
export function isRuleListIssue(issue: Pick<WorkflowIssue, "path">): boolean {
  return /\.config\.rules$/.test(issue.path);
}

/** One rule's verdict as the run page says it: the rule's id, whether it passed and one sentence. */
export interface CheckLine {
  id: string;
  passed: boolean;
  text: string;
}

/**
 * The sentences a check's step says, one per verdict, in the reader's language. The words come
 * from the rule as the author wrote it and the counts the host sent; the host sends nothing else.
 */
export function checkLines(config: Record<string, unknown>, output: Record<string, unknown> | null, copy: Copy): CheckLine[] {
  const verdicts = Array.isArray(output?.verdicts) ? (output.verdicts as CheckVerdict[]) : [];
  const rules = checkRulesOf(config.rules) as unknown as SessionCheckRule[];
  const sentences = copy.check.sentences as Record<string, string>;
  return verdicts.map((verdict) => {
    const { key, values } = checkSentence(rules.find((rule) => rule.id === verdict.id), verdict);
    return { id: verdict.id, passed: verdict.passed, text: fmt(sentences[key] ?? "", values) };
  });
}

/** A config with `name` set, or removed when the value is empty — absent is how "unset" is written. */
export function withField(config: Record<string, unknown>, name: string, value: unknown): Record<string, unknown> {
  const next = { ...config };
  const empty = value === undefined || value === "" || (Array.isArray(value) && value.length === 0);
  if (empty) delete next[name];
  else next[name] = value;
  return next;
}

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

/**
 * The languages an approval's translation boxes are shown for: the app's own, then any other
 * the approval was already written in (from an import or MCP), so nothing written is hidden.
 */
export function approvalLanguages(config: Record<string, unknown>, appLocales: readonly string[]): string[] {
  const languages = new Set(appLocales.map((locale) => workflowLanguage(locale)).filter(Boolean));
  for (const language of Object.keys(record(config.localized))) languages.add(language);
  for (const option of Array.isArray(config.options) ? config.options : []) {
    for (const language of Object.keys(record(record(option).labels))) languages.add(language);
  }
  for (const fact of Array.isArray(config.facts) ? config.facts : []) {
    for (const language of Object.keys(record(record(fact).labels))) languages.add(language);
  }
  return [...languages];
}

/** Which translated words a box holds: the approval's title or message, one option's label, or one fact's label (by its place). */
export type TranslationPart = { kind: "words"; name: "title" | "message" } | { kind: "option"; id: string } | { kind: "fact"; index: number };

/** What a translation box shows for `language`: empty when the author wrote nothing for it. */
export function translationOf(config: Record<string, unknown>, language: string, part: TranslationPart): string {
  if (part.kind === "words") {
    const text = record(record(config.localized)[language])[part.name];
    return typeof text === "string" ? text : "";
  }
  if (part.kind === "fact") {
    const fact = (Array.isArray(config.facts) ? config.facts : [])[part.index];
    const label = record(record(fact).labels)[language];
    return typeof label === "string" ? label : "";
  }
  const option = (Array.isArray(config.options) ? config.options : []).find((candidate) => record(candidate).id === part.id);
  const label = record(record(option).labels)[language];
  return typeof label === "string" ? label : "";
}

/**
 * A config with one translated word set. An empty box removes the word, and with the last word
 * of a language its entry, so a cleared box falls back to the words above instead of saving "".
 */
export function withTranslation(config: Record<string, unknown>, language: string, part: TranslationPart, value: string): Record<string, unknown> {
  const text = value.length > 0 ? value : undefined;
  if (part.kind === "words") {
    const localized = { ...record(config.localized) };
    const words = { ...record(localized[language]), [part.name]: text };
    if (text === undefined) delete words[part.name];
    if (Object.keys(words).length > 0) localized[language] = words;
    else delete localized[language];
    return withField(config, "localized", Object.keys(localized).length > 0 ? localized : undefined);
  }
  if (part.kind === "fact") {
    const facts = (Array.isArray(config.facts) ? config.facts : []).map((fact, at) => {
      if (at !== part.index) return fact;
      const current = record(fact);
      const labels = { ...record(current.labels), [language]: text };
      if (text === undefined) delete labels[language];
      const rest = { ...current };
      delete rest.labels;
      return Object.keys(labels).length > 0 ? { ...rest, labels } : rest;
    });
    return withField(config, "facts", facts);
  }
  const options = (Array.isArray(config.options) ? config.options : []).map((option) => {
    const current = record(option);
    if (current.id !== part.id) return option;
    const labels = { ...record(current.labels), [language]: text };
    if (text === undefined) delete labels[language];
    const rest = { ...current };
    delete rest.labels;
    return Object.keys(labels).length > 0 ? { ...rest, labels } : rest;
  });
  return withField(config, "options", options);
}

/** One item per line; blank lines dropped. */
export function linesOf(text: string): string[] {
  return text.split("\n").map((line) => line.trim()).filter((line) => line.length > 0);
}

/**
 * A choice as typed: one number, or one per question separated by commas. One number is
 * stored as a number; text that is not all whole numbers is kept as typed, so the parser
 * names the field instead of the form dropping it.
 */
export function choicesOf(text: string): unknown {
  const parts = text.split(",").map((part) => part.trim()).filter((part) => part.length > 0);
  if (parts.length === 0) return undefined;
  if (!parts.every((part) => /^[0-9]+$/.test(part))) return text;
  const numbers = parts.map(Number);
  return numbers.length === 1 ? numbers[0] : numbers;
}

/** A choice as the form shows it: `2`, or `1, 3`. */
export function choicesText(value: unknown): string {
  if (typeof value === "number") return String(value);
  if (Array.isArray(value)) return value.map(String).join(", ");
  return typeof value === "string" ? value : "";
}

export function tagsOf(text: string): string[] {
  return text.split(",").map((tag) => tag.trim()).filter((tag) => tag.length > 0);
}

/**
 * An answer's keys as typed: separated by commas, in lower case, so `Enter` is the `enter`
 * the agent presses. A name that is still not a key is kept, so the parser names it.
 */
export function answerKeysOf(text: string): string[] {
  return tagsOf(text).map((key) => key.toLowerCase());
}

/**
 * The keys an answer may press, for the hint under the field. The list is the protocol's
 * own, so a key the agent learns to press is offered here without a second copy; a run of
 * three or more consecutive digits reads as one range.
 */
export function answerKeyNames(keys: readonly string[] = DISPATCH_KEYS): string {
  const names: string[] = [];
  let digits: string[] = [];
  const flush = (): void => {
    names.push(...(digits.length > 2 ? [`${digits[0]}\u2013${digits.at(-1)}`] : digits));
    digits = [];
  };
  for (const key of keys) {
    const last = digits.at(-1);
    if (/^\d$/.test(key) && (last === undefined || Number(key) === Number(last) + 1)) {
      digits.push(key);
      continue;
    }
    flush();
    if (/^\d$/.test(key)) digits.push(key);
    else names.push(key);
  }
  flush();
  return names.join(", ");
}

type Copy = Messages["workflows"];

/** The constraint a field's spec states, for the hint under it. */
export function constraintText(field: WorkflowField, copy: Copy): string | null {
  if (field.kind === "number") return fmt(copy.sheet.constraintNumber, { min: field.min ?? 0, max: field.max ?? Number.MAX_SAFE_INTEGER });
  if (field.kind === "enum") return copy.sheet.constraintChoice;
  // A claim's issue key is 64 characters whatever its template's length: name the value's limit.
  const max = field.valueMax ?? field.maxLength;
  if ((field.kind === "string" || field.kind === "template") && max) return fmt(copy.sheet.constraintText, { max });
  return null;
}

/**
 * The modes the permission select offers after Ask first (`default`, its empty value): the CLI's own
 * settings (`cli`, no flag, so every program takes it), then the modes the program has arguments for.
 */
export function permissionChoices(program: { permissions: readonly string[] } | undefined, type = "agent.start"): string[] {
  // Planning first ends with a question, and nobody is there to answer one of an `agent.run`.
  // Leaving it out follows the CLI's settings there, so that is no choice of its own.
  if (type === "agent.run") return (program?.permissions ?? []).filter((mode) => (AGENT_RUN_PERMISSION_MODES as readonly string[]).includes(mode));
  return ["cli", ...(program?.permissions ?? [])];
}

/** The program whose settings a step's form offers: the one it names, or Claude Code, which an `agent.run` always runs. */
export function programIdOf(node: Pick<WorkflowNode, "type" | "config">): string {
  return node.type === "agent.run" ? "claude" : typeof node.config.program === "string" ? node.config.program : "";
}

/** Whether the host a step names cannot do it, as far as this page knows: a Windows host runs no job, neither Claude without a screen nor a command. */
export function hostCannot(type: string, host: ScopedHost | undefined, config: Record<string, unknown> = {}): boolean {
  return (type === "agent.run" || (type === "host.exec" && config.detached === true)) && (host?.os ?? "").toLowerCase().startsWith("windows");
}

/**
 * The line under the permission select. Following the CLI's settings says no flag goes with it; a
 * program with no mode says so; plan first with
 * bypass on offer says what its plan mode does not ask about (Claude Code's own start
 * notice), since "plan" reads as "changes nothing yet" and here it is not held back by
 * prompts; the mode that never asks says so; every other choice says what Ask first does not ask about.
 */
export function permissionHint(chosen: string, program: { label: string; permissions: readonly string[] } | undefined, copy: Copy): string {
  if (chosen === "cli") return copy.sheet.permissionCli;
  if (program && program.permissions.length === 0) return fmt(copy.sheet.permissionLimited, { program: program.label });
  if (chosen === "planBypass") return copy.sheet.permissionPlanBypass;
  if (chosen === "auto") return copy.sheet.permissionAuto;
  if (chosen === "bypass") return copy.sheet.permissionBypass;
  return copy.sheet.permissionLimits;
}

/**
 * An issue in the reader's language. The code decides the sentence; the field's own
 * constraint is added to a bare "not valid", since the code alone cannot say which bound
 * was crossed.
 */
export function issueText(issue: Pick<WorkflowIssue, "code" | "over">, copy: Copy, field?: WorkflowField): string {
  const sentences = copy.issues as Record<string, string>;
  const sentence = sentences[issue.code] ?? copy.issues.other;
  // How much is too much, in numbers: the parser counted it.
  if (issue.over) {
    const { count, limit } = issue.over;
    return fmt(sentence, { count: count.toLocaleString("en-US"), limit: limit.toLocaleString("en-US"), over: (count - limit).toLocaleString("en-US") });
  }
  if (sentence.includes("{over}")) return copy.issues.other;
  if (issue.code !== "FIELD_INVALID" || !field) return sentence;
  const constraint = constraintText(field, copy);
  return constraint ? `${sentence} ${constraint}` : sentence;
}

/** The key an issue says is not allowed, when it is about one item of an answer's keys. */
function badKeyOf(issue: Pick<WorkflowIssue, "code" | "path">, keys: unknown): string | undefined {
  if (issue.code !== "FIELD_INVALID" || !Array.isArray(keys)) return undefined;
  const index = /\.config\.keys\[(\d+)\]$/.exec(issue.path)?.[1];
  const key: unknown = index === undefined ? undefined : keys[Number(index)];
  return typeof key === "string" ? key : undefined;
}

/**
 * What a field's problems say, each sentence once. The parser checks an answer's keys one
 * by one and reports every key it refuses; the person is told the first of them by name,
 * once, instead of reading the same sentence for each.
 */
export function fieldMessages(issues: readonly Pick<WorkflowIssue, "code" | "path">[], node: Pick<WorkflowNode, "type" | "config">, name: string, copy: Copy): string[] {
  const field = WORKFLOW_NODE_TYPES[node.type]?.fields[name];
  // A check's rules carry their problems on the rule they name (`ruleIssues`); under the list, only the list's own.
  const own = issues.filter((issue) => issueField(issue) === name && (node.type !== "session.check" || name !== "rules" || isRuleListIssue(issue)) && (node.type !== "host.exec" || name !== "outcomes" || isOutcomeListIssue(issue)) && (name !== "projects" || isProjectListIssue(issue)));
  const keys = node.type === "agent.answer" && name === "keys" ? node.config.keys : undefined;
  const messages: string[] = [];
  const say = (message: string): void => {
    if (!messages.includes(message)) messages.push(message);
  };
  const badKey = own.map((issue) => badKeyOf(issue, keys)).find((key) => key !== undefined);
  if (badKey !== undefined) say(fmt(copy.sheet.keyNotAllowed, { key: badKey }));
  for (const issue of own) if (badKeyOf(issue, keys) === undefined) say(issueText(issue, copy, field));
  // Said where it was caused too: the program's own line stands three fields above the order somebody has just chosen.
  if (node.type === "session.pick" && name === "order" && issues.some((issue) => issue.code === "PICK_PROGRAM_REQUIRED")) say(copy.sheet.orderNeedsProgram);
  return messages;
}

/** A field's label: the node type's own word for it where it means something else there, else the shared one. */
export function fieldLabel(type: string, name: string, copy: Copy): string {
  const own = (copy.typeFields as Record<string, Record<string, string> | undefined>)[type]?.[name];
  return own ?? (copy.fields as Record<string, string>)[name] ?? name;
}

/** The editable defaults for a new approval, judge or task in the editor's language. */
export function newNodeWords({ sheet, templates }: Copy, locale: string): NodeWords {
  return {
    approve: sheet.defaultApprove,
    reject: sheet.defaultReject,
    yes: sheet.defaultJudgeYes,
    no: sheet.defaultJudgeNo,
    taskNudge: sheet.defaultTaskNudge,
    taskOutcomes: {
      done: labelsIn(locale, templates.issueEndToEnd.outcomeDone),
      blocked: labelsIn(locale, templates.issueEndToEnd.outcomeBlocked),
    },
  };
}

/** A node's title on the graph and in the sheet: its own name, or its type's label. */
export function nodeTitle(node: Pick<WorkflowNode, "type" | "name">, copy: Copy): string {
  if (node.name) return node.name;
  const label = (copy.nodeTypes as Record<string, { label: string } | undefined>)[node.type]?.label;
  return label ?? node.type;
}

export function typeLabel(type: string, copy: Copy): string {
  return (copy.nodeTypes as Record<string, { label: string } | undefined>)[type]?.label ?? type;
}

export function conditionLabel(when: string, copy: Copy): string {
  return (copy.conditions as Record<string, string>)[when] ?? when;
}

/** The word a step of this type has for one of its branches, where the shared one is another step's: `clear` of a look is not `clear` of a claim. */
function ownConditionLabel(type: string, when: string, copy: Copy): string | null {
  return (copy.typeConditions as Record<string, Record<string, string> | undefined>)[type]?.[when] ?? null;
}

/** A step an edge leaves; a repeat group's `id` finds the steps inside it. */
type EdgeSource = Pick<WorkflowNode, "type" | "config"> & { id?: string };

/** Whether `node` ends with `branch` as one of its own named outcomes: a task's or a command's, which its author chose. */
function namesOutcome(node: Pick<WorkflowNode, "type" | "config">, branch: string): boolean {
  if (node.type === TASK_TYPE) return taskOutcomes(node.config).some((outcome) => outcome.name === branch);
  return node.type === "host.exec" && execOutcomeBranches(node.config).includes(branch);
}

/** What the author of `node` called its answer `branch`: an approval's option or a judge's choice. Null when it is none of its answers, or nobody named it. */
function answerLabel(node: Pick<WorkflowNode, "type" | "config">, branch: string, locale: string): string | null {
  const answers = node.type === "approval" ? node.config.options : node.type === "agent.judge" ? node.config.choices : null;
  if (!Array.isArray(answers) || branch === "success" || branch === "failure") return null;
  for (const answer of answers as unknown[]) {
    if (typeof answer !== "object" || answer === null || (answer as { id?: unknown }).id !== branch) continue;
    return approvalOptionLabel(answer, locale).trim() || null;
  }
  return null;
}

/**
 * A named outcome where `node` ends with it, as a reader of `locale` reads it. A task's or a command's own outcome reads as
 * its label in `locale`, else its name. A repeat group takes on an outcome a step inside it leaves unhandled
 * (`edgeConditions`), and reads as the label that step's author wrote; the first step inside with one wins. An answer an
 * approval or a judge inside gives is passed on and read the same way. Null when `branch` is none of these: an approval's
 * own answer, the conditions every step has, a group's own `done` and `exhausted`, or a group's outcome nobody inside
 * labelled in `locale` (it reads as before). Labels are only words: an edge, a default and
 * a trace still carry the name.
 */
export function outcomeBranchLabel(node: EdgeSource | undefined, branch: string, locale: string, graph?: Pick<WorkflowDefinition, "nodes">): string | null {
  if (!node) return null;
  if (namesOutcome(node, branch)) return outcomeNameLabel(node.config, branch, locale);
  if (node.type !== REPEAT_TYPE || node.id === undefined || !graph || edgeConditions(node).includes(branch)) return null;
  for (const inner of graph.nodes) {
    if (inner.group !== node.id) continue;
    const label = namesOutcome(inner, branch) ? outcomeNameLabel(inner.config, branch, locale) : answerLabel(inner, branch, locale);
    if (label !== null && label !== branch) return label;
  }
  return null;
}

/**
 * An edge's condition as its source names it. An approval's branches are its options, so
 * one reads as the option's own label in `locale` when its author wrote one (`done` was
 * drawn as `done`); a judge's branches are its choices, read the same way, and as the id
 * the model answers with when nobody labelled it. The conditions every node has
 * (`success`, `failure`) and the built-in branches read from the catalogue.
 */
export function edgeConditionLabel(source: EdgeSource | undefined, when: string, copy: Copy, locale = "", graph?: Pick<WorkflowDefinition, "nodes">): string {
  if (source?.type === "block.call" && !["done", "success", "failure"].includes(when)) return when;
  if (source?.type === "approval" && Array.isArray(source.config.options) && when !== "success" && when !== "failure") {
    for (const option of source.config.options as unknown[]) {
      if (typeof option !== "object" || option === null) continue;
      const { id, label } = option as { id?: unknown; label?: unknown };
      if (id === when && typeof label === "string" && label.trim().length > 0) return approvalOptionLabel(option, locale).trim();
    }
  }
  // A task's or a command's outcome is a name its author chose, and reads as that name (or its label in `locale`): `done` is not
  // a repeat group's "when done". A repeat group's edge for an outcome its steps pass on reads as the label too, given the graph.
  const outcome = outcomeBranchLabel(source, when, locale, graph);
  if (outcome !== null) return outcome;
  if (source?.type === "agent.judge" && Array.isArray(source.config.choices) && when !== "success" && when !== "failure") {
    const choice = (source.config.choices as unknown[]).find((candidate) => typeof candidate === "object" && candidate !== null && (candidate as { id?: unknown }).id === when);
    if (choice) return approvalOptionLabel(choice, locale).trim() || when;
  }
  if (!source) return conditionLabel(when, copy);
  // A repeat group passes on what a step inside ends with: the first one that does names it.
  const passed = source.type === REPEAT_TYPE && graph && !edgeConditions(source).includes(when) ? graph.nodes.find((inner) => inner.group === source.id && edgeConditions(inner).includes(when)) : undefined;
  return ownConditionLabel((passed ?? source).type, when, copy) ?? conditionLabel(when, copy);
}

/** A one-line summary of what a node will do, for its card, in `locale`'s words and the browser's time zone. */
export function nodeSummary(node: WorkflowNode, copy: Copy, locale = "en"): string {
  const config = node.config;
  const text = (value: unknown): string => (typeof value === "string" ? value : "");
  switch (node.type) {
    case "trigger.schedule":
      return scheduleSummary(config, copy.schedule, locale);
    case "session.pick": {
      const want = (copy.values.want as Record<string, string>)[text(config.want)] ?? "";
      // One that an earlier step answers is said by the names it may come to, never as a template.
      return [want, text(config.ai).includes("{{") ? (Array.isArray(config.aiFrom) ? config.aiFrom.map(text).join(", ") : "") : text(config.ai) || text(config.program)].filter(Boolean).join(" · ");
    }
    case "session.look":
      return text(config.pick);
    case "agent.start":
      return [text(config.program), text(config.model), valueLabel("effort", text(config.effort), copy)].filter(Boolean).join(" · ");
    case "agent.prompt":
    case TASK_TYPE:
      return text(config.text).replace(/\s+/g, " ");
    case "agent.answer":
      return [choicesText(config.choice) ? `#${choicesText(config.choice)}` : answerKeys(config).join(" "), text(config.text).replace(/\s+/g, " ")].filter(Boolean).join(" · ");
    case "agent.stop":
      return config.interrupt === true ? copy.stopRun.summaryInterrupt : copy.stopRun.summaryWait;
    case "host.exec":
      return [text(config.command), ...(Array.isArray(config.args) ? config.args.map(String) : [])].join(" ");
    case "agent.judge":
    case "agent.run":
      return text(config.prompt).replace(/\s+/g, " ");
    case "session.check":
      // The rules by id: what the author named them is what they mean to the author.
      return checkRulesOf(config.rules).map((rule) => text(rule.id)).filter(Boolean).join(", ");
    case "approval":
      // The title in the reader's language, as the card asks it.
      return approvalWords(config, locale).title ?? "";
    case "notify":
      return text(config.title);
    case "handoff":
      // The message in the reader's language, as the run page shows it.
      return handoffMessage(config, locale).replace(/\s+/g, " ");
    case "condition": {
      const op = (copy.values.op as Record<string, string>)[text(config.op)] ?? text(config.op);
      return [text(config.left), op, text(config.right)].filter(Boolean).join(" ");
    }
    case "delay":
      return typeof config.ms === "number" ? fmt(copy.elapsed.seconds, { s: Math.round(config.ms / 1000) }) : "";
    case "trigger.event": {
      const sentence = (copy.eventSummary as Record<string, string>)[text(config.event)] ?? "";
      const severity = config.minSeverity === "warning" || config.minSeverity === "critical" ? (copy.values.minSeverity as Record<string, string>)[config.minSeverity] : "";
      return [sentence, text(config.program), severity].filter(Boolean).join(" · ");
    }
    case "http.request":
      return [text(config.method), `${text(config.connection)}${text(config.path)}`].filter(Boolean).join(" ");
    case "issue.find":
      return [config.count === true ? copy.fields.count : findOnlyLooks(config) ? copy.sheet.findLooks : "", text(config.connection), lookedAtSummary(config, copy), labelList(config.labels)].filter(Boolean).join(" · ");
    case "subject.set":
      return Object.keys(record(config.values)).join(", ");
    case "issue.move":
      return [text(config.connection), text(config.to), assigneeSummary(text(config.assignee), copy)].filter(Boolean).join(" · ");
    case "issue.get":
      return [text(config.connection), text(config.issue)].filter(Boolean).join(" · ");
    case "issue.update":
      return [labelList(config.addLabels, "+"), labelList(config.removeLabels, "−"), assigneeSummary(text(config.assignee), copy), text(config.status) ? `→ ${text(config.status)}` : ""].filter(Boolean).join(" ");
    case "claim.set":
      return [text(config.repo), text(config.issue), (copy.values.stage as Record<string, string>)[text(config.stage)] ?? ""].filter(Boolean).join(" · ");
    case "claim.check":
      return [text(config.repo), labelList(config.paths)].filter(Boolean).join(" · ");
    case "claim.release":
      return text(config.repo);
    case "session.tag":
      return labelList(config.tags);
    default:
      return "";
  }
}

/** Labels as a node's card shows them: `+done −working`. */
function labelList(value: unknown, mark = ""): string {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string").map((label) => `${mark}${label}`).join(" ") : "";
}

/** The palette's groups, by what a node acts on; the clean-up's entry is a group of its own. */
export function paletteGroup(type: string): "triggers" | "session" | "agent" | "host" | "issues" | "claims" | "flow" | "cleanup" {
  if (type.startsWith("trigger.")) return "triggers";
  if (type === CLEANUP_ENTRY_TYPE) return "cleanup";
  if (type.startsWith("issue.") || type === "subject.set") return "issues";
  if (type.startsWith("claim.")) return "claims";
  if (type.startsWith("agent.")) return "agent";
  if (type === "session.look" || type === "session.pick" || type === "session.screen" || type === "session.check" || type === "session.tag" || type === "lease.release") return "session";
  if (type === "host.exec") return "host";
  return "flow";
}

/** A node's `skip` block as the form draws it; null when the node has none (it looks at every issue). */
export interface SkipForm {
  held: string;
  remember?: "always";
  maxAttempts?: number;
  cooldownMinutes?: number;
  countStatuses?: string[];
  resetOnChange?: boolean;
  createdBefore?: string;
}

/** ⚠ A KEY LEFT OUT HERE IS LOST: the form writes the block back from this, so one a tool set goes with the next edit by hand. */
export function skipOf(value: unknown): SkipForm | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const block = value as Record<string, unknown>;
  return {
    held: typeof block.held === "string" ? block.held : "off",
    ...(block.remember === "always" ? { remember: block.remember } : {}),
    ...(typeof block.maxAttempts === "number" ? { maxAttempts: block.maxAttempts } : {}),
    ...(typeof block.cooldownMinutes === "number" ? { cooldownMinutes: block.cooldownMinutes } : {}),
    ...(Array.isArray(block.countStatuses) ? { countStatuses: block.countStatuses.filter((status): status is string => typeof status === "string") } : {}),
    ...(typeof block.resetOnChange === "boolean" ? { resetOnChange: block.resetOnChange } : {}),
    ...(typeof block.createdBefore === "string" ? { createdBefore: block.createdBefore } : {}),
  };
}

/** A node's `save` block as the form draws it, or null when the node does not save. */
export function saveOf(value: unknown): { folder?: string; attachments: boolean; maxFileMiB?: number; maxFiles?: number; keep?: string } | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const block = value as Record<string, unknown>;
  return {
    ...(typeof block.folder === "string" ? { folder: block.folder } : {}),
    attachments: block.attachments === true,
    ...(typeof block.maxFileMiB === "number" ? { maxFileMiB: block.maxFileMiB } : {}),
    ...(typeof block.maxFiles === "number" ? { maxFiles: block.maxFiles } : {}),
    ...(typeof block.keep === "string" ? { keep: block.keep } : {}),
  };
}

/** The block with one setting changed, an empty box or a switch that is off taken out (absent is the default). */
export function withSave(block: NonNullable<ReturnType<typeof saveOf>>, key: "folder" | "attachments" | "maxFileMiB" | "maxFiles" | "keep", value: string | number | boolean | undefined): Record<string, unknown> {
  const { [key]: _removed, ...rest } = block;
  return value === undefined || value === "" || value === false ? rest : { ...rest, [key]: value };
}

/**
 * The block with one number set, or taken out when the box is empty (an empty box is "no limit", not zero). The settings
 * about what counts as a try go with the limit they are about: without it the definition is refused.
 */
export function withSkip(rule: SkipForm, key: "maxAttempts" | "cooldownMinutes", value: number | undefined): Record<string, unknown> {
  const { [key]: _removed, ...rest } = rule;
  if (value !== undefined) return { ...rest, [key]: value };
  if (key !== "maxAttempts") return rest;
  const { countStatuses: _count, resetOnChange: _reset, ...limitless } = rest as SkipForm;
  return { ...limitless };
}

/** A node's `questions` block as the form draws it, or null when a person answers what the CLI asks. */
export function questionsOf(value: unknown): { rules: string; max: number | undefined; personMinutes: number | undefined } | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const block = value as Record<string, unknown>;
  if (block.by !== "ai") return null;
  return {
    rules: typeof block.rules === "string" ? block.rules : "",
    max: typeof block.max === "number" ? block.max : undefined,
    personMinutes: typeof block.personMinutes === "number" ? block.personMinutes : undefined,
  };
}

/** The `questions` value for a choice of who answers: the AI starts from the defaults, and a person is no block at all. */
export function questionsFor(by: "ai" | "person", current: unknown): Record<string, unknown> | undefined {
  if (by === "person") return undefined;
  return questionsOf(current) ? (current as Record<string, unknown>) : { ...QUESTIONS_NEW };
}

/** The block with the rules changed; an empty box takes them out (absent means the task's purpose alone). */
export function withQuestionsRules(block: Record<string, unknown>, rules: string): Record<string, unknown> {
  const { rules: _removed, ...rest } = block;
  return rules.trim() === "" ? rest : { ...rest, rules };
}

/**
 * The block with the minutes a question handed to a person stays open changed: a number is held to
 * QUESTIONS_PERSON_MINUTES (1..1440), an empty box takes it out (open until the step's own time limit).
 */
export function withQuestionsPersonMinutes(block: Record<string, unknown>, minutes: number | undefined): Record<string, unknown> {
  const { personMinutes: _removed, ...rest } = block;
  if (minutes === undefined || !Number.isFinite(minutes)) return rest;
  return { ...rest, personMinutes: Math.min(QUESTIONS_PERSON_MINUTES.max, Math.max(QUESTIONS_PERSON_MINUTES.min, Math.round(minutes))) };
}

/** The block with the most judge calls changed: a number is held to QUESTIONS_MAX (1..200), an empty box takes it out (the default). */
export function withQuestionsMax(block: Record<string, unknown>, max: number | undefined): Record<string, unknown> {
  const { max: _removed, ...rest } = block;
  if (max === undefined || !Number.isFinite(max)) return rest;
  return { ...rest, max: Math.min(QUESTIONS_MAX.max, Math.max(QUESTIONS_MAX.min, Math.round(max))) };
}
