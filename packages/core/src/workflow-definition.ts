/**
 * `pdmux.workflow/v1`: a workflow is data — nodes, edges and their settings — never code.
 *
 * ⚠ ONE VALIDATOR FOR THE SERVER AND THE EDITOR. The API refuses a definition this file
 * refuses, and the canvas draws the same issues on the same nodes; a second copy of these
 * rules in a form component is how a workflow saves in one place and fails to run in the
 * other. Every issue names the node or edge it belongs to so a screen can point at it.
 *
 * ⚠ UNKNOWN FIELDS ARE REFUSED, NOT DROPPED. An import from a newer pdmux that carries a
 * field this one does not know must say so: silently dropping `allowBypass: false` or an
 * edge condition changes what the workflow does.
 */
import { compileBlocks, EXPANDED_WORKFLOW_LIMITS, type WorkflowBlock } from './workflow-blocks.js';
import { WAIT_BACKGROUND } from './background-work.js';
import { JUDGE_VOTES_MAX } from './judge-votes.js';
import { JUDGE_HOST_BRANCH, LOOK_BRANCHES, LOOK_CLOSE_PCT, LOOK_UNCLEAR, openIssues, PICK_CLOSE_LEFT_HOURS, PICK_PREFER_MAX } from './workflow-host-choice.js';
import { QUESTIONS_RULES_MAX, questionsProblems } from './workflow-questions.js';
import {
	ISSUE_ASSIGNEE_PATTERN,
	ISSUE_AUTHOR_PATTERN,
	ISSUE_COMMENT_MAX,
	ISSUE_FIND_ORDERS,
	ISSUE_LAST_COMMENT_BY,
	ISSUE_QUIET_MINUTES,
	ISSUE_GET_LIMITS,
	ISSUE_SAVE_KEEPS,
	ISSUE_SAVE_LIMITS,
	ISSUE_LABEL_LIMITS,
	ISSUE_LABEL_PATTERN,
	ISSUE_LABEL_TEMPLATE_PATTERN,
	ISSUE_PROJECT_PATTERN,
	ISSUE_SKIP_HELD,
	ISSUE_RECENT_MINUTES,
	ISSUE_SKIP_LIMITS,
	ISSUE_STATUS_TEMPLATE_PATTERN,
} from './issue-tracker.js';
import { issueFindProblems } from './issue-find.js';
import { scheduleFillProblems } from './schedule-fill.js';
import { ISSUE_PROJECT_LIMITS, issueProjectsProblems } from './issue-projects.js';
import { ISSUE_SKIP_CHECKED_KEYS, issueSkipProblems } from './issue-skip.js';
import { CHECK_LIMITS, SESSION_CHECK_BRANCHES, checkRuleFields, checkRuleProblems, ruleLooksAtRun, ruleReadsRecord } from './session-check.js';
import { ISSUE_STATE_LIMITS, issueStateNames, parseWorkflowIssues, stateFilterProblems, stateValueEntries, stateValuesProblems, type WorkflowIssueRules } from './issue-state.js';
import { checkStageSettings, ISSUE_STAGE_ID } from './issue-stages.js';
import { RUN_TAG_LIMITS } from './run-tags.js';
import { CLAIM_LIMITS, CLAIM_STAGES, claimNameProblem, claimPathProblem, claimPathsProblem, claimRepoProblem } from './work-claims.js';
import {
	EXEC_BUILT_IN_BRANCHES,
	EXEC_EXIT_CODES_MAX,
	EXEC_EXIT_MAX,
	EXEC_OUTCOME_NAME_PATTERN,
	EXEC_OUTCOMES_MAX,
	EXEC_VALUE_NAME_PATTERN,
	EXEC_VALUE_TEMPLATE_MAX,
	EXEC_VALUES_MAX,
	execOutcomeBranches,
	execPatternIssue,
} from './workflow-exec.js';
import { readExecPending, type ExecPending } from './workflow-exec-pending.js';
import { APPROVAL_APPROVERS_MAX, APPROVAL_FACT_TEMPLATE_MAX, APPROVAL_FACTS_MAX, APPROVER_ID_PATTERN } from './approval-facts.js';
import { layoutPositions } from './workflow-layout.js';
import { placeNewNodes } from './workflow-layout-kept.js';
import { templatePaths } from './workflow-template.js';
import { mayBeEmpty } from './workflow-empty-inputs.js';
import { matchPatternProblem } from './workflow-match.js';
import {
	TASK_FIELD_PATTERN,
	TASK_FOLDER_PATTERN,
	TASK_NO_RESULT,
	TASK_NUDGES,
	TASK_OUTCOME_PATTERN,
	TASK_OUTCOMES_MAX,
	TASK_RESULT_BYTES,
	TASK_RESULT_FIELDS,
	TASK_RESULT_FORMATS,
	TASK_TYPE,
	TASK_WAIT_BRANCHES,
	taskBranches,
	taskFolderIssue,
	taskFormat,
	taskPatternIssue,
} from './workflow-task.js';
import { CONCURRENCY_KEYS, parseConcurrency, type WorkflowConcurrency } from './workflow-concurrency.js';
import { parsePauseOn, type WorkflowPauseEnd } from './workflow-pause-on.js';

export const WORKFLOW_SCHEMA = 'pdmux.workflow/v1';

export const WORKFLOW_INPUT_TYPES = ['string', 'text', 'number', 'boolean', 'select'] as const;
export type WorkflowInputType = (typeof WORKFLOW_INPUT_TYPES)[number];

export interface WorkflowInput {
	key: string;
	label: string;
	type: WorkflowInputType;
	required?: boolean;
	default?: string | number | boolean;
	options?: string[];
}

export interface WorkflowNode {
	id: string;
	type: string;
	name?: string;
	config: Record<string, unknown>;
	position: { x: number; y: number };
	timeoutMs?: number;
	/** `attempts` and `delayMs` are there together unless `pending` is: it may stand alone, or with either of them. */
	retry?: { attempts?: number; delayMs?: number; pending?: ExecPending };
	onError?: 'stop' | 'continue';
	/** The `repeat` group this step runs inside, by its node id; absent for a step of the run itself. */
	group?: string;
}

export interface WorkflowEdge {
	id: string;
	from: string;
	to: string;
	/** `success`, `failure`, or one of the source node's branches. */
	when: string;
	/** States that the tidy-up's main path leaves the source node by this edge. Only ever `true`. */
	main?: true;
}

export interface WorkflowDefinition {
	/** Present on the editable definition only. */
	blocks?: WorkflowBlock[];
	schema: typeof WORKFLOW_SCHEMA;
	name: string;
	description?: string;
	inputs: WorkflowInput[];
	nodes: WorkflowNode[];
	edges: WorkflowEdge[];
	/** How many runs go together, and the lock group they share with other workflows' runs. */
	concurrency?: WorkflowConcurrency;
	hostScope?: { hostIds?: string[]; tags?: string[] };
	/** What it decides about the issues its runs are about (`issue-state.ts`). ⚠ A server before this key cannot read a definition that has it. */
	issues?: WorkflowIssueRules;
	allowBypass?: boolean;
	requireStartApproval?: boolean;
	/**
	 * What cancelling a run does to the AI CLIs in the sessions it held: `leave` them as
	 * they are (the default), or `interrupt` the turn each is on. Never closes a CLI.
	 */
	onCancel?: WorkflowOnCancel;
	/** The ends of a run after which the workflow switches itself off until a person switches it on (`pausesOn`). */
	pauseOn?: WorkflowPauseEnd[];
	/** Where steps go on a branch they draw no edge for (`effectiveEdges`). */
	defaults?: WorkflowDefaults;
	/**
	 * `auto`: every parse places every node with the tidy-up rule (`layoutPositions`) and ignores the
	 * positions it was given. Absent: the positions are the person's own.
	 */
	layout?: typeof WORKFLOW_LAYOUT_AUTO;
}

/** The one value `layout` takes. */
export const WORKFLOW_LAYOUT_AUTO = 'auto';

/**
 * Default branches: where a step goes on a branch it has no edge of its own for. `kinds` names
 * them per node type and wins over `any`, which names them for every step that offers the
 * branch. A step's own edge for the branch always wins over both.
 *
 * ⚠ A DEFAULT IS AN EDGE NOBODY DREW, AND NOTHING ELSE. `effectiveEdges` adds one edge per step
 * and branch it applies to, and from there the validator, the engine, the editor and the run
 * view all read the same graph, so a run takes a default exactly as it would take that edge.
 * It never applies to its own target or to anything the target reaches by drawn edges (that
 * would be a loop), to a trigger, a clean-up, or a hand-over, and never for `success` (a step's
 * next step is its own to draw). A step with `onError: continue` inherits no `failure`.
 */
export interface WorkflowDefaults {
	/** Branch name → node id, for every step that offers the branch. */
	any?: Record<string, string>;
	/** Node type → branch name → node id, for every step of that type. */
	kinds?: Record<string, Record<string, string>>;
}

/** Most branches `any` or one kind names, and most kinds `kinds` names. They do not count toward the edge limit. */
export const WORKFLOW_DEFAULT_LIMITS = { branches: 16, kinds: 32 } as const;

/** What a cancel does to the AI CLIs a run's sessions hold (`WorkflowDefinition.onCancel`). */
export const WORKFLOW_ON_CANCEL = ['leave', 'interrupt'] as const;
export type WorkflowOnCancel = (typeof WORKFLOW_ON_CANCEL)[number];

export interface WorkflowIssue {
	/** A JSON-pointer-like path into the definition, such as `nodes[2].config.text`. */
	path: string;
	code: string;
	message: string;
	nodeId?: string;
	edgeId?: string;
	/** With a limit that was passed: how many there are and how many there may be. */
	over?: { count: number; limit: number };
}

export type WorkflowParseResult = { ok: true; definition: WorkflowDefinition; source?: WorkflowDefinition } | { ok: false; issues: WorkflowIssue[] };

// ---------------------------------------------------------------- node types

export type WorkflowFieldKind =
	| 'string'
	| 'template'
	| 'number'
	| 'boolean'
	| 'enum'
	| 'strings'
	| 'templates'
	| 'options'
	/** `session.pick`: 1 to `maxLength` pairs `{ label, ai }`, each label once whatever its case; the first that the issue has decides. */
	| 'aiLabels'
	/** `agent.judge`: 2 to `maxLength` answers `{ id, description, label?, labels?, unanimous? }`; each id is a branch of the node. */
	| 'judgeChoices'
	| 'sessionRef'
	/** Another step by its id, of a type in `values`; where it has to stand is the node's own rule (`checkReferences`). */
	| 'nodeRef'
	/** Any JSON value whose strings are templates; `maxLength` bounds its serialized size. */
	| 'json'
	/**
	 * The node's other template fields in more languages, by language code: `{ ko: { title, message } }`.
	 * `values` names the fields it translates and each keeps its own limits; `maxLength` bounds the languages.
	 */
	| 'localized'
	/** A whole number from `min` to `max`, or a list of 1 to `maxLength` of them. */
	| 'choices'
	/** `agent.task`: 1 to `maxLength` outcomes `{ name, pattern }`, each a branch of the node (`taskPatternIssue`). */
	| 'taskOutcomes'
	/** `host.exec`: 1 to `maxLength` outcomes `{ name, when: { exit?, match? }, set? }`, each a branch of the node (`execOutcomes`). */
	| 'execOutcomes'
	/** `session.check`: 1 to `maxLength` rules (`checkRuleProblems`); each id once. */
	| 'checkRules'
	/** `cleanup.start`'s `when`: one word or a list of a run's ends (`cleanupEnds`). */
	| 'runEnds'
	/** `issue.find`'s `skip` block: `{ held?, maxAttempts?, cooldownMinutes?, countStatuses?, resetOnChange? }` (`ISSUE_SKIP_LIMITS`, `issue-skip.ts`). */
	| 'skip'
	/** `issue.get`'s `save` block: `{ folder?, attachments?, maxFileMiB?, maxFiles?, keep? }` (`ISSUE_SAVE_LIMITS`, `ISSUE_SAVE_KEEPS`). */
	| 'save'
	/** `subject.set`: 1 to `maxLength` names of `issues.state`, each with a template (`stateValuesProblems`). */
	| 'stateValues'
	/** `issue.find`: up to `maxLength` names of `issues.state`, each with `{ is }` or `{ isNot }` (`stateFilterProblems`). */
	| 'stateFilter'
	| 'stageRule'
	/** `issue.find`: 1 to `maxLength` rows `{ project, base, check?, land?, enabled? }`, each project once (`issueProjectsProblems`). */
	| 'issueProjects'
	/** `approval`: up to `maxLength` facts `{ label, labels?, value }`, `value` a template (`approval-facts.ts`). */
	| 'facts'
	/** `approval`: up to `maxLength` members by user id, each once; membership is the server's check (`approval-facts.ts`). */
	| 'approvers'
	/** `agent.task` and `agent.wait`: `{ by: 'ai', rules?, max?, model? }`, who answers what the CLI asks (`workflow-questions.ts`). */
	| 'questions';

export interface WorkflowField {
	kind: WorkflowFieldKind;
	required?: boolean;
	/** The setting that takes this one's place: with it, this one is not asked for. */
	unless?: string;
	min?: number;
	max?: number;
	/** Longest string, or most items. */
	maxLength?: number;
	/**
	 * A template field whose rendered value has a shorter limit of its own (a claim's issue key):
	 * the value's limit, which the editor names instead of `maxLength`. `maxLength` still bounds
	 * the template as written, which may be longer than what it renders into.
	 */
	valueMax?: number;
	values?: readonly string[];
	pattern?: RegExp;
	/**
	 * A template that was plain text once. ⚠ A stored definition may hold `{{` there that is no template, or names a step that is
	 * not there: it still loads, and the step that fills it in says what is wrong.
	 */
	plainBefore?: true;
}

export interface WorkflowNodeSpec {
	trigger: boolean;
	/** Works on a session a `session.pick` node holds. */
	session: boolean;
	fields: Record<string, WorkflowField>;
	/** Branches beyond `success` and `failure`, named by outgoing edges' `when`. */
	branches?: (config: Record<string, unknown>) => string[];
}

/**
 * How `agent.start` lets the CLI act: ask first (`default`), accept edits, plan first (it
 * writes a plan and asks before changing anything), ask before nothing (`bypass`), or
 * plan first with bypass on offer (`planBypass`: approving the plan with the dialog's
 * first choice switches the session to bypass), the CLI's auto mode, or the CLI's own settings
 * (`cli`: no permission flag at all). Mirrors the protocol's
 * `dispatch.permissionMode`.
 */
export const WORKFLOW_PERMISSION_MODES = ['default', 'acceptEdits', 'plan', 'bypass', 'planBypass', 'auto', 'cli'] as const;
export type WorkflowPermissionMode = (typeof WORKFLOW_PERMISSION_MODES)[number];

/** The modes of an `agent.run`. Not `planBypass`: its plan waits for somebody's answer, and nobody is there. */
export const AGENT_RUN_PERMISSION_MODES = WORKFLOW_PERMISSION_MODES.filter((mode) => mode !== 'planBypass');

/** The longest an `agent.run` may take: what a host's agent lets a job run (`JOB_TIMEOUT_MAX_MS`). */
export const AGENT_RUN_MINUTES_MAX = 240;

/**
 * Whether a mode can end with the CLI asking before nothing. `planBypass` asks about the
 * plan, and one answer to that question turns every later question off, so it takes the
 * same permission as `bypass`.
 */
export function asksBeforeNothing(mode: unknown): boolean {
	return mode === 'bypass' || mode === 'planBypass';
}

/**
 * The keys an `agent.answer` may press. Mirrors the protocol's `DISPATCH_KEYS`, a closed
 * list the agent maps one by one (the API's spec holds the two equal).
 */
export const WORKFLOW_ANSWER_KEYS = ['enter', 'escape', 'tab', 'backtab', 'up', 'down', 'left', 'right', 'space', 'backspace', 'ctrl-c', '0', '1', '2', '3', '4', '5', '6', '7', '8', '9', 'y', 'n'] as const;
/** Most keys one answer presses, as the protocol bounds them. */
export const WORKFLOW_ANSWER_KEY_LIMIT = 32;
/** Most options a CLI's question shows, as the protocol bounds them: `choice` is 1 to this. */
export const WORKFLOW_ANSWER_CHOICES = 8;
/** Most questions one ask carries, as the protocol bounds them: a `choice` list is at most this long. */
export const WORKFLOW_ANSWER_QUESTIONS = 4;
const LOOK_UNCLEAR_PATTERN = new RegExp(`^(?:${LOOK_UNCLEAR.join('|')})$`);
const ANSWER_KEY_PATTERN = new RegExp(`^(?:${WORKFLOW_ANSWER_KEYS.join('|')})$`);

/** An AI CLI's name, as the agent's profiles know it. Mirrors the dispatch DTO. */
export const WORKFLOW_PROGRAM_PATTERN = /^[a-z][a-z0-9-]{0,31}$/;
/** Words of a command line the agent assembles (model, effort). Mirrors the protocol. */
export const JUDGE_PROMPT_MAX = 16_000;
export const JUDGE_CHOICES_MIN = 2;
export const JUDGE_CHOICES_MAX = 8;
export const JUDGE_DESCRIPTION_MAX = 300;
export const WORKFLOW_LAUNCH_PATTERN = /^[A-Za-z0-9._:/@-]+$/;
/** The name of an AI or a list of them (`workflow-ais.ts`). It never changes: a step that names it would lose it. */
export const AI_KEY_PATTERN = /^[a-z][a-z0-9-]{0,47}$/;
/** The most names in a step's `aiFrom`, and pairs in its `aiByLabel`. */
export const AI_FROM_MAX = 8;
export const AI_LABELS_MAX = 16;
const AI_LABEL_TEXT_MAX = 100;
/** Labels are compared whatever their case. */
export const sameLabel = (label: string): string => label.trim().toLowerCase();
/** How a step names its AI: one name, or a template with the names it may come to (`aiFrom`). */
const AI_FIELDS = {
	ai: { kind: 'template', maxLength: 200 },
	aiFrom: { kind: 'strings', maxLength: AI_FROM_MAX, pattern: AI_KEY_PATTERN },
} as const satisfies Record<string, WorkflowField>;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ID_PATTERN = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
const INPUT_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const OPTION_ID_PATTERN = /^[a-z][a-z0-9_-]{0,31}$/;
/** A language an author writes words in: the two- or three-letter code of a locale tag ("ko" of "ko-KR"). */
export const WORKFLOW_LANGUAGE_PATTERN = /^[a-z]{2,3}$/;
/** Most languages one approval is written in. */
export const WORKFLOW_LANGUAGE_LIMIT = 8;
const OPTION_LABEL_LIMIT = 80;
/**
 * A lease grant's name, as an approval option lists it: what choosing that option attaches to
 * the lease the run holds on the approval's session. The same rule as the agent's local
 * question (`LEASE_GRANT_PATTERN` in `@pdmux/protocol`).
 */
export const LEASE_GRANT_PATTERN = /^[a-z][a-z0-9-]{0,31}$/;
/** Most grants one option attaches, and one lease holds. */
export const LEASE_GRANTS_MAX = 8;
/** The longest an approval's time limit or reminder spacing may be, in minutes: thirty days, as a step's timeout. */
export const APPROVAL_MINUTES_MAX = 30 * 24 * 60;
/** The longest a notify step's key may be, as written and as rendered (it is cut by code points). */
export const NOTIFY_KEY_MAX = 200;
/** The shortest and longest a notify step holds a key back: a minute to thirty days, as an approval's time limit. */
export const NOTIFY_INTERVAL_MINUTES = { min: 1, max: APPROVAL_MINUTES_MAX } as const;
/** Most reminders one approval sends. */
export const APPROVAL_REMINDERS_MAX = 10;
/** The branch an approval with a time limit takes when nobody answered in time. */
export const APPROVAL_TIMEOUT_BRANCH = 'timeout';
/** How long an approval without a time limit or a step timeout waits before it fails (`APPROVAL_TIMEOUT`). */
export const APPROVAL_DEFAULT_WAIT_MS = 7 * 24 * 60 * 60_000;
const CRON_PATTERN = /^\S+(\s+\S+){4,5}$/;
const TIMEZONE_PATTERN = /^[A-Za-z_+\-/0-9]{1,64}$/;
const TAG_PATTERN = /^[^\s]{1,64}$/;
/** Edge conditions every step node understands. */
const BASE_CONDITIONS = ['success', 'failure'] as const;

export const CONDITION_OPERATORS = ['eq', 'ne', 'contains', 'matches', 'gt', 'lt', 'exists'] as const;
export type ConditionOperator = (typeof CONDITION_OPERATORS)[number];

/**
 * The pdmux notices a workflow may start on (`trigger.event`).
 *
 * ⚠ ONLY ONE WORKFLOW EVENT. A run that starts on its own kind of news is a loop waiting
 * for a cause; `workflow.run.failed` is here because "tell the on-call system when a
 * deploy flow fails" is the case people asked for, and the engine refuses it from the
 * same workflow and past a chain depth.
 */
export const WORKFLOW_TRIGGER_EVENTS = ['session.waiting', 'session.restarted', 'usage.threshold', 'host.offline', 'workflow.run.failed'] as const;
export type WorkflowTriggerEvent = (typeof WORKFLOW_TRIGGER_EVENTS)[number];
/** The events a trigger's `program` narrows: those about a program in a session, or its usage account. */
export const WORKFLOW_PROGRAM_EVENTS: readonly WorkflowTriggerEvent[] = ['session.waiting', 'session.restarted', 'usage.threshold'];
/** Notice severities, least first; a trigger's `minSeverity` lets through that one and the ones after it. */
export const WORKFLOW_EVENT_SEVERITIES = ['info', 'warning', 'critical'] as const;
export type WorkflowEventSeverity = (typeof WORKFLOW_EVENT_SEVERITIES)[number];

/** Methods an `http.request` may use. A connection narrows them further. */
/**
 * The clean-up's entry: the root of a second graph that runs after the run has ended
 * `failed`, `cancelled` or, where `when` says so, `handed-over`; never after `succeeded`.
 * Nothing leads into it and no edge joins its graph to the rest. A workflow has at most one.
 */
export const CLEANUP_ENTRY_TYPE = 'cleanup.start';

/** The ends of a run a clean-up may run after, in the words a run's status has and `pauseOn` uses. */
export const CLEANUP_ENDS = ['failed', 'cancelled', 'handed-over'] as const;
export type CleanupEnd = (typeof CLEANUP_ENDS)[number];

/** A clean-up's `when`. `both` is `failed` and `cancelled`, as it was before a hand-over could be named; so is no `when`. */
export type CleanupWhen = 'both' | CleanupEnd | readonly CleanupEnd[];

/**
 * The kinds a clean-up may hold after its entry. No approval (nobody is asked after the
 * end) and nothing that works on a session (the run gave its sessions back when it ended).
 */
export const CLEANUP_STEP_TYPES: readonly string[] = ['host.exec', 'http.request', 'notify', 'condition', 'delay', 'issue.get', 'issue.update', 'issue.move', 'subject.set', 'claim.check'];

/** The whole clean-up's time limit, in seconds: the default and the most a definition may ask for. */
export const CLEANUP_TIMEOUT_SEC = { default: 300, min: 10, max: 1_800 } as const;

/** What a step reads as `{{ subject.* }}`. */
export const RUN_SUBJECT_KEYS = ['key', 'url', 'reopened', 'newCommentCount', 'newComments'] as const;

/** Whether `subject.<rest>` names something a run has: its key or address, or a value the workflow remembers (`issues.state`). */
function namesSubject(rest: readonly string[], names: readonly string[]): boolean {
	if (rest[0] === 'state') return rest.length === 2 && names.includes(rest[1] ?? '');
	return rest.length === 1 && (RUN_SUBJECT_KEYS as readonly string[]).includes(rest[0] ?? '');
}

/** What a clean-up step reads as `{{ end.* }}`. After a hand-over `message` is what the hand-over step told the person. */
export const CLEANUP_END_KEYS = ['status', 'code', 'message', 'nodeId', 'giveBack', 'giveBackReason'] as const;

/**
 * The hand-over: a step that ends the run as `handed-over`, which is neither a success nor a
 * failure. The run gives its sessions back as they are (nothing is interrupted, no key is
 * pressed) for a person to take on. Nothing follows it. The clean-up runs only where its `when` names `handed-over`:
 * it holds no session kind, so it never types into the session, but its commands run on the host while the person works there.
 */
export const HANDOFF_TYPE = 'handoff';

/**
 * The repeat group: a frame of steps that runs as one node, up to `max` passes. Its steps name
 * it in their `group`; the one nothing inside leads to is its entry, where every pass starts.
 *
 * ⚠ NO EDGE CROSSES THE FRAME. The group is entered through its own node and left through its
 * own edges. An edge from a step inside to the group itself is "again": the next pass starts at
 * the entry, or the group ends `exhausted` once `max` passes have run. A pass that ends with
 * nothing left to run and no "again" ends the group `done`. An outcome the steps inside leave
 * unhandled (a failure, or a branch such as `waiting` that the group has an edge for, drawn or
 * a default) ends the pass and the group with that same outcome, so the group's own edges and the
 * workflow's default branches decide what follows, as for any step.
 *
 * Version 1 limits: no group inside a group, no group in the clean-up, and "again" is the only
 * way back. Each pass keeps its own step rows; `nodes.<id>.output` reads the latest one.
 */
export const REPEAT_TYPE = 'repeat';

/** How many passes a repeat group may run, at most. */
export const REPEAT_PASSES = { min: 1, max: 10 } as const;

/** The branches a repeat group ends with of its own: every pass ran its course, or the last one asked again. */
export const REPEAT_BRANCHES = ['done', 'exhausted'] as const;

export const WORKFLOW_HTTP_METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] as const;
export type WorkflowHttpMethod = (typeof WORKFLOW_HTTP_METHODS)[number];
/** A connection's name, which a definition names it by so it survives an export to another server. */
export const CONNECTION_NAME_PATTERN = /^[a-z][a-z0-9-]{0,47}$/;
/**
 * An `http.request` path as written: one leading slash, then no fragment, backslash or line
 * break. What the templates fill in is encoded and checked again after rendering; this
 * only refuses what no rendering could make right.
 */
const HTTP_PATH_PATTERN = /^\/(?!\/)[^\\#\r\n\t]*$/;
/** Nesting deeper than this is not a request body somebody wrote by hand. */
const JSON_DEPTH = 16;
/** How deep a `json` field of a step may nest: the one number the API's text check takes its own depth from. */
export const WORKFLOW_JSON_DEPTH = JSON_DEPTH;

/** A claim step's branches: nobody else claimed what it names, or somebody did. */
export const CLAIM_BRANCHES = ['clear', 'overlap'] as const;

/**
 * A claim field's text as a definition holds it. A plain value is bounded by `CLAIM_LIMITS`;
 * this leaves room for a template that renders into one.
 */
const CLAIM_TEMPLATE_MAX = 512;

/** The most overlapping claims a claim step's output lists; `overlapCount` says how many there were. */
export const CLAIM_STEP_OVERLAPS = 10;

export const WORKFLOW_NODE_TYPES: Readonly<Record<string, WorkflowNodeSpec>> = {
	'trigger.manual': { trigger: true, session: false, fields: {} },
	'trigger.schedule': {
		trigger: true,
		session: false,
		fields: {
			cron: { kind: 'string', required: true, maxLength: 120, pattern: CRON_PATTERN },
			timezone: { kind: 'string', maxLength: 64, pattern: TIMEZONE_PATTERN },
			/** Starts the next run once one has its issue and its session (`schedule-fill.ts`). Off when left out. */
			fill: { kind: 'boolean' },
		},
	},
	'trigger.webhook': {
		trigger: true,
		session: false,
		// The URL's token and the signing secret are the server's to hold, never part of
		// an exported definition; this only says whether a signature is required.
		fields: { signature: { kind: 'boolean' } },
	},
	'trigger.event': {
		trigger: true,
		session: false,
		// Which hosts count is the workflow's `hostScope`; an event about no host
		// (a workflow's run) is not narrowed by it.
		fields: {
			event: { kind: 'enum', required: true, values: WORKFLOW_TRIGGER_EVENTS },
			program: { kind: 'string', maxLength: 32, pattern: WORKFLOW_PROGRAM_PATTERN },
			minSeverity: { kind: 'enum', values: WORKFLOW_EVENT_SEVERITIES },
		},
	},
	// The clean-up's entry (CLEANUP_ENTRY_TYPE): when it runs, and for how long at most.
	'cleanup.start': {
		trigger: false,
		session: false,
		fields: {
			when: { kind: 'runEnds', values: CLEANUP_ENDS },
			timeoutSec: { kind: 'number', min: CLEANUP_TIMEOUT_SEC.min, max: CLEANUP_TIMEOUT_SEC.max },
		},
	},
	'session.pick': {
		trigger: false,
		session: false,
		fields: {
			want: { kind: 'enum', required: true, values: ['shell', 'idle'] },
			program: { kind: 'string', maxLength: 32, pattern: WORKFLOW_PROGRAM_PATTERN },
			/**
			 * An AI or a list of them by name, instead of `program` (`workflow-ais.ts`): an `agent.start` that names no program starts the one
			 * chosen. ⚠ A TEMPLATE CHOOSES AMONG `aiFrom` AND NOTHING ELSE: what an issue or a model wrote never names one the author did not.
			 */
			...AI_FIELDS,
			/** The AI by a label of the issue that `labelsOf` read, in the order written here; none that matches, `ai`. */
			aiByLabel: { kind: 'aiLabels', maxLength: AI_LABELS_MAX },
			labelsOf: { kind: 'nodeRef', maxLength: 64, values: ['issue.find', 'issue.get'] },
			/** An earlier pick whose program this one must not use; `aiSameIfAlone` takes it after all when no other is left. */
			aiOtherThan: { kind: 'nodeRef', maxLength: 64, values: ['session.pick'] },
			aiSameIfAlone: { kind: 'boolean' },
			/** By default the lease also reserves the program's account when the host names it. */
			holdAccount: { kind: 'boolean' },
			hostIds: { kind: 'strings', maxLength: 64, pattern: UUID_PATTERN },
			tags: { kind: 'strings', maxLength: 32, pattern: TAG_PATTERN },
			/** Which of those hosts comes first; `listed` when left out. It never adds a host or a session to what may be picked. */
			order: { kind: 'enum', values: ['listed', 'leastRecent', 'mostRemaining'] },
			/** The hosts to try before that order, by id or name. A template of a step that did not run reads as empty (`missingRule`). */
			prefer: { kind: 'template', maxLength: PICK_PREFER_MAX },
			keepFree: { kind: 'number', min: 0, max: 16 },
			offered: { kind: 'enum', values: ['available', 'chosen'] },
			maxPerHost: { kind: 'number', min: 1, max: 100 },
			/** Opens a session where none is free (`openIssues`). Off when left out. */
			open: { kind: 'boolean' },
			/** When one of those that a failed run left behind is ended. Only with `open`. */
			closeLeftAfterHours: { kind: 'number', min: PICK_CLOSE_LEFT_HOURS.min, max: PICK_CLOSE_LEFT_HOURS.max },
			leaseTtlSec: { kind: 'number', min: 60, max: 14_400 },
		},
	},
	// What a later session.pick would find, without taking it (`workflow-host-choice.ts`). The pick's own settings say which hosts and
	// in which order: written a second time here, the two would soon differ.
	'session.look': {
		trigger: false,
		session: false,
		fields: {
			pick: { kind: 'nodeRef', required: true, maxLength: 64, values: ['session.pick'] },
			closePct: { kind: 'number', min: LOOK_CLOSE_PCT.min, max: LOOK_CLOSE_PCT.max },
			unclearWhen: { kind: 'strings', maxLength: LOOK_UNCLEAR.length, values: LOOK_UNCLEAR, pattern: LOOK_UNCLEAR_PATTERN },
		},
		branches: () => [...LOOK_BRANCHES],
	},
	'agent.start': {
		trigger: false,
		session: true,
		fields: {
			session: { kind: 'sessionRef' },
			program: { kind: 'string', required: true, maxLength: 32, pattern: WORKFLOW_PROGRAM_PATTERN },
			model: { kind: 'string', maxLength: 128, pattern: WORKFLOW_LAUNCH_PATTERN },
			effort: { kind: 'string', maxLength: 32, pattern: WORKFLOW_LAUNCH_PATTERN },
			permissionMode: { kind: 'enum', values: WORKFLOW_PERMISSION_MODES },
			cwd: { kind: 'template', maxLength: 1024 },
		},
	},
	'agent.prompt': {
		trigger: false,
		session: true,
		fields: {
			session: { kind: 'sessionRef' },
			text: { kind: 'template', required: true, maxLength: 16_384 },
			submit: { kind: 'boolean' },
		},
	},
	// Answers what an AI CLI is asking (a question's choices, a plan to approve, a
	// permission) by pressing keys (`answerKeys`): `choice` n is `down` n-1 times, then
	// Enter; a list answers one question each and submits.
	'agent.answer': {
		trigger: false,
		session: true,
		fields: {
			session: { kind: 'sessionRef' },
			choice: { kind: 'choices', min: 1, max: WORKFLOW_ANSWER_CHOICES, maxLength: WORKFLOW_ANSWER_QUESTIONS },
			keys: { kind: 'strings', maxLength: WORKFLOW_ANSWER_KEY_LIMIT, pattern: ANSWER_KEY_PATTERN },
			text: { kind: 'template', maxLength: 16_384 },
			submit: { kind: 'boolean' },
			timeoutSec: { kind: 'number', min: 1, max: 300 },
		},
	},
	'agent.wait': {
		trigger: false,
		session: true,
		// `waitBackground`: an idle CLI with these still running has not settled; left out, `agents` (`background-work.ts`).
		fields: { session: { kind: 'sessionRef' }, waitBackground: { kind: 'enum', values: WAIT_BACKGROUND }, questions: { kind: 'questions' } },
		// `interrupted`: the turn ended without finishing (stopped, or failed). `intervened`:
		// a person typed into the session since the run last sent to it.
		branches: () => ['idle', 'waiting', 'interrupted', 'intervened'],
	},
	// One prompt, the turn it starts, and optionally the result file the CLI writes, read into a
	// named outcome (`workflow-task.ts`). `nudges` reminders go when the turn ends with none.
	[TASK_TYPE]: {
		trigger: false,
		session: true,
		fields: {
			session: { kind: 'sessionRef' },
			text: { kind: 'template', required: true, maxLength: 16_384 },
			waitBackground: { kind: 'enum', values: WAIT_BACKGROUND },
			result: { kind: 'enum', values: TASK_RESULT_FORMATS },
			field: { kind: 'string', maxLength: 200, pattern: TASK_FIELD_PATTERN },
			outcomes: { kind: 'taskOutcomes', maxLength: TASK_OUTCOMES_MAX },
			keepText: { kind: 'boolean' },
			nudges: { kind: 'number', min: TASK_NUDGES.min, max: TASK_NUDGES.max },
			nudge: { kind: 'template', maxLength: 4_000 },
			folder: { kind: 'string', maxLength: 200, pattern: TASK_FOLDER_PATTERN },
			maxBytes: { kind: 'number', min: TASK_RESULT_BYTES.min, max: TASK_RESULT_BYTES.max },
			questions: { kind: 'questions' },
		},
		branches: taskBranches,
	},
	// Ends the AI CLI with its own exit command (`exitTextOf`) and succeeds once the session is back at
	// its shell. `interrupt` presses the CLI's stop key first when it is working, never when it is asking.
	'agent.stop': {
		trigger: false,
		session: true,
		fields: { session: { kind: 'sessionRef' }, interrupt: { kind: 'boolean' } },
	},
	'session.screen': { trigger: false, session: true, fields: { session: { kind: 'sessionRef' } } },
	// Asks the session's host what the session did since a prompt (`since`, an agent.start,
	// agent.prompt or agent.answer before it on the same session) and what its git folder looks
	// like. Sends nothing to the session. `pass`, `fail`, or `no-record` when the host has no
	// record to answer from (`sessionCheckBranch`).
	'session.check': {
		trigger: false,
		session: true,
		fields: {
			session: { kind: 'sessionRef' },
			since: { kind: 'string', maxLength: 64, pattern: ID_PATTERN },
			rules: { kind: 'checkRules', required: true, maxLength: CHECK_LIMITS.rules },
			timeoutSec: { kind: 'number', min: 1, max: CHECK_LIMITS.timeoutSec },
		},
		branches: () => [...SESSION_CHECK_BRANCHES],
	},
	'lease.release': { trigger: false, session: true, fields: { session: { kind: 'sessionRef' } } },
	'host.exec': {
		trigger: false,
		session: false,
		fields: {
			session: { kind: 'sessionRef' },
			hostId: { kind: 'string', pattern: UUID_PATTERN },
			// ⚠ THE COMMAND IS NOT A TEMPLATE. Arguments may carry what a webhook sent; the
			// program that runs may not, or a request body chooses which binary runs.
			command: { kind: 'string', required: true, maxLength: 256, pattern: /^[^{}\0]+$/ },
			args: { kind: 'templates', maxLength: 64 },
			cwd: { kind: 'template', maxLength: 1024 },
			execTimeoutMs: { kind: 'number', min: 1_000, max: 600_000 },
			// Runs as a job of its host, which outlives the connection, the agent and the server, for longer than `execTimeoutMs`
			// goes. ⚠ ITS LIMIT HAS NO DEFAULT, as an agent.run's has none.
			detached: { kind: 'boolean' },
			timeLimitMinutes: { kind: 'number', min: 1, max: AGENT_RUN_MINUTES_MAX },
			// A command that only checks: a run that did nothing else is not announced (run-acts.ts).
			readOnly: { kind: 'boolean' },
			// ⚠ OFF UNLESS THE AUTHOR SAYS SO. Its `pdmux-report: ` lines are read for what its own AI cost and where that
			// conversation is kept (exec-report.ts); a log that quotes such a line must not set either.
			report: { kind: 'boolean' },
			// The command may run twice: it is sent again, as `retry` says, when its answer is lost. `readOnly` does not imply it.
			retryLost: { kind: 'boolean' },
			// Branches by the command's own result (workflow-exec.ts); none, and it is `success` or `failure`.
			outcomes: { kind: 'execOutcomes', maxLength: EXEC_OUTCOMES_MAX },
		},
		branches: (config) => execOutcomeBranches(config),
	},
	// ⚠ RUNS THE CLAUDE CODE CLI ONCE ON A HOST and branches on its structured answer. Targets
	// a host or a session's host as `host.exec` does. The command is not a template for the
	// same reason as there.
	'agent.judge': {
		trigger: false,
		session: false,
		fields: {
			session: { kind: 'sessionRef' },
			hostId: { kind: 'string', pattern: UUID_PATTERN },
			prompt: { kind: 'template', required: true, maxLength: JUDGE_PROMPT_MAX },
			choices: { kind: 'judgeChoices', required: true, unless: 'choicesFrom', maxLength: JUDGE_CHOICES_MAX },
			// Instead of `choices`: the hosts an earlier session.look found, the first `JUDGE_CHOICES_MAX` of them.
			choicesFrom: { kind: 'nodeRef', maxLength: 64, values: ['session.look'] },
			// How many times it asks, and the choice taken when the answers decide nothing (`judge-votes.ts`).
			votes: { kind: 'number', min: 1, max: JUDGE_VOTES_MAX },
			undecided: { kind: 'string', maxLength: 32 },
			// An AI by name, instead of the model and the command: Claude Code or Codex.
			...AI_FIELDS,
			model: { kind: 'string', maxLength: 128, pattern: WORKFLOW_LAUNCH_PATTERN },
			command: { kind: 'string', maxLength: 256, pattern: /^[^{}\0]+$/ },
			cwd: { kind: 'template', maxLength: 1024 },
			timeoutSec: { kind: 'number', min: 10, max: 600 },
			// With a `command`: says it only checks, as a command node may (run-acts.ts).
			readOnly: { kind: 'boolean' },
		},
		branches: (config) => (config.choicesFrom === undefined ? judgeChoiceIds(config.choices) : [JUDGE_HOST_BRANCH]),
	},
	// ⚠ RUNS CLAUDE WITHOUT A SCREEN, TO ITS END, as a job that outlives the connection, the agent and this server.
	// Targets a host or a session's host as `host.exec` does; the command is no template for the same reason as there.
	'agent.run': {
		trigger: false,
		session: false,
		fields: {
			session: { kind: 'sessionRef' },
			hostId: { kind: 'string', pattern: UUID_PATTERN },
			prompt: { kind: 'template', required: true, maxLength: JUDGE_PROMPT_MAX },
			// An AI by name, instead of the model, the effort and the command: Claude Code only.
			...AI_FIELDS,
			model: { kind: 'string', maxLength: 128, pattern: WORKFLOW_LAUNCH_PATTERN },
			effort: { kind: 'string', maxLength: 32, pattern: WORKFLOW_LAUNCH_PATTERN },
			permissionMode: { kind: 'enum', values: AGENT_RUN_PERMISSION_MODES },
			cwd: { kind: 'template', maxLength: 1024 },
			command: { kind: 'string', maxLength: 256, pattern: /^[^{}\0]+$/ },
			// An earlier agent.run whose conversation this one goes on in, on its host and in its folder. ⚠ A STEP'S NAME AND NEVER A
			// CONVERSATION'S ID: any id would do for the CLI, also that of somebody else's conversation under the same account.
			resume: { kind: 'string', maxLength: 64, pattern: ID_PATTERN },
			// ⚠ NO DEFAULT: how long Claude may work without anybody looking is for the author to say.
			timeLimitMinutes: { kind: 'number', required: true, min: 1, max: AGENT_RUN_MINUTES_MAX },
		},
	},
	approval: {
		trigger: false,
		// Not a session step: it types nothing. An option that grants something names the
		// session its grants go to, as a session step does (`session`, or the one pick before it).
		session: false,
		fields: {
			session: { kind: 'sessionRef' },
			title: { kind: 'template', required: true, maxLength: 200 },
			message: { kind: 'template', maxLength: 4_000 },
			options: { kind: 'options', required: true, maxLength: 8 },
			localized: { kind: 'localized', values: ['title', 'message'], maxLength: WORKFLOW_LANGUAGE_LIMIT },
			// When nobody has answered by then, the step takes `timeout`; it never chooses an answer.
			timeLimitMinutes: { kind: 'number', min: 1, max: APPROVAL_MINUTES_MAX },
			// Reminders go out as the first notice did: the first after this, then every `remindEveryMinutes`.
			remindAfterMinutes: { kind: 'number', min: 1, max: APPROVAL_MINUTES_MAX },
			remindEveryMinutes: { kind: 'number', min: 5, max: APPROVAL_MINUTES_MAX },
			remindTimes: { kind: 'number', min: 1, max: APPROVAL_REMINDERS_MAX },
			// Short lines from earlier steps the card lists, filled when it opens; one that names nothing reads "not given".
			facts: { kind: 'facts', maxLength: APPROVAL_FACTS_MAX },
			// Members who may answer besides the run's owner and the administrators. Only a person on the page writes these.
			approvers: { kind: 'approvers', maxLength: APPROVAL_APPROVERS_MAX },
		},
		// `timeout` only where a time limit is set, so a stored approval without one has the branches it had.
		branches: (config) => [...optionIds(config.options), ...(config.timeLimitMinutes !== undefined ? [APPROVAL_TIMEOUT_BRANCH] : [])],
	},
	// HANDOFF_TYPE: what the person who takes over reads on the run's page, in their language when
	// the author wrote it in more than one, as an approval's words are.
	[REPEAT_TYPE]: {
		trigger: false,
		session: false,
		fields: { max: { kind: 'number', required: true, min: REPEAT_PASSES.min, max: REPEAT_PASSES.max } },
		branches: () => [...REPEAT_BRANCHES],
	},
	handoff: {
		trigger: false,
		session: false,
		fields: {
			message: { kind: 'template', required: true, maxLength: 4_000 },
			localized: { kind: 'localized', values: ['message'], maxLength: WORKFLOW_LANGUAGE_LIMIT },
		},
	},
	notify: {
		trigger: false,
		session: false,
		fields: {
			title: { kind: 'template', required: true, maxLength: 200 },
			message: { kind: 'template', maxLength: 4_000 },
			level: { kind: 'enum', values: ['info', 'warning', 'error'] },
			// Both or neither (`notifyHoldIssues`): a key without an interval, or the reverse, holds nothing.
			key: { kind: 'template', maxLength: NOTIFY_KEY_MAX },
			minIntervalMinutes: { kind: 'number', min: NOTIFY_INTERVAL_MINUTES.min, max: NOTIFY_INTERVAL_MINUTES.max },
		},
	},
	condition: {
		trigger: false,
		session: false,
		fields: {
			left: { kind: 'template', required: true, maxLength: 4_000 },
			op: { kind: 'enum', required: true, values: CONDITION_OPERATORS },
			right: { kind: 'template', maxLength: 4_000 },
		},
		branches: () => ['true', 'false'],
	},
	delay: {
		trigger: false,
		session: false,
		fields: { ms: { kind: 'number', required: true, min: 1_000, max: 7 * 24 * 60 * 60_000 } },
	},
	'http.request': {
		trigger: false,
		session: false,
		// ⚠ NO URL. The origin, the secret headers and the methods allowed are a named
		// connection's, which a fleet administrator defines; a definition names the
		// connection and supplies only the path, so no template can choose where it goes.
		fields: {
			connection: { kind: 'string', required: true, maxLength: 48, pattern: CONNECTION_NAME_PATTERN },
			method: { kind: 'enum', required: true, values: WORKFLOW_HTTP_METHODS },
			path: { kind: 'template', required: true, maxLength: 2_048, pattern: HTTP_PATH_PATTERN },
			body: { kind: 'json', maxLength: 16_384 },
		},
	},
	// ⚠ NO URL HERE EITHER. The connection names the tracker (`kind`) and holds its
	// credentials; the server speaks that tracker's API (issue-tracker.ts).
	'issue.find': {
		trigger: false,
		session: false,
		fields: {
			connection: { kind: 'string', required: true, maxLength: 48, pattern: CONNECTION_NAME_PATTERN },
			/** GitHub: `owner/repo`, required. Jira: a project key, optional. */
			project: { kind: 'string', maxLength: 141, pattern: ISSUE_PROJECT_PATTERN },
			/** In place of `project`: several, gone round one after another, each with what later steps need to work in it. */
			projects: { kind: 'issueProjects', maxLength: ISSUE_PROJECT_LIMITS.projects },
			/** An issue must carry every one. */
			labels: { kind: 'strings', maxLength: ISSUE_LABEL_LIMITS.labels, pattern: ISSUE_LABEL_PATTERN },
			/** An issue that carries any one of them is left out. */
			withoutLabels: { kind: 'strings', maxLength: ISSUE_LABEL_LIMITS.labels, pattern: ISSUE_LABEL_PATTERN },
			/** GitHub: the login that opened it. Jira: the reporter's account id. */
			author: { kind: 'string', maxLength: 128, pattern: ISSUE_AUTHOR_PATTERN },
			/** GitHub only: opened by the repository's owner or a member of its organization (`GITHUB_MEMBER_ASSOCIATIONS`). Default: by anybody. */
			fromMembers: { kind: 'boolean' },
			/** Jira only: JQL joined to the rest with AND. Plain text, not a template: a value a webhook sent never becomes query syntax. */
			jql: { kind: 'string', maxLength: 2_000 },
			/** Only an issue whose last comment somebody else wrote, or the connection's own account (`TrackedIssueDetail.lastComment`). */
			lastCommentBy: { kind: 'enum', values: ISSUE_LAST_COMMENT_BY },
			/** Only an issue whose last comment is at least this many minutes old. */
			quietMinutes: { kind: 'number', min: ISSUE_QUIET_MINUTES.min, max: ISSUE_QUIET_MINUTES.max },
			/** Only an issue whose remembered values meet these (`issues.state`); `@lastComment` is the newest comment's id. */
			state: { kind: 'stateFilter', maxLength: ISSUE_STATE_LIMITS.names },
			stage: { kind: 'strings', maxLength: Number.MAX_SAFE_INTEGER, pattern: ISSUE_STAGE_ID },
			assignee: { kind: 'string', maxLength: 128, pattern: ISSUE_ASSIGNEE_PATTERN },
			count: { kind: 'boolean' },
			reopen: { kind: 'stageRule' },
			order: { kind: 'enum', values: ISSUE_FIND_ORDERS },
			/** Which issues to pass over (see `ISSUE_SKIP_LIMITS`); absent, none. */
			skip: { kind: 'skip' },
			/** Look without taking: what is found does not become the run's issue (`findOnlyLooks`). Default: no. */
			peek: { kind: 'boolean' },
			/** With `peek`: only what became something to do this many minutes ago or later. */
			recentMinutes: { kind: 'number', min: ISSUE_RECENT_MINUTES.min, max: ISSUE_RECENT_MINUTES.max },
		},
		// `success` is followed either way; `found` and `none` tell the two apart.
		branches: () => ['found', 'none'],
	},
	// Reads one issue in full: description, the latest comments and the attachment list.
	// ⚠ What it returns is the tracker's own text and may hold a secret: the engine keeps it
	// on the step like a command's output and never logs, audits or announces it.
	'issue.get': {
		trigger: false,
		session: false,
		fields: {
			connection: { kind: 'string', required: true, maxLength: 48, pattern: CONNECTION_NAME_PATTERN },
			/** The key `issue.find` gave: `owner/repo#123` or `ABC-123`. */
			issue: { kind: 'template', required: true, maxLength: 300 },
			/** How many of the latest comments; 0 reads none. Default `ISSUE_GET_LIMITS.comments.default`. */
			comments: { kind: 'number', min: 0, max: ISSUE_GET_LIMITS.comments.max },
			/** List the attachments (default: no). */
			attachments: { kind: 'boolean' },
			/** Save the issue to a host as files (see `ISSUE_SAVE_LIMITS`); absent, nothing is written. */
			save: { kind: 'save' },
			/** With `save`: the host that receives the files, or the session whose host does; named as `host.exec` names its own. */
			hostId: { kind: 'string', pattern: UUID_PATTERN },
			session: { kind: 'sessionRef' },
		},
	},
	'issue.move': {
		trigger: false,
		session: false,
		fields: {
			connection: { kind: 'string', required: true, maxLength: 48, pattern: CONNECTION_NAME_PATTERN },
			issue: { kind: 'template', maxLength: 300 },
			from: { kind: 'strings', maxLength: Number.MAX_SAFE_INTEGER, pattern: ISSUE_STAGE_ID },
			to: { kind: 'template', required: true, maxLength: 300, valueMax: 32 },
			assignee: { kind: 'string', maxLength: 128, pattern: ISSUE_ASSIGNEE_PATTERN },
			giveBack: { kind: 'stageRule' },
			comment: { kind: 'template', maxLength: ISSUE_COMMENT_MAX },
		},
		branches: () => ['moved', 'elsewhere'],
	},
	'issue.update': {
		trigger: false,
		session: false,
		fields: {
			connection: { kind: 'string', required: true, maxLength: 48, pattern: CONNECTION_NAME_PATTERN },
			/** The key `issue.find` gave: `owner/repo#123` or `ABC-123`. */
			issue: { kind: 'template', required: true, maxLength: 300 },
			/** Each a template; what it comes to is held to the rule of a label before anything is sent. */
			addLabels: { kind: 'templates', maxLength: ISSUE_LABEL_LIMITS.labels, pattern: ISSUE_LABEL_TEMPLATE_PATTERN, plainBefore: true },
			removeLabels: { kind: 'templates', maxLength: ISSUE_LABEL_LIMITS.labels, pattern: ISSUE_LABEL_TEMPLATE_PATTERN, plainBefore: true },
			/**
			 * Who the issue is assigned to, replacing the assignee: a GitHub login, a Jira Cloud
			 * account id or a Data Center user name, or `@me` for the connection's own account.
			 * Plain text, not a template.
			 */
			assignee: { kind: 'string', maxLength: 128, pattern: ISSUE_ASSIGNEE_PATTERN },
			/** GitHub: `open`, `closed` or `closed:not_planned`. Jira: a transition's name or the status it leads to. */
			status: { kind: 'template', maxLength: 300, valueMax: 100, pattern: ISSUE_STATUS_TEMPLATE_PATTERN, plainBefore: true },
			/** Markdown for GitHub; for Jira, paragraphs and ``` blocks become the tracker's own. */
			comment: { kind: 'template', maxLength: ISSUE_COMMENT_MAX },
		},
	},
	// ⚠ A CLAIM IS A SIGNAL, NOT A LOCK (`docs/CLAIMS.md`). These say what the run's session
	// works on, as `pdmux-agent claim` does from inside one; nothing refuses, waits or stops
	// because of a claim, and `overlap` is a branch to take, not a refusal. Plain values are
	// checked here with the claim rules of `work-claims.ts` (`claimIssues`), rendered ones by
	// the same rules when the step runs.
	'claim.set': {
		trigger: false,
		session: true,
		fields: {
			session: { kind: 'sessionRef' },
			repo: { kind: 'template', required: true, maxLength: CLAIM_TEMPLATE_MAX, valueMax: CLAIM_LIMITS.repo },
			issue: { kind: 'template', maxLength: CLAIM_TEMPLATE_MAX, valueMax: CLAIM_LIMITS.issue },
			branch: { kind: 'template', maxLength: CLAIM_TEMPLATE_MAX, valueMax: CLAIM_LIMITS.branch },
			/** Empty: the whole repository. A pattern that renders empty is left out. */
			paths: { kind: 'templates', maxLength: CLAIM_LIMITS.paths },
			stage: { kind: 'enum', required: true, values: CLAIM_STAGES },
		},
		branches: () => [...CLAIM_BRANCHES],
	},
	'claim.check': {
		trigger: false,
		session: true,
		fields: {
			session: { kind: 'sessionRef' },
			/** Empty: compares the session's own claims as they stand, and then takes no paths. */
			repo: { kind: 'template', maxLength: CLAIM_TEMPLATE_MAX, valueMax: CLAIM_LIMITS.repo },
			paths: { kind: 'templates', maxLength: CLAIM_LIMITS.paths },
		},
		branches: () => [...CLAIM_BRANCHES],
	},
	'claim.release': {
		trigger: false,
		session: true,
		fields: {
			session: { kind: 'sessionRef' },
			/** Empty: every claim the run set on the session. */
			repo: { kind: 'template', maxLength: CLAIM_TEMPLATE_MAX, valueMax: CLAIM_LIMITS.repo },
		},
	},
	// Remembers values about the run's issue, for later runs of this workflow (`issue-state.ts`). An empty text clears one.
	'subject.set': {
		trigger: false,
		session: false,
		fields: {
			values: { kind: 'stateValues', required: true, maxLength: ISSUE_STATE_LIMITS.names },
		},
	},
	// What the run says on the session it holds, beside its chip (`RUN_TAG_LIMITS`). Replaces the run's
	// tags there; none clears them. They end with the run's hold, so no step removes them.
	'session.tag': {
		trigger: false,
		session: true,
		fields: {
			session: { kind: 'sessionRef' },
			tags: { kind: 'templates', maxLength: RUN_TAG_LIMITS.count },
		},
	},
};


/**
 * How much one definition holds. ⚠ THE ONE PLACE: the save check, the editor, an import, MCP and a run's edit read it here, and
 * `docs/WORKFLOWS.md` §1 says the same numbers (`[TC-PDAUTO-682]`). A definition past what an older server allows cannot be
 * saved or run there. Raising them again needs the check, the trace, the canvas and a run measured at the new size first
 * (`[TC-PDAUTO-683]`): the check once grew with the cube of the nodes.
 */
export const WORKFLOW_LIMITS = { nodes: 200, edges: 400, inputs: 32, name: 120, description: 4_000 } as const;

/** The kinds that name an AI (`AI_FIELDS`). An `agent.start` names none: it starts the one its pick chose. */
export const AI_NAMING_TYPES: readonly string[] = ['session.pick', 'agent.judge', 'agent.run'];
/** Node types that run on a host named by `hostId` or by a session. */
export const HOST_TARGET_TYPES: readonly string[] = ['host.exec', 'agent.judge', 'agent.run'];

/** Whether a command step runs on a session's host: it names no host, and no step whose host it would take (`resume`). */
export function onSessionHost(node: Pick<WorkflowNode, 'type' | 'config'>): boolean {
	return HOST_TARGET_TYPES.includes(node.type) && node.config.hostId === undefined && node.config.resume === undefined;
}

/** A node that works on a session's host only when it is asked to save there: `issue.get` with a `save` block and no `hostId`. */
function savesToSession(node: WorkflowNode): boolean {
	return node.type === 'issue.get' && node.config.save !== undefined && node.config.hostId === undefined;
}

/**
 * Whether a save folder is shaped like a path under the home folder. A template may still render to one that is not;
 * the engine checks the rendered folder again (`savePath` in the server).
 */
function saveFolderShape(folder: string): boolean {
	// eslint-disable-next-line no-control-regex
	if (/[\\\x00-\x1f\x7f:]/.test(folder)) return false;
	return folder.split('/').every((part) => part !== '' && part !== '.' && part !== '..');
}

/** The branch names an `agent.judge` offers: its choice ids. */
function judgeChoiceIds(value: unknown): string[] {
	return optionIds(value);
}

function optionIds(value: unknown): string[] {
	if (!Array.isArray(value)) return [];
	return value.flatMap((option) => (isRecord(option) && typeof option.id === 'string' ? [option.id] : []));
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Whether `value` is plain JSON no deeper than `depth`: what a `json` field may hold. */
function plainJson(value: unknown, depth = JSON_DEPTH): boolean {
	if (value === null || typeof value === 'string' || typeof value === 'boolean') return true;
	if (typeof value === 'number') return Number.isFinite(value);
	if (depth <= 0) return false;
	if (Array.isArray(value)) return value.every((item) => plainJson(item, depth - 1));
	if (!isRecord(value)) return false;
	const prototype: unknown = Object.getPrototypeOf(value);
	if (prototype !== Object.prototype && prototype !== null) return false;
	return Object.values(value).every((item) => plainJson(item, depth - 1));
}

/** The strings inside a JSON value, which a `json` field treats as templates. Keys are not templates. */
export function jsonStrings(value: unknown): string[] {
	if (typeof value === 'string') return [value];
	if (Array.isArray(value)) return value.flatMap(jsonStrings);
	if (isRecord(value)) return Object.values(value).flatMap(jsonStrings);
	return [];
}

/**
 * The conditions an edge leaving `node` may carry. A repeat group also offers the branches its
 * steps may end with, which it takes on when they leave them unhandled; given the graph, those
 * are added.
 */
export function edgeConditions(node: Pick<WorkflowNode, 'type' | 'config'> & { id?: string }, graph?: { readonly nodes: readonly WorkflowNode[]; readonly blocks?: readonly WorkflowBlock[] }): string[] {
	if (node.type === 'block.call') {
		const block = graph?.blocks?.find((b) => b.id === node.config.block);
		return [...new Set([...(block?.exits.map((e) => e.result) ?? ['done']), 'failure'])];
	}
	const spec = WORKFLOW_NODE_TYPES[node.type];
	if (!spec || node.type === HANDOFF_TYPE) return [];
	if (spec.trigger || node.type === CLEANUP_ENTRY_TYPE) return ['success'];
	const own = [...BASE_CONDITIONS, ...(spec.branches?.(node.config) ?? [])];
	if (node.type !== REPEAT_TYPE || !graph || node.id === undefined) return own;
	const all = new Set(own);
	for (const inner of graph.nodes) {
		if (inner.group !== node.id || inner.type === REPEAT_TYPE) continue;
		for (const branch of edgeConditions(inner)) all.add(branch);
	}
	return [...all];
}

/** The repeat group `node` runs inside, or null. */
export function groupOf(node: Pick<WorkflowNode, 'group'> | undefined): string | null {
	return node?.group ?? null;
}

/** A repeat group's steps: where each pass starts, the steps, the edges among them and its "again" edges. */
export interface RepeatBody {
	/** The step nothing inside leads to, or null when there is not exactly one. */
	entry: string | null;
	nodes: WorkflowNode[];
	edges: WorkflowEdge[];
	again: WorkflowEdge[];
}

export function repeatBody(graph: Pick<WorkflowDefinition, 'nodes' | 'edges'>, groupId: string): RepeatBody {
	const nodes = graph.nodes.filter((node) => node.group === groupId);
	const ids = new Set(nodes.map((node) => node.id));
	const edges = graph.edges.filter((edge) => ids.has(edge.from) && ids.has(edge.to));
	const again = graph.edges.filter((edge) => ids.has(edge.from) && edge.to === groupId);
	const entered = new Set(edges.map((edge) => edge.to));
	const entries = nodes.filter((node) => !entered.has(node.id));
	return { entry: entries.length === 1 && entries[0] ? entries[0].id : null, nodes, edges, again };
}

/** Whether `edge` is a step's "again": from inside a repeat group to the group itself. */
export function isAgainEdge(graph: Pick<WorkflowDefinition, 'nodes'>, edge: Pick<WorkflowEdge, 'from' | 'to'>): boolean {
	const from = graph.nodes.find((node) => node.id === edge.from);
	return from?.group !== undefined && from.group === edge.to && graph.nodes.some((node) => node.id === edge.to && node.type === REPEAT_TYPE);
}

/** `isAgainEdge` for many edges of one graph, whose nodes are read once: the graph as it is now, so nobody keeps the answer. */
function againEdges(graph: Pick<WorkflowDefinition, 'nodes'>): (edge: Pick<WorkflowEdge, 'from' | 'to'>) => boolean {
	const groups = new Map<string, string | undefined>();
	const repeats = new Set<string>();
	for (const node of graph.nodes) {
		// The first of an id, as a look-up by id finds it: a definition being checked may hold one twice.
		if (!groups.has(node.id)) groups.set(node.id, node.group);
		if (node.type === REPEAT_TYPE) repeats.add(node.id);
	}
	return (edge) => {
		const group = groups.get(edge.from);
		return group !== undefined && group === edge.to && repeats.has(edge.to);
	};
}

/** The edges by the node at one of their ends, each list in the order of `edges`. */
export function edgesBy(edges: readonly WorkflowEdge[], end: 'from' | 'to'): Map<string, WorkflowEdge[]> {
	const by = new Map<string, WorkflowEdge[]>();
	for (const edge of edges) {
		const list = by.get(edge[end]);
		if (list) list.push(edge);
		else by.set(edge[end], [edge]);
	}
	return by;
}

/**
 * The run's own graph, the one its frontier walks: the steps outside any group, and the edges
 * among them, default branches included. A group is one node in it.
 */
export function outerGraph(definition: WorkflowGraph): Pick<WorkflowDefinition, 'nodes' | 'edges'> {
	const nodes = definition.nodes.filter((node) => node.group === undefined);
	const ids = new Set(nodes.map((node) => node.id));
	return { nodes, edges: effectiveEdges(definition).filter((edge) => ids.has(edge.from) && ids.has(edge.to)) };
}

/** A repeat group's passes at most, or null when its `max` is not a whole number from 1 to 10. */
export function repeatPasses(config: Record<string, unknown>): number | null {
	const max = config.max;
	return typeof max === 'number' && Number.isInteger(max) && max >= REPEAT_PASSES.min && max <= REPEAT_PASSES.max ? max : null;
}

export function isTriggerType(type: string): boolean {
	return WORKFLOW_NODE_TYPES[type]?.trigger === true;
}

/** The clean-up's entry node, or `null` when the workflow has no clean-up. */
export function cleanupEntryOf(definition: Pick<WorkflowDefinition, 'nodes'>): WorkflowNode | null {
	return definition.nodes.find((node) => node.type === CLEANUP_ENTRY_TYPE) ?? null;
}

/** The nodes reached from `from` along the edges, `from` included. `out` is the edges by the node they leave (`edgesBy`). */
function reachedFrom(out: ReadonlyMap<string, readonly WorkflowEdge[]>, from: string): Set<string> {
	const reached = new Set<string>([from]);
	const stack = [from];
	while (stack.length > 0) {
		const at = stack.pop();
		for (const edge of (at !== undefined && out.get(at)) || []) {
			if (!reached.has(edge.to)) {
				reached.add(edge.to);
				stack.push(edge.to);
			}
		}
	}
	return reached;
}

/** The clean-up's nodes: its entry and everything after it. Empty without a clean-up. */
export function cleanupNodeIds(definition: Pick<WorkflowDefinition, 'nodes' | 'edges'>): Set<string> {
	const entry = cleanupEntryOf(definition);
	return entry ? reachedFrom(edgesBy(definition.edges, 'from'), entry.id) : new Set();
}

/** The clean-up as a graph of its own, for `workflowFrontier`: its nodes and the edges among them. */
export function cleanupGraph(definition: Pick<WorkflowDefinition, 'nodes' | 'edges'>): Pick<WorkflowDefinition, 'nodes' | 'edges'> {
	const ids = cleanupNodeIds(definition);
	return { nodes: definition.nodes.filter((node) => ids.has(node.id)), edges: definition.edges.filter((edge) => ids.has(edge.from) && ids.has(edge.to)) };
}

/** The ends a clean-up's `when` names, in the order of `CLEANUP_ENDS`. A value this version does not know names none. */
export function cleanupEnds(when: unknown): CleanupEnd[] {
	if (when === undefined || when === null || when === 'both') return ['failed', 'cancelled'];
	const named: readonly unknown[] = Array.isArray(when) ? when : [when];
	return CLEANUP_ENDS.filter((end) => named.includes(end));
}

/**
 * `when` for these ends, in the form the most readers understand: the words every version knows where they can say it, and a
 * list only with `handed-over` in it. A server from before that end refuses such a list, rather than leave the hand-over out.
 */
export function cleanupWhenOf(ends: readonly CleanupEnd[]): CleanupWhen {
	const named = CLEANUP_ENDS.filter((end) => ends.includes(end));
	if (named.length === 1 && named[0]) return named[0];
	return named.includes('handed-over') ? named : 'both';
}

/** Whether a clean-up runs after a run that ended `status`. */
export function cleanupRunsAfter(entry: Pick<WorkflowNode, 'config'>, status: string): boolean {
	return (cleanupEnds(entry.config.when) as readonly string[]).includes(status);
}

/** Whether the definition has a clean-up that runs after a hand-over, while a person may be at work where the run was. */
export function cleansUpAfterHandover(definition: Pick<WorkflowDefinition, 'nodes'>): boolean {
	const entry = cleanupEntryOf(definition);
	return entry !== null && cleanupRunsAfter(entry, 'handed-over');
}

/** The whole clean-up's time limit, in milliseconds. */
export function cleanupLimitMs(entry: Pick<WorkflowNode, 'config'>): number {
	const asked = entry.config.timeoutSec;
	const seconds = typeof asked === 'number' && Number.isFinite(asked) ? Math.min(CLEANUP_TIMEOUT_SEC.max, Math.max(CLEANUP_TIMEOUT_SEC.min, asked)) : CLEANUP_TIMEOUT_SEC.default;
	return seconds * 1_000;
}

/**
 * Why a node of `type` cannot be a clean-up step, in a sentence that says what to do
 * instead, or `null` when it can.
 */
export function cleanupKindRefusal(type: string): string | null {
	if (CLEANUP_STEP_TYPES.includes(type)) return null;
	if (type === 'approval') return 'A clean-up cannot ask a person: it runs after the run has ended. Use notify to tell someone instead';
	if (type === HANDOFF_TYPE) return 'A clean-up runs after the run has ended, so it cannot hand the run over. Use notify to tell someone instead';
	// ⚠ THE RUN'S CLAIMS ARE GONE BY THEN. Its leases end with the run, before the clean-up starts,
	// and a claim the run set ends with its lease: there is nothing to set it under, or to release.
	if (type === 'claim.set') return 'A clean-up cannot set a claim: a claim needs the run\'s lease on the session, and the lease ended with the run. Use claim.check to compare instead';
	// ⚠ THE RUN'S TAGS ARE GONE TOO: they live on the lease row and go with it.
	if (type === 'session.tag') return 'A clean-up has no tags to set: the run\'s tags on the session ended with its lease, before the clean-up started';
	if (type === 'claim.release') return 'A clean-up has no claim to release: the claims the run set ended with its lease on the session, before the clean-up started';
	if (type.startsWith('session.') || type.startsWith('agent.') || type === 'lease.release') {
		return type === 'agent.judge' || type === 'agent.run'
			? `A clean-up runs ${CLEANUP_STEP_TYPES.join(', ')}; ${type} is not one of them`
			: 'A clean-up cannot use a session: the run gives its sessions back when it ends. Run a command on a host (host.exec with hostId, or with session for the host of one of the run\'s picks) instead';
	}
	return `A clean-up runs ${CLEANUP_STEP_TYPES.join(', ')}; ${type} is not one of them`;
}

/**
 * A clean-up step's `session`: required where the step reads a session, and then a
 * `session.pick` of the run, never of the clean-up. The run gave the session back when it ended,
 * so the step reads it by name only: `claim.check` compares its claims, and `host.exec` runs on its host, with no lease.
 */
function cleanupSessionIssues(
	node: WorkflowNode,
	cleanup: ReadonlySet<string>,
	byId: ReadonlyMap<string, WorkflowNode>,
	path: string,
	at: { nodeId: string },
	issues: Issues,
): void {
	const named = node.config.session;
	if (named === undefined) {
		issues.add(`${path}.session`, 'SESSION_REF_REQUIRED', 'A clean-up step names the run\'s session.pick it reads (session): no pick runs in the clean-up', at);
	} else if (typeof named === 'string' && (byId.get(named)?.type !== 'session.pick' || cleanup.has(named))) {
		issues.add(`${path}.session`, 'SESSION_REF_INVALID', `${named} is not a session.pick of the run`, at);
	}
}

/** A graph as the run reads it: its nodes, its drawn edges and the default branches it declares. */
export type WorkflowGraph = Pick<WorkflowDefinition, 'nodes' | 'edges' | 'defaults'>;

const DEFAULT_EDGE_PREFIX = 'default:';

/** The id of the edge a default gives `nodeId` for `branch`. A drawn edge's id never holds a colon. */
export function defaultEdgeId(nodeId: string, branch: string): string {
	return `${DEFAULT_EDGE_PREFIX}${nodeId}:${branch}`;
}

/** Whether an edge is one a default gave, not one somebody drew. */
export function isDefaultEdge(edge: Pick<WorkflowEdge, 'id'>): boolean {
	return edge.id.startsWith(DEFAULT_EDGE_PREFIX);
}

/** An edge a step inherits, and whether its kind's default or the one for every step gave it. */
export interface InheritedEdge extends WorkflowEdge {
	scope: 'kind' | 'any';
}

function ownValue<T>(record: Readonly<Record<string, T>> | undefined, key: string): T | undefined {
	return record && Object.hasOwn(record, key) ? record[key] : undefined;
}

/**
 * A step a default may lead from or to: of the main graph, neither its trigger, a clean-up, nor a
 * step inside a repeat group (what those leave unhandled, the group takes on and its defaults decide).
 */
function mainStep(node: WorkflowNode, cleanup: ReadonlySet<string>): boolean {
	return !isTriggerType(node.type) && node.type !== CLEANUP_ENTRY_TYPE && !cleanup.has(node.id) && node.group === undefined;
}

/**
 * The edges `definition.defaults` gives its steps, one per step and branch, in node order. A
 * step's own edge for a branch wins, then its kind's default, then the one for every step; a
 * default whose target is not there, is not a main step, is the step itself or reaches it by
 * drawn edges is passed over, so the next one may apply.
 */
export function inheritedEdges(definition: WorkflowGraph): InheritedEdge[] {
	const defaults = definition.defaults;
	if (!defaults || (!defaults.any && !defaults.kinds)) return [];
	const byId = new Map(definition.nodes.map((node) => [node.id, node] as const));
	const cleanup = cleanupNodeIds(definition);
	const drawn = edgesBy(definition.edges, 'from');
	const reach = new Map<string, Set<string>>();
	const usable = (target: string | undefined, node: WorkflowNode): target is string => {
		const to = target === undefined ? undefined : byId.get(target);
		if (!to || to.id === node.id || !mainStep(to, cleanup)) return false;
		let reached = reach.get(to.id);
		if (!reached) {
			reached = reachedFrom(drawn, to.id);
			reach.set(to.id, reached);
		}
		return !reached.has(node.id);
	};
	const out: InheritedEdge[] = [];
	for (const node of definition.nodes) {
		if (!mainStep(node, cleanup) || node.type === HANDOFF_TYPE) continue;
		const own = new Set((drawn.get(node.id) ?? []).map((edge) => edge.when));
		for (const branch of edgeConditions(node, definition)) {
			if (branch === 'success' || own.has(branch)) continue;
			if (branch === 'failure' && node.onError === 'continue') continue;
			const byKind = ownValue(ownValue(defaults.kinds, node.type), branch);
			const forAny = ownValue(defaults.any, branch);
			const scope = usable(byKind, node) ? 'kind' : usable(forAny, node) ? 'any' : null;
			if (scope === null) continue;
			out.push({ id: defaultEdgeId(node.id, branch), from: node.id, to: (scope === 'kind' ? byKind : forAny) as string, when: branch, scope });
		}
	}
	return out;
}

/**
 * The edges a run follows: the drawn ones and those the defaults give. ⚠ THE ONE PLACE A DEFAULT
 * BECOMES AN EDGE. The validator, the engine (through `workflowFrontier` and the rest of the
 * runtime), the editor's marks and the run view all read the graph through this.
 */
export function effectiveEdges(definition: WorkflowGraph): WorkflowEdge[] {
	const inherited = inheritedEdges(definition);
	if (inherited.length === 0) return definition.edges;
	return [...definition.edges, ...inherited.map(({ id, from, to, when }) => ({ id, from, to, when }))];
}

/** The graph with its defaults turned into edges, and no defaults left to apply twice. */
export function effectiveGraph(definition: WorkflowGraph): Pick<WorkflowDefinition, 'nodes' | 'edges'> {
	return { nodes: definition.nodes, edges: effectiveEdges(definition) };
}

/**
 * Every node `nodeId` can be reached from, in no particular order, default branches included. A
 * step inside a repeat group comes after the group's node and the steps before it in the pass;
 * a step after a group comes after every step inside it.
 */
export function ancestorsOf(definition: WorkflowGraph, nodeId: string): Set<string> {
	return ancestorReader(definition)(nodeId);
}

/** `ancestorsOf` for many nodes of one graph: what leads into each node is read once, and each answer walks only that. */
function ancestorReader(definition: WorkflowGraph): (nodeId: string) => Set<string> {
	const incoming = new Map<string, string[]>();
	const link = (from: string, to: string): void => {
		const before = incoming.get(to);
		if (before) before.push(from);
		else incoming.set(to, [from]);
	};
	const isAgain = againEdges(definition);
	for (const edge of effectiveEdges(definition)) if (!isAgain(edge)) link(edge.from, edge.to);
	const groups = definition.nodes.filter((node) => node.type === REPEAT_TYPE);
	for (const group of groups) {
		const entry = repeatBody(definition, group.id).entry;
		if (entry !== null) link(group.id, entry);
	}
	return (nodeId) => {
		const seen = new Set<string>();
		const stack = [...(incoming.get(nodeId) ?? [])];
		while (stack.length > 0) {
			const next = stack.pop();
			if (next === undefined || seen.has(next)) continue;
			seen.add(next);
			stack.push(...(incoming.get(next) ?? []));
		}
		if (groups.length === 0) return seen;
		const inside = definition.nodes.find((node) => node.id === nodeId)?.group;
		for (const group of groups) {
			if (!seen.has(group.id) || group.id === inside) continue;
			for (const node of definition.nodes) if (node.group === group.id) seen.add(node.id);
		}
		return seen;
	};
}

/**
 * What comes before the nodes of one graph, for a caller that asks about many of them: `ancestorsOf` and `sessionNodeOf`
 * with the graph read once and each answer kept.
 *
 * ⚠ IT IS THE GRAPH AS IT WAS WHEN THIS WAS MADE. The editor changes a definition in place, so nothing keeps one of these
 * by definition: whoever needs it makes it, asks while the graph stays as it is, and lets it go.
 */
export interface GraphOrder {
	ancestors(nodeId: string): ReadonlySet<string>;
	sessionNode(node: WorkflowNode): string | null;
}

export function graphOrder(definition: WorkflowGraph): GraphOrder {
	const read = ancestorReader(definition);
	const known = new Map<string, Set<string>>();
	const picks = definition.nodes.filter((node) => node.type === 'session.pick');
	const ancestors = (nodeId: string): ReadonlySet<string> => {
		const before = known.get(nodeId) ?? read(nodeId);
		known.set(nodeId, before);
		return before;
	};
	return {
		ancestors,
		sessionNode: (node) => {
			const named = node.config.session;
			if (typeof named === 'string') return named;
			const before = picks.length === 0 ? null : ancestors(node.id);
			const mine = before === null ? [] : picks.filter((pick) => before.has(pick.id));
			return mine.length === 1 && mine[0] ? mine[0].id : null;
		},
	};
}

/**
 * The `session.pick` node a session node works on: the one it names, or the only one
 * before it. `null` when that is ambiguous or absent.
 */
export function sessionNodeOf(definition: WorkflowGraph, node: WorkflowNode): string | null {
	const named = node.config.session;
	return typeof named === 'string' ? named : graphOrder(definition).sessionNode(node);
}

function narrows(list: unknown): list is unknown[] {
	return Array.isArray(list) && list.length > 0;
}

/**
 * Whether a `session.pick` may look at a host: inside the workflow's `hostScope` and the
 * node's own `hostIds`/`tags`. An absent or empty list does not narrow; tags match when
 * the host carries any of them.
 *
 * ⚠ ONE RULE FOR THE ENGINE AND THE EDITOR. The engine picks sessions on these hosts and
 * the editor offers the AI CLIs these hosts reported; a second copy of the rule offers a
 * program the run then never finds a host for.
 */
export function hostInWorkflowScope(
	host: { id: string; tags: readonly string[] },
	scope: WorkflowDefinition['hostScope'],
	config: Record<string, unknown> = {},
): boolean {
	const within = (ids: unknown, tags: unknown): boolean => {
		if (narrows(ids) && !ids.includes(host.id)) return false;
		if (narrows(tags) && !tags.some((tag) => host.tags.includes(String(tag)))) return false;
		return true;
	};
	return within(scope?.hostIds, scope?.tags) && within(config.hostIds, config.tags);
}

// ---------------------------------------------------------------- parsing

class Issues {
	readonly list: WorkflowIssue[] = [];
	/** Reading a stored definition: a check that only got stricter after it was saved is the step's to make (`taskPatternIssue`). */
	stored = false;
	/** Some `session.pick` chooses an AI: an `agent.start` may leave `program` out, if its own pick does (`aiIssues`). Else it is refused as it always was. */
	picksAi = false;
	add(path: string, code: string, message: string, at: Pick<WorkflowIssue, 'nodeId' | 'edgeId' | 'over'> = {}): void {
		if (this.list.length < 200) this.list.push({ path, code, message, ...at });
	}
}

/** Refuses a definition that holds more than a limit allows, and says how many it has and how many are too many. */
function overLimit(issues: Issues, path: 'nodes' | 'edges' | 'description', code: string, count: number, what: string, limit: number = WORKFLOW_LIMITS[path]): void {
	if (count > limit) issues.add(path, code, `A workflow has at most ${limit} ${path === 'description' ? 'characters of description' : what}; this one has ${count}, ${count - limit} too many`, { over: { count, limit } });
}

function unknownKeys(value: Record<string, unknown>, allowed: readonly string[], path: string, issues: Issues, at: { nodeId?: string; edgeId?: string } = {}): void {
	for (const key of Object.keys(value)) {
		if (!allowed.includes(key)) issues.add(`${path}.${key}`, 'UNKNOWN_FIELD', `Unknown field ${key}`, at);
	}
}

function finiteNumber(value: unknown): value is number {
	return typeof value === 'number' && Number.isFinite(value);
}

function wholeNumber(value: unknown, min: number, max: number): boolean {
	return finiteNumber(value) && Number.isInteger(value) && value >= min && value <= max;
}

function checkTemplate(text: string, path: string, issues: Issues, at: { nodeId?: string }): void {
	const parsed = templatePaths(text);
	if (!parsed.ok) issues.add(path, 'TEMPLATE_SYNTAX', parsed.message, at);
}

/** Whether a setting's templates are not looked at here: it was plain text when the definition may have been saved (`plainBefore`). */
function loadsAsPlain(field: WorkflowField, issues: Issues): boolean {
	return issues.stored && field.plainBefore === true;
}

function parseField(
	name: string,
	field: WorkflowField,
	value: unknown,
	path: string,
	issues: Issues,
	at: { nodeId: string },
	siblings: Record<string, WorkflowField> = {},
): void {
	const fieldPath = `${path}.${name}`;
	if (value === undefined) {
		if (field.required) issues.add(fieldPath, 'FIELD_REQUIRED', `${name} is required`, at);
		return;
	}
	const max = field.maxLength ?? 4_000;
	switch (field.kind) {
		case 'string':
		case 'template':
		case 'sessionRef':
		case 'nodeRef':
			if (typeof value !== 'string' || value.length === 0 || value.length > max) {
				issues.add(fieldPath, 'FIELD_INVALID', `${name} must be text of 1 to ${max} characters`, at);
				return;
			}
			if (field.pattern && !field.pattern.test(value)) issues.add(fieldPath, 'FIELD_INVALID', `${name} has characters it may not contain`, at);
			if (field.kind === 'template' && !loadsAsPlain(field, issues)) checkTemplate(value, fieldPath, issues, at);
			return;
		case 'number':
			if (!wholeNumber(value, field.min ?? 0, field.max ?? Number.MAX_SAFE_INTEGER)) {
				issues.add(fieldPath, 'FIELD_INVALID', `${name} must be a whole number from ${field.min ?? 0} to ${field.max ?? Number.MAX_SAFE_INTEGER}`, at);
			}
			return;
		case 'boolean':
			if (typeof value !== 'boolean') issues.add(fieldPath, 'FIELD_INVALID', `${name} must be true or false`, at);
			return;
		case 'enum':
			if (typeof value !== 'string' || !(field.values ?? []).includes(value)) {
				issues.add(fieldPath, 'FIELD_INVALID', `${name} must be one of ${(field.values ?? []).join(', ')}`, at);
			}
			return;
		case 'runEnds': {
			const ends = field.values ?? [];
			if (typeof value === 'string' && (value === 'both' || ends.includes(value))) return;
			const listed: readonly unknown[] = Array.isArray(value) ? value : [];
			if (listed.length === 0 || new Set(listed).size !== listed.length || !listed.every((end) => typeof end === 'string' && ends.includes(end))) {
				issues.add(fieldPath, 'FIELD_INVALID', `${name} is one of ${ends.join(', ')}, both (${ends.slice(0, 2).join(' and ')}), or a list of the first ${ends.length}, each once`, at);
			}
			return;
		}
		case 'strings':
		case 'templates':
			if (!Array.isArray(value) || value.length > max) {
				issues.add(fieldPath, 'FIELD_INVALID', `${name} must be a list of at most ${max} items`, at);
				return;
			}
			value.forEach((item, index) => {
				if (typeof item !== 'string' || item.length > 4_000 || (field.kind === 'strings' && item.length === 0)) {
					issues.add(`${fieldPath}[${index}]`, 'FIELD_INVALID', `${name} holds text items`, at);
				} else if (field.pattern && !field.pattern.test(item)) {
					issues.add(`${fieldPath}[${index}]`, 'FIELD_INVALID', `${name} has an item it may not contain`, at);
				} else if (field.kind === 'templates' && !loadsAsPlain(field, issues)) {
					checkTemplate(item, `${fieldPath}[${index}]`, issues, at);
				}
			});
			return;
		case 'choices': {
			const min = field.min ?? 1;
			const top = field.max ?? Number.MAX_SAFE_INTEGER;
			const items = Array.isArray(value) ? value : [value];
			if ((Array.isArray(value) && (value.length === 0 || value.length > max)) || !items.every((item) => wholeNumber(item, min, top))) {
				issues.add(fieldPath, 'FIELD_INVALID', `${name} is a whole number from ${min} to ${top}, or a list of 1 to ${max} of them`, at);
			}
			return;
		}
		case 'json': {
			if (!plainJson(value)) {
				issues.add(fieldPath, 'FIELD_INVALID', `${name} must be JSON no deeper than ${JSON_DEPTH}`, at);
				return;
			}
			if (JSON.stringify(value).length > max) {
				issues.add(fieldPath, 'FIELD_INVALID', `${name} must be at most ${max} characters of JSON`, at);
				return;
			}
			for (const text of jsonStrings(value)) checkTemplate(text, fieldPath, issues, at);
			return;
		}
		case 'options': {
			if (!Array.isArray(value) || value.length === 0 || value.length > max) {
				issues.add(fieldPath, 'FIELD_INVALID', `${name} must list 1 to ${max} options`, at);
				return;
			}
			const seen = new Set<string>();
			value.forEach((option, index) => {
				const optionPath = `${fieldPath}[${index}]`;
				if (!isRecord(option)) {
					issues.add(optionPath, 'FIELD_INVALID', 'An option is { id, label }', at);
					return;
				}
				unknownKeys(option, ['id', 'label', 'labels', 'grants'], optionPath, issues, at);
				if (typeof option.id !== 'string' || !OPTION_ID_PATTERN.test(option.id) || (BASE_CONDITIONS as readonly string[]).includes(option.id)) {
					issues.add(`${optionPath}.id`, 'FIELD_INVALID', 'An option id is lowercase letters, digits, - and _, and not success or failure', at);
				} else if (seen.has(option.id)) {
					issues.add(`${optionPath}.id`, 'DUPLICATE_ID', `Option ${option.id} appears twice`, at);
				} else {
					seen.add(option.id);
				}
				if (typeof option.label !== 'string' || option.label.length === 0 || option.label.length > OPTION_LABEL_LIMIT) {
					issues.add(`${optionPath}.label`, 'FIELD_INVALID', `An option label is 1 to ${OPTION_LABEL_LIMIT} characters`, at);
				}
				if (option.labels !== undefined) optionLabelsIssues(option.labels, `${optionPath}.labels`, issues, at);
				if (option.grants !== undefined) grantsIssues(option.grants, `${optionPath}.grants`, issues, at);
			});
			return;
		}
		case 'aiLabels': {
			if (!Array.isArray(value) || value.length === 0 || value.length > max) {
				issues.add(fieldPath, 'FIELD_INVALID', `${name} must list 1 to ${max} pairs of a label and an AI`, at);
				return;
			}
			const seen = new Set<string>();
			value.forEach((pair, index) => {
				const pairPath = `${fieldPath}[${index}]`;
				if (!isRecord(pair)) {
					issues.add(pairPath, 'FIELD_INVALID', 'A pair is { label, ai }', at);
					return;
				}
				unknownKeys(pair, ['label', 'ai'], pairPath, issues, at);
				if (typeof pair.label !== 'string' || pair.label.trim() === '' || pair.label.length > AI_LABEL_TEXT_MAX) issues.add(`${pairPath}.label`, 'FIELD_INVALID', `A label is 1 to ${AI_LABEL_TEXT_MAX} characters`, at);
				else if (seen.has(sameLabel(pair.label))) issues.add(`${pairPath}.label`, 'AI_LABEL_TWICE', `The label ${pair.label} is listed twice, and only the first would count`, at);
				else seen.add(sameLabel(pair.label));
				if (typeof pair.ai !== 'string' || !AI_KEY_PATTERN.test(pair.ai)) issues.add(`${pairPath}.ai`, 'FIELD_INVALID', 'ai is the name of an AI or a list of them', at);
			});
			return;
		}
		case 'judgeChoices': {
			if (!Array.isArray(value) || value.length < JUDGE_CHOICES_MIN || value.length > max) {
				issues.add(fieldPath, 'FIELD_INVALID', `${name} must list ${JUDGE_CHOICES_MIN} to ${max} choices`, at);
				return;
			}
			const seen = new Set<string>();
			value.forEach((choice, index) => {
				const choicePath = `${fieldPath}[${index}]`;
				if (!isRecord(choice)) {
					issues.add(choicePath, 'FIELD_INVALID', 'A choice is { id, description, label?, labels? }', at);
					return;
				}
				// `label` and `labels` are what a person reads on the branch, shaped as an approval
				// option's; the id stays the branch's name and the word the model answers with.
				unknownKeys(choice, ['id', 'description', 'label', 'labels', 'unanimous'], choicePath, issues, at);
				if (choice.unanimous !== undefined && choice.unanimous !== true) {
					issues.add(`${choicePath}.unanimous`, 'FIELD_INVALID', 'unanimous is true, or left out', at);
				}
				if (typeof choice.id !== 'string' || !WORKFLOW_PROGRAM_PATTERN.test(choice.id) || (BASE_CONDITIONS as readonly string[]).includes(choice.id)) {
					issues.add(`${choicePath}.id`, 'FIELD_INVALID', 'A choice id is lowercase letters, digits and -, starts with a letter, and is not success or failure', at);
				} else if (seen.has(choice.id)) {
					issues.add(`${choicePath}.id`, 'DUPLICATE_ID', `Choice ${choice.id} appears twice`, at);
				} else {
					seen.add(choice.id);
				}
				if (typeof choice.description !== 'string' || choice.description.length === 0 || choice.description.length > JUDGE_DESCRIPTION_MAX) {
					issues.add(`${choicePath}.description`, 'FIELD_INVALID', `A choice description is 1 to ${JUDGE_DESCRIPTION_MAX} characters`, at);
				}
				if (choice.label !== undefined && (typeof choice.label !== 'string' || choice.label.length === 0 || choice.label.length > OPTION_LABEL_LIMIT)) {
					issues.add(`${choicePath}.label`, 'FIELD_INVALID', `A choice label is 1 to ${OPTION_LABEL_LIMIT} characters`, at);
				}
				if (choice.labels !== undefined) optionLabelsIssues(choice.labels, `${choicePath}.labels`, issues, at);
			});
			return;
		}
		case 'taskOutcomes': {
			if (!Array.isArray(value) || value.length === 0 || value.length > max) {
				issues.add(fieldPath, 'FIELD_INVALID', `${name} must list 1 to ${max} outcomes`, at);
				return;
			}
			const seen = new Set<string>();
			const builtIn: readonly string[] = [...BASE_CONDITIONS, TASK_NO_RESULT, 'idle', ...TASK_WAIT_BRANCHES];
			value.forEach((outcome, index) => {
				const outcomePath = `${fieldPath}[${index}]`;
				if (!isRecord(outcome)) {
					issues.add(outcomePath, 'FIELD_INVALID', 'An outcome is { name, pattern, labels? }', at);
					return;
				}
				unknownKeys(outcome, ['name', 'pattern', 'labels'], outcomePath, issues, at);
				if (outcome.labels !== undefined) optionLabelsIssues(outcome.labels, `${outcomePath}.labels`, issues, at);
				if (typeof outcome.name !== 'string' || !TASK_OUTCOME_PATTERN.test(outcome.name) || builtIn.includes(outcome.name)) {
					issues.add(`${outcomePath}.name`, 'TASK_OUTCOME_NAME', `An outcome's name is lowercase letters, digits and -, starts with a letter, is at most 32 characters, and is not ${builtIn.join(', ')}`, at);
				} else if (seen.has(outcome.name)) {
					issues.add(`${outcomePath}.name`, 'DUPLICATE_ID', `Outcome ${outcome.name} appears twice`, at);
				} else {
					seen.add(outcome.name);
				}
				const problem = typeof outcome.pattern !== 'string' ? 'An outcome has a pattern' : issues.stored ? null : taskPatternIssue(outcome.pattern);
				if (problem) issues.add(`${outcomePath}.pattern`, 'TASK_PATTERN_INVALID', problem, at);
			});
			return;
		}
		case 'execOutcomes': {
			if (!Array.isArray(value) || value.length === 0) {
				issues.add(fieldPath, 'FIELD_INVALID', `${name} must list 1 to ${max} outcomes`, at);
				return;
			}
			if (value.length > max) {
				issues.add(fieldPath, 'EXEC_OUTCOMES_TOO_MANY', `A command has at most ${max} outcomes`, at);
				return;
			}
			const seen = new Set<string>();
			value.forEach((outcome, index) => {
				const outcomePath = `${fieldPath}[${index}]`;
				if (!isRecord(outcome)) {
					issues.add(outcomePath, 'FIELD_INVALID', 'An outcome is { name, when, set?, labels? }', at);
					return;
				}
				unknownKeys(outcome, ['name', 'when', 'set', 'labels'], outcomePath, issues, at);
				if (outcome.labels !== undefined) optionLabelsIssues(outcome.labels, `${outcomePath}.labels`, issues, at);
				if (typeof outcome.name !== 'string' || !EXEC_OUTCOME_NAME_PATTERN.test(outcome.name)) {
					issues.add(`${outcomePath}.name`, 'EXEC_OUTCOME_NAME', "An outcome's name starts with a lowercase letter and holds lowercase letters, digits and dashes, at most 32 characters", at);
				} else if ((EXEC_BUILT_IN_BRANCHES as readonly string[]).includes(outcome.name)) {
					issues.add(`${outcomePath}.name`, 'EXEC_OUTCOME_RESERVED', `An outcome cannot be named ${EXEC_BUILT_IN_BRANCHES.join(' or ')}: every command has those branches`, at);
				} else if (seen.has(outcome.name)) {
					issues.add(`${outcomePath}.name`, 'EXEC_OUTCOME_DUPLICATE', `Outcome ${outcome.name} appears twice`, at);
				} else {
					seen.add(outcome.name);
				}
				const whenPath = `${outcomePath}.when`;
				const when = outcome.when;
				if (!isRecord(when)) {
					issues.add(whenPath, 'EXEC_OUTCOME_WHEN', 'An outcome says when it is taken: an exit code, a pattern for the first line of the output, or both', at);
				} else {
					unknownKeys(when, ['exit', 'match'], whenPath, issues, at);
					if (when.exit === undefined && when.match === undefined) {
						issues.add(whenPath, 'EXEC_OUTCOME_WHEN', 'An outcome says when it is taken: an exit code, a pattern for the first line of the output, or both', at);
					}
					if (when.exit !== undefined) {
						const codes = Array.isArray(when.exit) ? when.exit : [when.exit];
						if (codes.length === 0 || codes.length > EXEC_EXIT_CODES_MAX || !codes.every((code) => wholeNumber(code, 0, EXEC_EXIT_MAX))) {
							issues.add(`${whenPath}.exit`, 'EXEC_OUTCOME_EXIT', `An exit code is a whole number from 0 to ${EXEC_EXIT_MAX}, or a list of 1 to ${EXEC_EXIT_CODES_MAX} of them`, at);
						}
					}
					if (when.match !== undefined) {
						const problem = typeof when.match !== 'string' ? 'An outcome has a pattern' : issues.stored ? null : execPatternIssue(when.match);
						if (problem) issues.add(`${whenPath}.match`, 'EXEC_OUTCOME_PATTERN', problem, at);
					}
				}
				if (outcome.set === undefined) return;
				const setPath = `${outcomePath}.set`;
				if (!isRecord(outcome.set)) {
					issues.add(setPath, 'FIELD_INVALID', 'set is { name: template }', at);
					return;
				}
				const entries = Object.entries(outcome.set);
				if (entries.length > EXEC_VALUES_MAX) issues.add(setPath, 'EXEC_VALUES_TOO_MANY', `An outcome sets at most ${EXEC_VALUES_MAX} values`, at);
				for (const [key, template] of entries.slice(0, EXEC_VALUES_MAX)) {
					if (!EXEC_VALUE_NAME_PATTERN.test(key)) {
						issues.add(`${setPath}.${key}`, 'EXEC_VALUE_NAME', "A value's name starts with a lowercase letter and holds lowercase letters, digits, dashes and underscores, at most 32 characters", at);
					} else if (typeof template !== 'string' || [...template].length > EXEC_VALUE_TEMPLATE_MAX) {
						issues.add(`${setPath}.${key}`, 'EXEC_VALUE_TEMPLATE', `A value is text of at most ${EXEC_VALUE_TEMPLATE_MAX} characters`, at);
					} else {
						checkTemplate(template, `${setPath}.${key}`, issues, at);
					}
				}
			});
			return;
		}
		case 'checkRules': {
			if (!Array.isArray(value) || value.length === 0 || value.length > max) {
				issues.add(fieldPath, 'FIELD_INVALID', `${name} must list 1 to ${max} rules`, at);
				return;
			}
			const seen = new Set<string>();
			value.forEach((rule, index) => {
				const rulePath = `${fieldPath}[${index}]`;
				if (!isRecord(rule)) {
					issues.add(rulePath, 'FIELD_INVALID', 'A rule is { id, kind, … }', at);
					return;
				}
				unknownKeys(rule, checkRuleFields(rule.kind, rule.test), rulePath, issues, at);
				for (const problem of checkRuleProblems(rule)) {
					issues.add(problem.field === null ? rulePath : `${rulePath}.${problem.field}`, problem.code, problem.message, at);
				}
				if (typeof rule.id === 'string') {
					if (seen.has(rule.id)) issues.add(`${rulePath}.id`, 'DUPLICATE_ID', `Rule ${rule.id} appears twice`, at);
					seen.add(rule.id);
				}
			});
			return;
		}
		case 'stateValues':
			// The names are looked at with the whole definition (`stateProblems`); here only that the texts are templates.
			for (const [entry, text] of stateValueEntries(value)) checkTemplate(text, `${fieldPath}.${entry}`, issues, at);
			return;
		case 'stateFilter':
		case 'stageRule':
			return;
		case 'issueProjects':
			for (const problem of issueProjectsProblems(value)) issues.add(`${fieldPath}${problem.at}`, problem.code, problem.message, { ...at, ...(problem.over ? { over: problem.over } : {}) });
			return;
		case 'skip': {
			if (!isRecord(value)) {
				issues.add(fieldPath, 'FIELD_INVALID', `${name} is { held, maxAttempts, cooldownMinutes }`, at);
				return;
			}
			unknownKeys(value, ['held', 'maxAttempts', 'cooldownMinutes', ...ISSUE_SKIP_CHECKED_KEYS], fieldPath, issues, at);
			for (const problem of issueSkipProblems(value)) issues.add(`${fieldPath}.${problem.field}`, 'FIELD_INVALID', problem.message, at);
			if (value.held !== undefined && !(ISSUE_SKIP_HELD as readonly unknown[]).includes(value.held)) {
				issues.add(`${fieldPath}.held`, 'FIELD_INVALID', `held must be one of ${ISSUE_SKIP_HELD.join(', ')}`, at);
			}
			const { maxAttempts, cooldownMinutes } = ISSUE_SKIP_LIMITS;
			if (value.maxAttempts !== undefined && !wholeNumber(value.maxAttempts, maxAttempts.min, maxAttempts.max)) {
				issues.add(`${fieldPath}.maxAttempts`, 'FIELD_INVALID', `maxAttempts must be a whole number from ${maxAttempts.min} to ${maxAttempts.max}`, at);
			}
			if (value.cooldownMinutes !== undefined && !wholeNumber(value.cooldownMinutes, cooldownMinutes.min, cooldownMinutes.max)) {
				issues.add(`${fieldPath}.cooldownMinutes`, 'FIELD_INVALID', `cooldownMinutes must be a whole number from ${cooldownMinutes.min} to ${cooldownMinutes.max}`, at);
			}
			return;
		}
		case 'questions': {
			for (const problem of questionsProblems(value)) {
				issues.add(problem.field === null ? fieldPath : `${fieldPath}.${problem.field}`, 'FIELD_INVALID', problem.message, at);
			}
			if (isRecord(value) && typeof value.rules === 'string' && value.rules.length <= QUESTIONS_RULES_MAX) checkTemplate(value.rules, `${fieldPath}.rules`, issues, at);
			return;
		}
		case 'save': {
			if (!isRecord(value)) {
				issues.add(fieldPath, 'FIELD_INVALID', `${name} is { folder, attachments, maxFileMiB, maxFiles, keep }`, at);
				return;
			}
			unknownKeys(value, ['folder', 'attachments', 'maxFileMiB', 'maxFiles', 'keep'], fieldPath, issues, at);
			if (value.folder !== undefined) {
				if (typeof value.folder !== 'string' || value.folder === '' || value.folder.length > ISSUE_SAVE_LIMITS.folder) {
					issues.add(`${fieldPath}.folder`, 'FIELD_INVALID', `folder is a path of 1 to ${ISSUE_SAVE_LIMITS.folder} characters`, at);
				} else if (!saveFolderShape(value.folder)) {
					issues.add(`${fieldPath}.folder`, 'FIELD_INVALID', 'folder is relative to the home folder: no leading /, no .. and no empty part', at);
				} else {
					checkTemplate(value.folder, `${fieldPath}.folder`, issues, at);
				}
			}
			if (value.attachments !== undefined && typeof value.attachments !== 'boolean') {
				issues.add(`${fieldPath}.attachments`, 'FIELD_INVALID', 'attachments is true or false', at);
			}
			const { maxFileMiB, maxFiles } = ISSUE_SAVE_LIMITS;
			if (value.maxFileMiB !== undefined && !wholeNumber(value.maxFileMiB, maxFileMiB.min, maxFileMiB.max)) {
				issues.add(`${fieldPath}.maxFileMiB`, 'FIELD_INVALID', `maxFileMiB must be a whole number from ${maxFileMiB.min} to ${maxFileMiB.max}`, at);
			}
			if (value.maxFiles !== undefined && !wholeNumber(value.maxFiles, maxFiles.min, maxFiles.max)) {
				issues.add(`${fieldPath}.maxFiles`, 'FIELD_INVALID', `maxFiles must be a whole number from ${maxFiles.min} to ${maxFiles.max}`, at);
			}
			if (value.keep !== undefined && !(ISSUE_SAVE_KEEPS as readonly unknown[]).includes(value.keep)) {
				issues.add(`${fieldPath}.keep`, 'FIELD_INVALID', `keep is one of ${ISSUE_SAVE_KEEPS.join(', ')}`, at);
			}
			return;
		}
		case 'facts': {
			if (!Array.isArray(value) || value.length > max) {
				issues.add(fieldPath, 'FIELD_INVALID', `${name} must list at most ${max} facts`, at);
				return;
			}
			value.forEach((fact, index) => {
				const factPath = `${fieldPath}[${index}]`;
				if (!isRecord(fact)) {
					issues.add(factPath, 'FIELD_INVALID', 'A fact is { label, value, labels? }', at);
					return;
				}
				unknownKeys(fact, ['label', 'labels', 'value'], factPath, issues, at);
				if (typeof fact.label !== 'string' || fact.label.trim().length === 0 || fact.label.length > OPTION_LABEL_LIMIT) {
					issues.add(`${factPath}.label`, 'FIELD_INVALID', `A fact's label is 1 to ${OPTION_LABEL_LIMIT} characters`, at);
				}
				if (fact.labels !== undefined) optionLabelsIssues(fact.labels, `${factPath}.labels`, issues, at);
				if (typeof fact.value !== 'string' || fact.value.trim().length === 0 || fact.value.length > APPROVAL_FACT_TEMPLATE_MAX) {
					issues.add(`${factPath}.value`, 'FIELD_INVALID', `A fact's value is 1 to ${APPROVAL_FACT_TEMPLATE_MAX} characters`, at);
				} else {
					checkTemplate(fact.value, `${factPath}.value`, issues, at);
				}
			});
			return;
		}
		case 'approvers': {
			if (!Array.isArray(value) || value.length > max) {
				issues.add(fieldPath, 'FIELD_INVALID', `${name} must name at most ${max} members`, at);
				return;
			}
			const seen = new Set<string>();
			value.forEach((id, index) => {
				if (typeof id !== 'string' || !APPROVER_ID_PATTERN.test(id)) {
					issues.add(`${fieldPath}[${index}]`, 'FIELD_INVALID', "An approver is a member's user id", at);
				} else if (seen.has(id)) {
					issues.add(`${fieldPath}[${index}]`, 'DUPLICATE_ID', `Approver ${id} appears twice`, at);
				} else {
					seen.add(id);
				}
			});
			return;
		}
		case 'localized': {
			if (!isRecord(value) || Object.keys(value).length > max) {
				issues.add(fieldPath, 'FIELD_INVALID', `${name} maps at most ${max} languages to their words`, at);
				return;
			}
			const targets = field.values ?? [];
			for (const [language, words] of Object.entries(value)) {
				const languagePath = `${fieldPath}.${language}`;
				if (!WORKFLOW_LANGUAGE_PATTERN.test(language)) {
					issues.add(languagePath, 'FIELD_INVALID', 'A language is a two- or three-letter code such as ko', at);
					continue;
				}
				if (!isRecord(words)) {
					issues.add(languagePath, 'FIELD_INVALID', `${name}.${language} is { ${targets.join(', ')} }`, at);
					continue;
				}
				unknownKeys(words, targets, languagePath, issues, at);
				for (const target of targets) {
					const text = words[target];
					if (text === undefined) continue;
					const limit = siblings[target]?.maxLength ?? 4_000;
					if (typeof text !== 'string' || text.length === 0 || text.length > limit) {
						issues.add(`${languagePath}.${target}`, 'FIELD_INVALID', `${target} must be text of 1 to ${limit} characters`, at);
					} else {
						checkTemplate(text, `${languagePath}.${target}`, issues, at);
					}
				}
			}
			return;
		}
	}
}

/** An option's labels in more languages, by language code: `{ ko: "…" }`. */
function grantsIssues(grants: unknown, path: string, issues: Issues, at: { nodeId: string }): void {
	if (!Array.isArray(grants) || grants.length === 0 || grants.length > LEASE_GRANTS_MAX) {
		issues.add(path, 'GRANTS_INVALID', `An option grants 1 to ${LEASE_GRANTS_MAX} permissions; leave grants out for none`, at);
		return;
	}
	const seen = new Set<string>();
	grants.forEach((grant, index) => {
		if (typeof grant !== 'string' || !LEASE_GRANT_PATTERN.test(grant)) {
			issues.add(`${path}[${index}]`, 'GRANT_NAME_INVALID', 'A permission name is lowercase letters, digits and -, starts with a letter, and is at most 32 characters', at);
		} else if (seen.has(grant)) {
			issues.add(`${path}[${index}]`, 'DUPLICATE_ID', `Permission ${grant} appears twice`, at);
		} else {
			seen.add(grant);
		}
	});
}

/**
 * The permissions each option of an approval attaches, by option id; options that grant
 * nothing are left out. What an approval's config says, checked or not.
 */
export function approvalGrants(config: Record<string, unknown>): Map<string, string[]> {
	const grants = new Map<string, string[]>();
	if (!Array.isArray(config.options)) return grants;
	for (const option of config.options) {
		const names = approvalOptionGrants(option);
		if (isRecord(option) && typeof option.id === 'string' && names.length > 0) grants.set(option.id, names);
	}
	return grants;
}

/** The permissions one approval option grants; none for anything that is not an option with grants. */
export function approvalOptionGrants(option: unknown): string[] {
	if (!isRecord(option) || !Array.isArray(option.grants)) return [];
	return option.grants.filter((grant): grant is string => typeof grant === 'string');
}

/** When an approval reminds people, in milliseconds from when it started waiting. */
export interface ApprovalReminders {
	firstMs: number;
	/** Between one reminder and the next; null when it sends one. */
	everyMs: number | null;
	times: number;
}

/** What an approval's config says about time: its own time limit, and its reminders. Null for each it does not set. */
export interface ApprovalTiming {
	limitMs: number | null;
	reminders: ApprovalReminders | null;
}

function minutes(value: unknown): number | null {
	return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value * 60_000 : null;
}

/**
 * An approval's time limit and reminders, as its config sets them. ⚠ AN APPROVAL WITHOUT EITHER
 * IS ONE STORED BEFORE THEY EXISTED: it waits as it always did (`timeoutMs`, else seven days),
 * sends one notice and fails with `APPROVAL_TIMEOUT`. `remindTimes` is one when not given.
 */
export function approvalTiming(config: Record<string, unknown>): ApprovalTiming {
	const firstMs = minutes(config.remindAfterMinutes);
	const times = typeof config.remindTimes === 'number' && Number.isInteger(config.remindTimes) && config.remindTimes > 0 ? Math.min(config.remindTimes, APPROVAL_REMINDERS_MAX) : 1;
	const everyMs = minutes(config.remindEveryMinutes);
	return {
		limitMs: minutes(config.timeLimitMinutes),
		reminders: firstMs === null ? null : { firstMs, everyMs: times > 1 ? everyMs : null, times: times > 1 && everyMs === null ? 1 : times },
	};
}

/**
 * When reminder `sent + 1` is due, in epoch milliseconds, or null when there is none to send.
 *
 * ⚠ NEVER A BURST. Each reminder is due on its schedule (`startedAt + firstMs + n × everyMs`) but
 * never sooner than `everyMs` after the last one went out, so after a server was down through
 * several of them one late reminder goes out and the next keeps its spacing from that one.
 */
export function nextApprovalReminder(reminders: ApprovalReminders, startedAt: number, sent: number, lastAt: number | null): number | null {
	if (sent >= reminders.times) return null;
	if (sent === 0) return startedAt + reminders.firstMs;
	if (reminders.everyMs === null) return null;
	const scheduled = startedAt + reminders.firstMs + sent * reminders.everyMs;
	return lastAt === null ? scheduled : Math.max(scheduled, lastAt + reminders.everyMs);
}

/**
 * What is wrong with a judge's settings about its answers together. Answers that can split need somewhere to go, and that
 * choice cannot itself ask for every answer; for one answer those settings mean nothing, so a forgotten `votes` is said.
 */
function judgeVoteIssues(config: Record<string, unknown>, path: string, at: { nodeId: string }, issues: Issues): void {
	const choices = Array.isArray(config.choices) ? config.choices.filter(isRecord) : [];
	if (config.votes === undefined || config.votes === 1) {
		if (config.undecided !== undefined) issues.add(`${path}.undecided`, 'FIELD_INVALID', 'undecided is for a judge that asks more than once (votes)', at);
		choices.forEach((choice, index) => {
			if (choice.unanimous === true) issues.add(`${path}.choices[${index}].unanimous`, 'FIELD_INVALID', 'unanimous is for a judge that asks more than once (votes)', at);
		});
		return;
	}
	// Outside 1 to 5 the field itself is refused, and nothing more can be said.
	if (!wholeNumber(config.votes, 2, JUDGE_VOTES_MAX)) return;
	if (config.undecided === undefined) {
		issues.add(`${path}.undecided`, 'JUDGE_UNDECIDED_REQUIRED', 'A judge that asks more than once names the choice taken when the answers decide nothing (undecided)', at);
		return;
	}
	const chosen = choices.find((choice) => choice.id === config.undecided);
	if (!chosen || chosen.unanimous === true) {
		issues.add(`${path}.undecided`, 'JUDGE_UNDECIDED_INVALID', 'undecided names one of the choices, and not one that needs every answer (unanimous)', at);
	}
}

/**
 * What is wrong with an approval's time settings together: each is in bounds on its own, but a
 * time limit beside the step's own timeout, a reminder without its first time or its spacing, a
 * first reminder no earlier than the wait ends, and an answer called `timeout` are not.
 */
function approvalTimingIssues(node: WorkflowNode, path: string, at: { nodeId: string }, issues: Issues): void {
	const config = node.config;
	const positive = (value: unknown): number | null => (typeof value === 'number' && value >= 1 ? value : null);
	const limit = positive(config.timeLimitMinutes);
	if (limit !== null && node.timeoutMs !== undefined) {
		issues.add(`${path}.timeLimitMinutes`, 'TIME_LIMIT_WITH_TIMEOUT', 'Set the approval\'s time limit or the step\'s timeoutMs, not both', at);
	}
	const after = positive(config.remindAfterMinutes);
	if (config.remindAfterMinutes === undefined && (config.remindEveryMinutes !== undefined || config.remindTimes !== undefined)) {
		issues.add(`${path}.remindAfterMinutes`, 'REMIND_INCOMPLETE', 'Say when the first reminder goes out (remindAfterMinutes)', at);
	}
	if (typeof config.remindTimes === 'number' && config.remindTimes > 1 && config.remindEveryMinutes === undefined) {
		issues.add(`${path}.remindEveryMinutes`, 'REMIND_INCOMPLETE', 'More than one reminder needs the minutes between them (remindEveryMinutes)', at);
	}
	const waits = limit ?? (node.timeoutMs !== undefined ? node.timeoutMs / 60_000 : APPROVAL_DEFAULT_WAIT_MS / 60_000);
	if (after !== null && after >= waits) {
		issues.add(`${path}.remindAfterMinutes`, 'REMIND_AFTER_LIMIT', 'The first reminder would go out after the approval stops waiting', at);
	}
	if (limit !== null && Array.isArray(config.options)) {
		config.options.forEach((option, index) => {
			if (isRecord(option) && option.id === APPROVAL_TIMEOUT_BRANCH) {
				issues.add(`${path}.options[${index}].id`, 'TIMEOUT_OPTION_ID', 'With a time limit, timeout is the branch it takes; name this answer something else', at);
			}
		});
	}
}

/** A notify step's key and its minimum interval go together: one without the other holds nothing back. */
function notifyHoldIssues(config: Record<string, unknown>, path: string, at: { nodeId: string }, issues: Issues): void {
	const key = config.key !== undefined;
	const interval = config.minIntervalMinutes !== undefined;
	if (key && !interval) issues.add(`${path}.minIntervalMinutes`, 'NOTIFY_HOLD_INCOMPLETE', 'A key needs the minutes to hold it back (minIntervalMinutes)', at);
	if (interval && !key) issues.add(`${path}.key`, 'NOTIFY_HOLD_INCOMPLETE', 'A minimum interval needs the key it applies to (key)', at);
}

function optionLabelsIssues(labels: unknown, path: string, issues: Issues, at: { nodeId: string }): void {
	if (!isRecord(labels) || Object.keys(labels).length > WORKFLOW_LANGUAGE_LIMIT) {
		issues.add(path, 'FIELD_INVALID', `An option's labels map at most ${WORKFLOW_LANGUAGE_LIMIT} languages to a label`, at);
		return;
	}
	for (const [language, label] of Object.entries(labels)) {
		if (!WORKFLOW_LANGUAGE_PATTERN.test(language)) {
			issues.add(`${path}.${language}`, 'FIELD_INVALID', 'A language is a two- or three-letter code such as ko', at);
		} else if (typeof label !== 'string' || label.length === 0 || label.length > OPTION_LABEL_LIMIT) {
			issues.add(`${path}.${language}`, 'FIELD_INVALID', `An option label is 1 to ${OPTION_LABEL_LIMIT} characters`, at);
		}
	}
}

function parseInputs(value: unknown, issues: Issues): WorkflowInput[] {
	if (value === undefined) return [];
	if (!Array.isArray(value) || value.length > WORKFLOW_LIMITS.inputs) {
		issues.add('inputs', 'FIELD_INVALID', `inputs must be a list of at most ${WORKFLOW_LIMITS.inputs}`);
		return [];
	}
	const keys = new Set<string>();
	const out: WorkflowInput[] = [];
	value.forEach((input, index) => {
		const path = `inputs[${index}]`;
		if (!isRecord(input)) {
			issues.add(path, 'FIELD_INVALID', 'An input is an object');
			return;
		}
		unknownKeys(input, ['key', 'label', 'type', 'required', 'default', 'options'], path, issues);
		const { key, label, type } = input;
		if (typeof key !== 'string' || !INPUT_KEY_PATTERN.test(key)) {
			issues.add(`${path}.key`, 'FIELD_INVALID', 'An input key is a letter or _ followed by letters, digits or _');
			return;
		}
		if (keys.has(key)) issues.add(`${path}.key`, 'DUPLICATE_ID', `Input ${key} appears twice`);
		keys.add(key);
		if (typeof label !== 'string' || label.length === 0 || label.length > 120) issues.add(`${path}.label`, 'FIELD_INVALID', 'An input label is 1 to 120 characters');
		if (typeof type !== 'string' || !(WORKFLOW_INPUT_TYPES as readonly string[]).includes(type)) {
			issues.add(`${path}.type`, 'FIELD_INVALID', `An input type is one of ${WORKFLOW_INPUT_TYPES.join(', ')}`);
			return;
		}
		const typed = type as WorkflowInputType;
		if (input.required !== undefined && typeof input.required !== 'boolean') issues.add(`${path}.required`, 'FIELD_INVALID', 'required is true or false');
		let options: string[] | undefined;
		if (typed === 'select') {
			const raw = input.options;
			if (!Array.isArray(raw) || raw.length === 0 || raw.length > 64 || !raw.every((option) => typeof option === 'string' && option.length > 0 && option.length <= 120)) {
				issues.add(`${path}.options`, 'FIELD_INVALID', 'A select input lists 1 to 64 options');
			} else {
				options = raw as string[];
			}
		} else if (input.options !== undefined) {
			issues.add(`${path}.options`, 'FIELD_INVALID', 'Only a select input has options');
		}
		if (input.default !== undefined) {
			const coerced = coerceInput({ key, label: String(label), type: typed, ...(options ? { options } : {}) }, input.default);
			if (!coerced.ok) issues.add(`${path}.default`, 'FIELD_INVALID', coerced.message);
		}
		out.push({
			key,
			label: typeof label === 'string' ? label : key,
			type: typed,
			// As written: a file that says `required: false` reads back as it was saved.
			...(typeof input.required === 'boolean' ? { required: input.required } : {}),
			...(input.default !== undefined ? { default: input.default as string | number | boolean } : {}),
			...(options ? { options } : {}),
		});
	});
	return out;
}

/** A node's `retry` as it is kept: the two counts together, as ever, or what is given of them beside `pending`. */
function parsedRetry(retry: Record<string, unknown>, pending: ExecPending | undefined): Pick<WorkflowNode, 'retry'> {
	const { attempts, delayMs } = retry;
	const counts = { ...(typeof attempts === 'number' ? { attempts } : {}), ...(typeof delayMs === 'number' ? { delayMs } : {}) };
	if (pending) return { retry: { ...counts, pending } };
	return Object.keys(counts).length === 2 ? { retry: counts } : {};
}

function parseNode(value: unknown, index: number, issues: Issues, unplaced: Set<WorkflowNode>): WorkflowNode | null {
	const path = `nodes[${index}]`;
	if (!isRecord(value)) {
		issues.add(path, 'FIELD_INVALID', 'A node is an object');
		return null;
	}
	const id = value.id;
	if (typeof id !== 'string' || !ID_PATTERN.test(id)) {
		issues.add(`${path}.id`, 'FIELD_INVALID', 'A node id is a letter followed by letters, digits, - or _');
		return null;
	}
	const at = { nodeId: id };
	unknownKeys(value, ['id', 'type', 'name', 'config', 'position', 'timeoutMs', 'retry', 'onError', 'group'], path, issues, at);
	const type = value.type;
	const spec = typeof type === 'string' ? WORKFLOW_NODE_TYPES[type] : undefined;
	if (typeof type !== 'string' || !spec) {
		issues.add(`${path}.type`, 'UNKNOWN_NODE_TYPE', `Unknown node type ${String(type)}`, at);
		return null;
	}
	if (value.name !== undefined && (typeof value.name !== 'string' || value.name.length > 120)) issues.add(`${path}.name`, 'FIELD_INVALID', 'A name is at most 120 characters', at);
	const config = value.config === undefined ? {} : value.config;
	if (!isRecord(config)) {
		issues.add(`${path}.config`, 'FIELD_INVALID', 'config is an object', at);
		return null;
	}
	unknownKeys(config, Object.keys(spec.fields), `${path}.config`, issues, at);
	for (const [name, field] of Object.entries(spec.fields)) {
		if (config[name] === undefined && field.unless !== undefined && config[field.unless] !== undefined) continue;
		if (issues.picksAi && value.type === 'agent.start' && name === 'program' && config.program === undefined) continue;
		parseField(name, field, config[name], `${path}.config`, issues, at, spec.fields);
	}
	const position = value.position;
	if (position === undefined) {
		// Checked as a whole in `parseWorkflow`: none, all, or `layout: 'auto'`.
	} else if (!isRecord(position) || !finiteNumber(position.x) || !finiteNumber(position.y)) {
		issues.add(`${path}.position`, 'FIELD_INVALID', 'position is { x, y }', at);
	} else {
		unknownKeys(position, ['x', 'y'], `${path}.position`, issues, at);
	}
	if (value.timeoutMs !== undefined && !wholeNumber(value.timeoutMs, 1_000, 30 * 24 * 60 * 60_000)) {
		issues.add(`${path}.timeoutMs`, 'FIELD_INVALID', 'timeoutMs is from one second to thirty days', at);
	}
	const retry = value.retry;
	let pending: ExecPending | undefined;
	if (retry !== undefined) {
		const waits = isRecord(retry) && retry.pending !== undefined;
		// With `pending` each of the two may be left out: what the engine does without them is then what happens.
		const counts = (count: unknown, most: number): boolean => (waits && count === undefined) || wholeNumber(count, 0, most);
		if (!isRecord(retry) || !counts(retry.attempts, 10) || !counts(retry.delayMs, 60 * 60_000)) {
			issues.add(`${path}.retry`, 'FIELD_INVALID', 'retry is { attempts: 0..10, delayMs: 0..3600000 }', at);
		} else {
			unknownKeys(retry, ['attempts', 'delayMs', 'pending'], `${path}.retry`, issues, at);
		}
		if (waits) {
			const read = readExecPending(retry.pending, type, config);
			if (read.ok) pending = read.pending;
			else issues.add(`${path}.retry.pending`, 'FIELD_INVALID', read.message, at);
		}
	}
	if (value.onError !== undefined && value.onError !== 'stop' && value.onError !== 'continue') {
		issues.add(`${path}.onError`, 'FIELD_INVALID', 'onError is stop or continue', at);
	}
	if (spec.trigger && (value.timeoutMs !== undefined || retry !== undefined || value.onError !== undefined)) {
		issues.add(path, 'FIELD_INVALID', 'A trigger has no timeout, retry or onError', at);
	}
	// A group waits for its steps, which have their own: a limit on the frame would end it under them.
	if (type === REPEAT_TYPE && (value.timeoutMs !== undefined || retry !== undefined || value.onError !== undefined)) {
		issues.add(path, 'FIELD_INVALID', 'A repeat group has no timeout, retry or onError: the steps in it have their own', at);
	}
	// `continue` would follow success edges a hand-over cannot have, and end the run as a success.
	if (type === HANDOFF_TYPE && value.onError !== undefined) issues.add(`${path}.onError`, 'FIELD_INVALID', 'A hand-over has no onError: nothing follows it', at);
	const group = value.group;
	if (group !== undefined && (typeof group !== 'string' || !ID_PATTERN.test(group))) issues.add(`${path}.group`, 'FIELD_INVALID', 'group is the id of a repeat node', at);
	const node: WorkflowNode = {
		id,
		type,
		...(typeof value.name === 'string' ? { name: value.name } : {}),
		config,
		position: isRecord(position) && finiteNumber(position.x) && finiteNumber(position.y) ? { x: position.x, y: position.y } : { x: 0, y: 0 },
		...(typeof value.timeoutMs === 'number' ? { timeoutMs: value.timeoutMs } : {}),
		...(isRecord(retry) ? parsedRetry(retry, pending) : {}),
		...(value.onError === 'stop' || value.onError === 'continue' ? { onError: value.onError } : {}),
		...(typeof group === 'string' && ID_PATTERN.test(group) ? { group } : {}),
	};
	if (position === undefined) unplaced.add(node);
	return node;
}

function parseEdge(value: unknown, index: number, issues: Issues): WorkflowEdge | null {
	const path = `edges[${index}]`;
	if (!isRecord(value) || typeof value.id !== 'string' || !ID_PATTERN.test(value.id)) {
		issues.add(path, 'FIELD_INVALID', 'An edge is { id, from, to, when } with a letter-first id');
		return null;
	}
	const at = { edgeId: value.id };
	unknownKeys(value, ['id', 'from', 'to', 'when', 'main'], path, issues, at);
	if (typeof value.from !== 'string' || typeof value.to !== 'string' || typeof value.when !== 'string') {
		issues.add(path, 'FIELD_INVALID', 'An edge names from, to and when', at);
		return null;
	}
	if (value.main !== undefined && value.main !== true) issues.add(`${path}.main`, 'FIELD_INVALID', 'main is true, or left out', at);
	if (value.main === true && value.when === 'failure') issues.add(`${path}.main`, 'EDGE_MAIN_ON_FAILURE', 'A failure edge is never the main path: leave main off it', at);
	return { id: value.id, from: value.from, to: value.to, when: value.when, ...(value.main === true ? { main: true as const } : {}) };
}

/** Nodes on a cycle, found by depth-first search. */
function cycleNodes(nodes: WorkflowNode[], edges: WorkflowEdge[]): Set<string> {
	const out = new Map<string, string[]>();
	for (const [from, list] of edgesBy(edges, 'from')) out.set(from, list.map((edge) => edge.to));
	const state = new Map<string, 'open' | 'done'>();
	const onCycle = new Set<string>();
	const stack: string[] = [];
	const visit = (id: string): void => {
		state.set(id, 'open');
		stack.push(id);
		for (const next of out.get(id) ?? []) {
			const seen = state.get(next);
			if (seen === 'open') {
				for (let at = stack.lastIndexOf(next); at >= 0 && at < stack.length; at++) {
					const member = stack[at];
					if (member !== undefined) onCycle.add(member);
				}
			} else if (seen === undefined) {
				visit(next);
			}
		}
		stack.pop();
		state.set(id, 'done');
	};
	for (const node of nodes) if (!state.has(node.id)) visit(node.id);
	return onCycle;
}

function checkGraph(definition: WorkflowDefinition, issues: Issues): void {
	const { nodes, edges } = definition;
	const byId = new Map<string, WorkflowNode>();
	nodes.forEach((node, index) => {
		if (byId.has(node.id)) issues.add(`nodes[${index}].id`, 'DUPLICATE_ID', `Node ${node.id} appears twice`, { nodeId: node.id });
		else byId.set(node.id, node);
	});
	const triggers = nodes.filter((node) => isTriggerType(node.type));
	if (triggers.length === 0) issues.add('nodes', 'TRIGGER_MISSING', 'A workflow starts from exactly one trigger');
	for (const extra of triggers.slice(1)) issues.add(`nodes[${nodes.indexOf(extra)}]`, 'TRIGGER_MULTIPLE', 'A workflow has exactly one trigger', { nodeId: extra.id });

	const edgeIds = new Set<string>();
	const pairs = new Set<string>();
	const valid: WorkflowEdge[] = [];
	edges.forEach((edge, index) => {
		const path = `edges[${index}]`;
		const at = { edgeId: edge.id };
		if (edgeIds.has(edge.id)) issues.add(`${path}.id`, 'DUPLICATE_ID', `Edge ${edge.id} appears twice`, at);
		edgeIds.add(edge.id);
		const from = byId.get(edge.from);
		const to = byId.get(edge.to);
		if (!from) issues.add(`${path}.from`, 'EDGE_UNKNOWN_NODE', `No node ${edge.from}`, at);
		if (!to) issues.add(`${path}.to`, 'EDGE_UNKNOWN_NODE', `No node ${edge.to}`, at);
		if (!from || !to) return;
		if (isTriggerType(to.type)) issues.add(`${path}.to`, 'TRIGGER_NOT_ROOT', 'Nothing leads into a trigger', { edgeId: edge.id, nodeId: to.id });
		if (from.type === HANDOFF_TYPE) {
			issues.add(`${path}.from`, 'HANDOFF_IS_END', 'A hand-over ends the run; nothing follows it', { edgeId: edge.id, nodeId: from.id });
		} else if (!edgeConditions(from, definition).includes(edge.when)) {
			issues.add(`${path}.when`, 'EDGE_BAD_CONDITION', `An edge from ${from.type} is one of ${edgeConditions(from, definition).join(', ')}`, { edgeId: edge.id, nodeId: from.id });
		}
		const pair = `${edge.from}\u0000${edge.to}\u0000${edge.when}`;
		if (pairs.has(pair)) issues.add(path, 'EDGE_DUPLICATE', 'The same edge appears twice', at);
		pairs.add(pair);
		valid.push(edge);
	});

	const mainFrom = new Set<string>();
	edges.forEach((edge, index) => {
		if (edge.main !== true) return;
		if (mainFrom.has(edge.from)) issues.add(`edges[${index}].main`, 'EDGE_MAIN_TWICE', `More than one edge from ${edge.from} is marked main: a node has one main path`, { edgeId: edge.id });
		mainFrom.add(edge.from);
	});

	// ⚠ "AGAIN" IS THE ONLY WAY BACK. It leads from a step inside a repeat group to the group, which
	// counts its passes; every other loop is refused, so no run goes round without end.
	const isAgain = againEdges(definition);
	const flow = valid.filter((edge) => !isAgain(edge));
	flow.forEach((edge) => {
		const from = byId.get(edge.from);
		const to = byId.get(edge.to);
		if (!from || !to || (from.group ?? null) === (to.group ?? null)) return;
		issues.add(`edges[${edges.indexOf(edge)}]`, 'REPEAT_CROSSES_BORDER', 'No edge crosses a repeat group\'s frame: the group is entered through its own node and left by its own edges', { edgeId: edge.id });
	});
	const groups = nodes.filter((node) => node.type === REPEAT_TYPE);
	nodes.forEach((node, index) => {
		if (node.group === undefined) return;
		const at = { nodeId: node.id };
		const group = byId.get(node.group);
		if (!group || group.type !== REPEAT_TYPE) issues.add(`nodes[${index}].group`, 'REPEAT_UNKNOWN_GROUP', `No repeat node ${node.group}`, at);
		else if (node.type === REPEAT_TYPE) issues.add(`nodes[${index}].group`, 'REPEAT_NESTED', 'A repeat group does not go inside another one', at);
		else if (isTriggerType(node.type) || node.type === CLEANUP_ENTRY_TYPE) issues.add(`nodes[${index}].group`, 'REPEAT_BAD_STEP', 'A trigger or a clean-up does not go inside a repeat group', at);
	});
	const entryEdges: WorkflowEdge[] = [];
	for (const group of groups) {
		const body = repeatBody({ nodes, edges: flow }, group.id);
		const path = `nodes[${nodes.indexOf(group)}]`;
		if (body.nodes.length === 0) issues.add(path, 'REPEAT_EMPTY', 'A repeat group has at least one step inside', { nodeId: group.id });
		else if (body.entry === null) issues.add(path, 'REPEAT_ENTRY', 'Exactly one step inside a repeat group has nothing before it: every pass starts there', { nodeId: group.id });
		else entryEdges.push({ id: `enter-${group.id}`, from: group.id, to: body.entry, when: 'success' });
	}

	const cycle = cycleNodes(nodes, flow);
	for (const id of cycle) {
		issues.add(`nodes[${nodes.findIndex((node) => node.id === id)}]`, 'CYCLE', 'This node is on a cycle; a workflow runs forward only, and only a repeat group\'s "again" goes back', { nodeId: id });
	}

	const entries = nodes.filter((node) => node.type === CLEANUP_ENTRY_TYPE);
	for (const extra of entries.slice(1)) issues.add(`nodes[${nodes.indexOf(extra)}]`, 'CLEANUP_MULTIPLE', 'A workflow has at most one clean-up', { nodeId: extra.id });
	const entry = entries[0];
	const cleanup = entry ? reachedFrom(edgesBy(valid, 'from'), entry.id) : new Set<string>();
	const root = triggers[0];
	const main = root ? reachedFrom(edgesBy([...flow, ...entryEdges], 'from'), root.id) : new Set<string>();
	valid.forEach((edge) => {
		const index = edges.indexOf(edge);
		if (entry && edge.to === entry.id) {
			issues.add(`edges[${index}].to`, 'CLEANUP_NOT_ROOT', 'Nothing leads into the clean-up: it starts on its own when the run ends', { edgeId: edge.id, nodeId: entry.id });
			return;
		}
		// ⚠ THE TWO GRAPHS NEVER MEET. A main step after a clean-up step would run after the end;
		// a clean-up step after a main step would run while the run still holds its sessions.
		const crosses = (main.has(edge.from) && !cleanup.has(edge.from) && cleanup.has(edge.to)) || (cleanup.has(edge.from) && !main.has(edge.from) && main.has(edge.to));
		if (crosses) issues.add(`edges[${index}]`, 'CLEANUP_CROSSES', 'No edge joins the clean-up to the rest of the workflow: the clean-up runs only after the run has ended', { edgeId: edge.id });
	});
	nodes.forEach((node, index) => {
		if (!cleanup.has(node.id) || node.id === entry?.id) return;
		if (node.type === REPEAT_TYPE) {
			issues.add(`nodes[${index}].type`, 'REPEAT_IN_CLEANUP', 'A clean-up does not repeat: it runs once, after the run has ended', { nodeId: node.id });
			return;
		}
		const refusal = node.type === 'issue.get' && node.config.save !== undefined
			? 'A clean-up can read an issue but cannot save files to a host'
			: cleanupKindRefusal(node.type);
		if (refusal && !isTriggerType(node.type)) issues.add(`nodes[${index}].type`, 'CLEANUP_KIND', refusal, { nodeId: node.id });
	});

	// The defaults add edges; a step only they lead to is not an orphan, and they may not close a loop.
	const inherited = definition.defaults ? checkDefaults(definition, valid, cleanup, issues) : [];
	if (cycle.size === 0 && inherited.length > 0) {
		for (const id of cycleNodes(nodes, [...flow, ...inherited])) {
			issues.add('defaults', 'DEFAULT_CYCLE', `${id} is on a cycle once the default branches are added; a workflow runs forward only`, { nodeId: id });
		}
	}
	const reached = inherited.length > 0 ? reachedFrom(edgesBy([...flow, ...entryEdges, ...inherited], 'from'), root?.id ?? '') : main;
	if (root) {
		nodes.forEach((node, index) => {
			if (!reached.has(node.id) && !cleanup.has(node.id) && !isTriggerType(node.type)) issues.add(`nodes[${index}]`, 'ORPHAN', 'Nothing leads to this node from the trigger', { nodeId: node.id });
		});
	}
}

/** The branches a step of `type` may have: its fixed ones, and those any node of the type here offers. */
function kindBranches(type: string, nodes: readonly WorkflowNode[]): Set<string> {
	const branches = new Set(edgeConditions({ type, config: {} }));
	for (const node of nodes) if (node.type === type) for (const branch of edgeConditions(node, { nodes })) branches.add(branch);
	return branches;
}

/**
 * What is wrong with `definition.defaults`, and the edges it gives (over the drawn edges that
 * parsed). Each default names a branch some step can take and a main step to go to.
 */
function checkDefaults(definition: WorkflowDefinition, edges: WorkflowEdge[], cleanup: ReadonlySet<string>, issues: Issues): InheritedEdge[] {
	const defaults = definition.defaults ?? {};
	const byId = new Map(definition.nodes.map((node) => [node.id, node] as const));
	const offered = new Set(Object.keys(WORKFLOW_NODE_TYPES).flatMap((type) => [...kindBranches(type, definition.nodes)]));
	const check = (path: string, branch: string, target: string, kind?: string): void => {
		if (branch === 'success') {
			issues.add(path, 'DEFAULT_SUCCESS', "A step's next step on success is its own edge to draw; a default is for a branch a step leaves open");
			return;
		}
		if (kind !== undefined ? !kindBranches(kind, definition.nodes).has(branch) : !offered.has(branch)) {
			issues.add(path, 'DEFAULT_UNKNOWN_BRANCH', kind !== undefined ? `A ${kind} step has no branch ${branch}` : `No step here has a branch ${branch}`);
		}
		const to = byId.get(target);
		if (!to) issues.add(path, 'DEFAULT_UNKNOWN_NODE', `No node ${target}`);
		else if (cleanup.has(to.id)) issues.add(path, 'DEFAULT_CROSSES_CLEANUP', 'A default leads to a step of the run; the clean-up starts on its own after the run has ended', { nodeId: to.id });
		else if (isTriggerType(to.type)) issues.add(path, 'DEFAULT_BAD_TARGET', 'Nothing leads into a trigger', { nodeId: to.id });
		else if (to.group !== undefined) issues.add(path, 'REPEAT_CROSSES_BORDER', 'A default leads into a repeat group; the group is entered through its own node', { nodeId: to.id });
	};
	for (const [branch, target] of Object.entries(defaults.any ?? {})) check(`defaults.any.${branch}`, branch, target);
	for (const [kind, branches] of Object.entries(defaults.kinds ?? {})) {
		if (!Object.hasOwn(WORKFLOW_NODE_TYPES, kind)) {
			issues.add(`defaults.kinds["${kind}"]`, 'DEFAULT_UNKNOWN_KIND', `No node type ${kind}`);
			continue;
		}
		for (const [branch, target] of Object.entries(branches)) check(`defaults.kinds["${kind}"].${branch}`, branch, target, kind);
	}
	return inheritedEdges({ nodes: definition.nodes, edges, defaults });
}

function checkReferences(definition: WorkflowDefinition, issues: Issues): void {
	const inputKeys = new Set(definition.inputs.map((input) => input.key));
	const names = issueStateNames(definition);
	const hasGiveBack = definition.nodes.some((node) => node.type === 'issue.move' && node.config.giveBack !== undefined);
	const byId = new Map(definition.nodes.map((node) => [node.id, node] as const));
	const cleanup = cleanupNodeIds(definition);
	// What runs before a step counts the default branches, as the run does: computed once.
	const order = graphOrder(effectiveGraph(definition));
	definition.nodes.forEach((node, index) => {
		const spec = WORKFLOW_NODE_TYPES[node.type];
		if (!spec) return;
		const at = { nodeId: node.id };
		const path = `nodes[${index}].config`;
		const ancestors = order.ancestors(node.id);
		for (const [name, field] of Object.entries(spec.fields)) {
			const value = node.config[name];
			const texts = loadsAsPlain(field, issues) ? [] : templateTexts(field, value);
			for (const text of texts) {
				const parsed = templatePaths(text);
				if (!parsed.ok) continue;
				for (const segments of parsed.paths) {
					const [root, first] = segments;
					if (root === 'inputs' && first !== undefined && !inputKeys.has(first)) {
						issues.add(`${path}.${name}`, 'TEMPLATE_UNKNOWN_INPUT', `No input ${first}`, at);
					}
					// A clean-up step may read any step of the run it cleans up after, as well as the
					// clean-up steps before it; whether that step ran is for the template to find out.
					// A step inside a repeat group may read any step of its group: the latest pass's output,
					// which for a step not yet run in this pass is the previous pass's.
					const sameGroup = node.group !== undefined && byId.get(first ?? '')?.group === node.group;
					// A command's outcome values read its own stdout, stderr and exit code: the command has run when they are filled in.
					const ownResult = node.type === 'host.exec' && name === 'outcomes' && first === node.id && segments[2] === 'output' && segments.length === 4 && ['stdout', 'stderr', 'exitCode', 'timedOut'].includes(segments[3] ?? '');
					if (root === 'nodes' && first !== undefined && !ancestors.has(first) && !sameGroup && !ownResult && !(cleanup.has(node.id) && byId.has(first) && !cleanup.has(first))) {
						issues.add(`${path}.${name}`, 'TEMPLATE_UNKNOWN_NODE', `${first} does not run before this node`, at);
					}
					if (root === 'repeat' && first !== undefined && (byId.get(first)?.type !== REPEAT_TYPE || (node.group !== first && !ancestors.has(first)))) {
						issues.add(`${path}.${name}`, 'TEMPLATE_UNKNOWN_REPEAT', `${first} is not a repeat group this node runs in or after`, at);
					}
					// The result file is the task's own, chosen per attempt: only its prompt and reminder name it.
					if (root === 'task' && (node.type !== TASK_TYPE || (name !== 'text' && name !== 'nudge') || taskFormat(node.config) === null)) {
						issues.add(`${path}.${name}`, 'TEMPLATE_TASK_OUTSIDE', 'Only the prompt and the reminder of an agent.task that reads a result file name task.resultPath', at);
					}
					// Only a notify step that holds by a key knows how many it held, and not when naming its own key: the key decides whether it was held.
					if (root === 'notify' && (node.type !== 'notify' || name === 'key' || node.config.key === undefined)) {
						issues.add(`${path}.${name}`, 'TEMPLATE_NOTIFY_OUTSIDE', 'Only the title and the message of a notify step with a key and an interval name notify.held', at);
					}
					if (root === 'subject' && !namesSubject(segments.slice(1), names)) {
						issues.add(`${path}.${name}`, 'TEMPLATE_UNKNOWN_SUBJECT', `subject has ${[...RUN_SUBJECT_KEYS, ...names.map((each) => `state.${each}`)].join(', ')}${names.length === 0 ? '; a value a workflow remembers is named in issues.state first' : ''}`, at);
					}
					if (root === 'end' && !cleanup.has(node.id)) {
						issues.add(`${path}.${name}`, 'TEMPLATE_END_OUTSIDE_CLEANUP', 'Only a clean-up step reads end: how the run ended is known only after it has', at);
					} else if (root === 'end' && (segments.length !== 2 || !(CLEANUP_END_KEYS as readonly string[]).includes(first ?? ''))) {
						issues.add(`${path}.${name}`, 'TEMPLATE_UNKNOWN_END', `end has ${CLEANUP_END_KEYS.join(', ')}`, at);
					}
				}
			}
		}
		const grants = node.type === 'approval' && (approvalGrants(node.config).size > 0 || node.config.session !== undefined);
		if (cleanup.has(node.id)) {
			// No session reaches a clean-up (CLEANUP_KIND says so for the session kinds), so a command names its host, or the run's
			// pick that chose it. ⚠ NEVER A TEMPLATE: what started the run would then choose the machine.
			if (node.type === 'host.exec' && node.config.hostId === undefined && node.config.session === undefined) {
				issues.add(`${path}.hostId`, 'CLEANUP_HOST_REQUIRED', 'A clean-up command names its host (hostId), or the run\'s session.pick whose host it runs on (session): the run gives its sessions back before the clean-up starts', at);
			} else if (cleanupKindRefusal(node.type) === null && (spec.session || node.config.session !== undefined)) {
				// No pick runs in a clean-up, so a step that reads a session names one of the run's; a
				// kind the clean-up refuses has already been told so (CLEANUP_KIND).
				cleanupSessionIssues(node, cleanup, byId, path, at, issues);
			}
		} else if (spec.session || grants || savesToSession(node) || onSessionHost(node)) {
			const named = node.config.session;
			const resolved = order.sessionNode(node);
			if (typeof named === 'string' && (byId.get(named)?.type !== 'session.pick' || !ancestors.has(named))) {
				issues.add(`${path}.session`, 'SESSION_REF_INVALID', `${named} is not a session.pick that runs before this node`, at);
			} else if (resolved === null) {
				issues.add(`${path}.session`, 'SESSION_REF_REQUIRED', node.type === 'approval' ? 'Name the session.pick node whose lease these permissions go to' : 'Name the session.pick node this works on', at);
			}
		}
		if (node.type === 'issue.get' && node.config.save === undefined && node.config.session !== undefined) {
			issues.add(`${path}.session`, 'FIELD_INVALID', 'A session is for save: without a save block issue.get reads only', at);
		}
		if (node.type === 'issue.get' && node.config.save === undefined && node.config.hostId !== undefined) {
			issues.add(`${path}.hostId`, 'FIELD_INVALID', 'A host is for save: without a save block issue.get reads only', at);
		}
		if ((HOST_TARGET_TYPES.includes(node.type) || node.type === 'issue.get') && node.config.hostId !== undefined && node.config.session !== undefined) {
			issues.add(path, 'FIELD_INVALID', `${node.type} names a host or a session, not both`, at);
		}
		if ((node.type === 'agent.start' || node.type === 'agent.run') && asksBeforeNothing(node.config.permissionMode) && definition.allowBypass !== true) {
			issues.add(`${path}.permissionMode`, 'BYPASS_NOT_ALLOWED', 'Starting a CLI that asks before nothing needs allowBypass: true on the workflow, which only a fleet administrator can save', at);
		}
		if (node.type === 'host.exec') detachedIssues(node, cleanup.has(node.id), path, at, issues);
		if (node.type === 'agent.run' && node.config.resume !== undefined) resumeIssues(node, byId, ancestors, path, at, issues);
		if (node.type === 'agent.answer') answerIssues(node.config, path, at, issues);
		if (node.type === TASK_TYPE) taskIssues(node.config, path, at, issues);
		if (node.type === 'agent.judge' && node.config.choicesFrom === undefined) judgeVoteIssues(node.config, path, at, issues);
		if (node.type === 'agent.judge' && node.config.choicesFrom !== undefined) {
			const from = node.config.choicesFrom;
			if (typeof from === 'string' && (byId.get(from)?.type !== 'session.look' || !ancestors.has(from))) {
				issues.add(`${path}.choicesFrom`, 'JUDGE_CHOICES_FROM_INVALID', `${from} is not a session.look that runs before this node`, at);
			}
			for (const name of ['choices', 'votes', 'undecided']) {
				if (node.config[name] !== undefined) issues.add(`${path}.${name}`, 'JUDGE_CHOICES_FROM_ALONE', `A judge with choicesFrom is asked once, about the hosts the look found: leave ${name} out`, at);
			}
		}
		if (node.type === 'session.look' && typeof node.config.pick === 'string') {
			const { pick } = node.config;
			if (byId.get(pick)?.type !== 'session.pick' || !order.ancestors(pick).has(node.id)) {
				issues.add(`${path}.pick`, 'LOOK_PICK_INVALID', `${pick} is not a session.pick that runs after this node`, at);
			}
		}
		// An account is one AI CLI's: without its name there is nothing to compare on the hosts.
		if (node.type === 'session.pick' && node.config.order === 'mostRemaining' && node.config.program === undefined && node.config.ai === undefined) {
			issues.add(`${path}.program`, 'PICK_PROGRAM_REQUIRED', 'order mostRemaining goes by what the account of an AI CLI has left: name the CLI (program)', at);
		}
		aiIssues(node, byId.get(order.sessionNode(node) ?? '') ?? null, path, at, issues);
		aiReferenceIssues(node, byId, ancestors, path, at, issues);
		if (node.type === 'trigger.schedule') for (const { code, message } of scheduleFillProblems({ ...definition, nodes: definition.nodes.filter(({ id }) => !cleanup.has(id)) })) issues.add(`${path}.fill`, code, message, at);
		if (node.type === 'session.pick') for (const { field, code, message } of openIssues(node.config)) issues.add(`${path}.${field}`, code, message, at);
		if (node.type === 'approval') approvalTimingIssues(node, path, at, issues);
		if (node.type === 'notify') notifyHoldIssues(node.config, path, at, issues);
		if (node.type === 'session.check') {
			checkSinceIssues(order, node, byId, ancestors, path, at, issues);
			checkNoteIssues(order, node, byId, ancestors, path, at, issues);
		}
		if (node.type === 'condition' && node.config.op !== 'exists' && node.config.right === undefined) {
			issues.add(`${path}.right`, 'FIELD_REQUIRED', 'right is required for this operator', at);
		}
		if (node.type === 'condition' && node.config.op === 'matches' && typeof node.config.right === 'string' && !node.config.right.includes('{{')) {
			// A literal pattern is checked as a run checks it; a template is only known when it renders.
			const problem = matchPatternProblem(node.config.right);
			if (problem) issues.add(`${path}.right`, problem.code, problem.message, at);
		}
		if (node.type === 'trigger.event' && node.config.program !== undefined && !eventNamesProgram(node.config.event)) {
			issues.add(`${path}.program`, 'EVENT_PROGRAM_UNSUPPORTED', 'This event is not about a program', at);
		}
		if (node.type === 'http.request' && node.config.body !== undefined && !httpMethodHasBody(node.config.method)) {
			issues.add(`${path}.body`, 'HTTP_BODY_NOT_ALLOWED', `${String(node.config.method)} sends no body`, at);
		}
		if (node.type.startsWith('claim.')) claimIssues(node, path, at, issues);
		if (node.type === 'issue.update') issueUpdateIssues(node.config, path, at, issues);
		if (node.type.startsWith('issue.')) checkStageSettings(definition.issues?.stages ?? [], node.type, node.config, cleanup.has(node.id), hasGiveBack,
			(field, code, message) => issues.add(`${path}.${field}`, code, message, at));
		if (node.type === 'subject.set' && node.config.values !== undefined) for (const { at: where, code, message } of stateValuesProblems(node.config.values, names)) issues.add(`${path}.values${where}`, code, message, at);
		if (node.type === 'issue.find' && node.config.state !== undefined) for (const { at: where, code, message } of stateFilterProblems(node.config.state, names)) issues.add(`${path}.state${where}`, code, message, at);
		if (node.type === 'issue.find') for (const problem of issueFindProblems(node.config, issues.stored)) issues.add(`${path}.${problem.field}`, problem.code ?? 'FIELD_INVALID', problem.message, at);
		if (node.type === 'issue.find' && typeof node.config.jql === 'string' && /\border\s+by\b/i.test(node.config.jql)) {
			issues.add(`${path}.jql`, 'ISSUE_QUERY_ORDER', 'The node orders the matches itself (order); leave ORDER BY out of the JQL', at);
		}
	});
}

/** What is wrong with the names a step gives its AI by: `ai`, `aiFrom`, and what goes with neither. */
function aiNameIssues({ type, config }: WorkflowNode, path: string, at: { nodeId: string }, issues: Issues): void {
	const { ai, aiFrom } = config;
	const say = (name: string, code: string, message: string): void => issues.add(`${path}.${name}`, code, message, at);
	if (ai === undefined) {
		for (const name of ['aiFrom', 'aiByLabel', 'labelsOf', 'aiOtherThan', 'aiSameIfAlone']) if (config[name] !== undefined) say(name, 'AI_REQUIRED', `${name} goes with ai, the name used when nothing else decides`);
		return;
	}
	const filled = typeof ai === 'string' && ai.includes('{{');
	if (typeof ai === 'string' && !filled && !AI_KEY_PATTERN.test(ai)) say('ai', 'FIELD_INVALID', 'ai is the name of an AI or a list of them, or a template that comes to one of aiFrom');
	if (filled && !(Array.isArray(aiFrom) && aiFrom.length > 0)) say('aiFrom', 'AI_FROM_REQUIRED', 'ai is a template: list the names it may come to in aiFrom');
	if (!filled && aiFrom !== undefined) say('aiFrom', 'AI_FROM_UNUSED', 'aiFrom is for an ai that is a template: leave it out, or fill ai in from a step');
	if (type === 'session.pick') return;
	for (const name of ['model', 'effort', 'command']) if (config[name] !== undefined) say(name, 'AI_AND_SETTING', `The AI brings its own program, model and effort: leave ${name} out, or ai`);
}

/** The steps whose outputs decide which AI a pick asks for. */
function aiReadsFrom({ config }: WorkflowNode): string[] {
	const parsed = typeof config.ai === 'string' ? templatePaths(config.ai) : null;
	const named = parsed?.ok ? parsed.paths.flatMap(([root, id]) => (root === 'nodes' && id !== undefined ? [id] : [])) : [];
	return [...named, ...[config.labelsOf, config.aiOtherThan].filter((id): id is string => typeof id === 'string')];
}

/** What is wrong with the steps a pick names for its AI: the one whose issue has the labels, and the pick to differ from. */
function aiReferenceIssues(node: WorkflowNode, byId: ReadonlyMap<string, WorkflowNode>, ancestors: ReadonlySet<string>, path: string, at: { nodeId: string }, issues: Issues): void {
	const { config } = node;
	if (node.type === 'session.look') {
		const pick = byId.get(String(config.pick));
		const later = pick?.type === 'session.pick' ? aiReadsFrom(pick).filter((id) => id !== node.id && !ancestors.has(id)) : [];
		if (later.length > 0) issues.add(`${path}.pick`, 'LOOK_AI_LATER', `${pick?.id} chooses its AI by ${later.join(', ')}, which does not run before this look: a look cannot tell which hosts that comes to`, at);
	}
	if (node.type !== 'session.pick') return;
	const { aiByLabel, labelsOf, aiOtherThan, aiSameIfAlone } = config;
	if (aiByLabel !== undefined && labelsOf === undefined) issues.add(`${path}.labelsOf`, 'AI_LABELS_OF_REQUIRED', 'aiByLabel needs labelsOf, the issue.find or issue.get that read the issue', at);
	if (labelsOf !== undefined && aiByLabel === undefined) issues.add(`${path}.labelsOf`, 'AI_BY_LABEL_REQUIRED', 'labelsOf is for aiByLabel', at);
	if (typeof labelsOf === 'string' && (!['issue.find', 'issue.get'].includes(byId.get(labelsOf)?.type ?? '') || !ancestors.has(labelsOf))) {
		issues.add(`${path}.labelsOf`, 'AI_LABELS_OF_INVALID', `${labelsOf} is not an issue.find or issue.get that runs before this node`, at);
	}
	if (aiSameIfAlone !== undefined && aiOtherThan === undefined) issues.add(`${path}.aiSameIfAlone`, 'AI_OTHER_REQUIRED', 'aiSameIfAlone goes with aiOtherThan', at);
	if (typeof aiOtherThan !== 'string') return;
	const other = byId.get(aiOtherThan);
	if (other?.type !== 'session.pick' || !ancestors.has(aiOtherThan)) issues.add(`${path}.aiOtherThan`, 'AI_OTHER_THAN_INVALID', `${aiOtherThan} is not a session.pick that runs before this node`, at);
	else if (other.config.ai === undefined && other.config.program === undefined) issues.add(`${path}.aiOtherThan`, 'AI_OTHER_THAN_INVALID', `${aiOtherThan} names neither an AI nor a program, so there is nothing to differ from`, at);
}

/** What is wrong with how a pick chooses an AI (`ai`), or with a start that leaves its program to `pick`, the pick it works on. */
function aiIssues(node: WorkflowNode, pick: WorkflowNode | null, path: string, at: { nodeId: string }, issues: Issues): void {
	const { config } = node;
	if (AI_NAMING_TYPES.includes(node.type)) aiNameIssues(node, path, at, issues);
	if (node.type === 'session.pick' && config.ai !== undefined) {
		if (config.program !== undefined) issues.add(`${path}.program`, 'PICK_AI_AND_PROGRAM', 'An AI brings its own program: name one of the two', at);
		if (config.want !== 'shell') issues.add(`${path}.ai`, 'PICK_AI_SHELL_ONLY', 'An AI is started in the session: it goes with want shell only', at);
	}
	if (node.type !== 'agent.start' || config.program !== undefined) return;
	if (pick?.config.ai === undefined) {
		// Said by `parseField` already where no pick chooses one.
		if (issues.picksAi) issues.add(`${path}.program`, 'FIELD_REQUIRED', 'program is required', at);
		return;
	}
	for (const name of ['model', 'effort']) {
		if (config[name] !== undefined) issues.add(`${path}.${name}`, 'START_AI_SETTING', `The session.pick chooses the AI with its ${name}: leave it out, or name the program too`, at);
	}
}

/**
 * What is wrong with an `agent.task` as a whole: result settings without a result to read,
 * a result with no outcome or no field to read, a folder it may not use, or a prompt that
 * never tells the CLI where to write.
 */
function taskIssues(config: Record<string, unknown>, path: string, at: { nodeId: string }, issues: Issues): void {
	const format = taskFormat(config);
	if (format === null) {
		for (const name of TASK_RESULT_FIELDS) {
			if (config[name] !== undefined) issues.add(`${path}.${name}`, 'TASK_RESULT_UNSET', `${name} is for a task that reads a result file: set result first`, at);
		}
		return;
	}
	if (config.outcomes === undefined) issues.add(`${path}.outcomes`, 'FIELD_REQUIRED', 'A task that reads a result file lists the outcomes it can name', at);
	if (format === 'json' && config.field === undefined) issues.add(`${path}.field`, 'FIELD_REQUIRED', 'Name the JSON field the outcomes are read from', at);
	if (format === 'line' && config.field !== undefined) issues.add(`${path}.field`, 'TASK_RESULT_UNSET', 'field is for a JSON result; a line result is read from its first line', at);
	if (typeof config.folder === 'string' && TASK_FOLDER_PATTERN.test(config.folder)) {
		const problem = taskFolderIssue(config.folder);
		if (problem) issues.add(`${path}.folder`, 'TASK_FOLDER_INVALID', problem, at);
	}
	if (typeof config.text === 'string') {
		const parsed = templatePaths(config.text);
		if (parsed.ok && !parsed.paths.some(([root]) => root === 'task')) {
			issues.add(`${path}.text`, 'TASK_PATH_UNNAMED', 'Name {{ task.resultPath }} in the prompt, so the CLI knows where to write its result', at);
		}
	}
}

/** A `host.exec` with `detached: true` has a time limit of its own, and one without has none. */
function detachedIssues(node: WorkflowNode, inCleanup: boolean, path: string, at: { nodeId: string }, issues: Issues): void {
	const { detached, timeLimitMinutes, execTimeoutMs } = node.config;
	if (detached !== true) {
		if (timeLimitMinutes !== undefined) issues.add(`${path}.timeLimitMinutes`, 'EXEC_DETACHED_LIMIT', 'timeLimitMinutes is the limit of a command that runs detached: add detached: true, or use execTimeoutMs (10 minutes at most)', at);
		return;
	}
	if (inCleanup) issues.add(`${path}.detached`, 'CLEANUP_DETACHED', 'A clean-up has one short time limit for all of its steps, so a command in it cannot run detached: take detached out', at);
	if (timeLimitMinutes === undefined) issues.add(`${path}.timeLimitMinutes`, 'FIELD_REQUIRED', 'A command that runs detached says how long it may run (timeLimitMinutes)', at);
	if (execTimeoutMs !== undefined) issues.add(`${path}.execTimeoutMs`, 'EXEC_DETACHED_LIMIT', 'A command that runs detached has timeLimitMinutes as its one limit: take execTimeoutMs out', at);
}

/**
 * An `agent.run`'s `resume`: another `agent.run` that runs before it. Its conversation is on one host and began in one folder, so
 * this step takes both from there and may not name its own.
 */
function resumeIssues(
	node: WorkflowNode,
	byId: ReadonlyMap<string, WorkflowNode>,
	ancestors: ReadonlySet<string>,
	path: string,
	at: { nodeId: string },
	issues: Issues,
): void {
	const { resume } = node.config;
	if (typeof resume !== 'string') return;
	if (byId.get(resume)?.type !== 'agent.run' || !ancestors.has(resume)) {
		issues.add(`${path}.resume`, 'AGENT_RUN_RESUME_INVALID', `${resume} is not an agent.run that runs before this node`, at);
	}
	for (const key of ['hostId', 'session', 'cwd']) {
		if (node.config[key] !== undefined) issues.add(`${path}.${key}`, 'AGENT_RUN_RESUME_PLACE', `A step that goes on in the conversation of another (resume) works on its host and in its folder: leave ${key} out`, at);
	}
}

/** The steps a `session.check` may count from: the ones that write into the session. A task counts from its prompt, not its reminders. */
export const CHECK_SINCE_TYPES = ['agent.start', 'agent.prompt', 'agent.answer', 'agent.task'] as const;

/**
 * A `session.check`'s `since`: required when a rule reads the record of tool calls, and then
 * a step that writes into the same session and runs before the check. The host counts from
 * the request that step sent, so neither clock is compared with the other.
 */
function checkSinceIssues(
	order: GraphOrder,
	node: WorkflowNode,
	byId: ReadonlyMap<string, WorkflowNode>,
	ancestors: ReadonlySet<string>,
	path: string,
	at: { nodeId: string },
	issues: Issues,
): void {
	const since = node.config.since;
	const rules = Array.isArray(node.config.rules) ? node.config.rules : [];
	if (since === undefined) {
		if (rules.some((rule) => isRecord(rule) && ruleReadsRecord(rule))) {
			issues.add(`${path}.since`, 'CHECK_SINCE_REQUIRED', 'A ran or didNot rule counts from a prompt: name the step that sent it (since)', at);
		}
		return;
	}
	if (typeof since !== 'string') return;
	const step = byId.get(since);
	if (!step || !(CHECK_SINCE_TYPES as readonly string[]).includes(step.type) || !ancestors.has(since)) {
		issues.add(`${path}.since`, 'CHECK_SINCE_INVALID', `${since} is not an ${CHECK_SINCE_TYPES.join(', ')} step that runs before this node`, at);
		return;
	}
	const mine = order.sessionNode(node);
	if (mine !== null && order.sessionNode(step) !== mine) {
		issues.add(`${path}.since`, 'CHECK_SINCE_INVALID', `${since} works on another session`, at);
	}
}

/**
 * The steps whose dispatch may take the run's note of the folder (`noteFolder`): a start, and
 * a prompt (a task's is its prompt). The run's first of them on a session takes it.
 */
export const CHECK_NOTE_TYPES = ['agent.start', 'agent.prompt', 'agent.task'] as const;

/** Whether a node's rules include one that looks only at what the run changed. */
function looksAtRun(node: WorkflowNode): boolean {
	const rules = Array.isArray(node.config.rules) ? node.config.rules : [];
	return rules.some((rule) => isRecord(rule) && ruleLooksAtRun(rule));
}

/**
 * Whether a start or prompt step's dispatch should take the run's note of the folder: the
 * definition has a `session.check` with a `run` rule on the same session. A run that never
 * asks takes no note. Only the run's first such dispatch on the session takes it (the engine
 * decides that); the check compares with that one.
 */
export function startNeedsNote(definition: WorkflowGraph, node: WorkflowNode): boolean {
	if (!(CHECK_NOTE_TYPES as readonly string[]).includes(node.type)) return false;
	const order = graphOrder(definition);
	const mine = order.sessionNode(node);
	if (mine === null) return false;
	return definition.nodes.some((check) => check.type === 'session.check' && looksAtRun(check) && order.sessionNode(check) === mine);
}

/**
 * A `session.check` with a `run` rule compares with the note the run's first start or prompt
 * on the session took: one has to run before it, on the same session.
 */
function checkNoteIssues(
	order: GraphOrder,
	node: WorkflowNode,
	byId: ReadonlyMap<string, WorkflowNode>,
	ancestors: ReadonlySet<string>,
	path: string,
	at: { nodeId: string },
	issues: Issues,
): void {
	if (!looksAtRun(node)) return;
	const mine = order.sessionNode(node);
	const noted = [...ancestors].some((id) => {
		const step = byId.get(id);
		return step !== undefined && (CHECK_NOTE_TYPES as readonly string[]).includes(step.type) && mine !== null && order.sessionNode(step) === mine;
	});
	if (!noted) {
		issues.add(`${path}.rules`, 'CHECK_START_REQUIRED', `A rule on the files this run changed compares with the folder as the run's first ${CHECK_NOTE_TYPES.join(', ')} on this session found it: put one before this check`, at);
	}
}

/** A value with no `{{ … }}` in it: what it says now is what the step will use. */
function plainText(value: unknown): value is string {
	return typeof value === 'string' && !value.includes('{{');
}

/**
 * What the claim rules of `work-claims.ts` refuse in a claim step's plain values, under the
 * field that holds them. A value with a template is the step's to check once rendered.
 */
function claimIssues(node: WorkflowNode, path: string, at: { nodeId: string }, issues: Issues): void {
	const { repo, issue, branch, paths } = node.config;
	if (plainText(repo)) {
		const problem = claimRepoProblem(repo);
		if (problem) issues.add(`${path}.repo`, problem.code, problem.message, at);
	}
	for (const [name, value] of [['issue', issue], ['branch', branch]] as const) {
		const problem = plainText(value) ? claimNameProblem(name, value) : null;
		if (problem) issues.add(`${path}.${name}`, problem.code, problem.message, at);
	}
	if (!Array.isArray(paths)) return;
	if (node.type === 'claim.check' && repo === undefined && paths.length > 0) {
		issues.add(`${path}.paths`, 'CLAIM_PATHS_NEED_REPO', 'Paths are compared within a repository; name it, or leave both empty to compare the session\'s own claims', at);
	}
	if (paths.every(plainText)) {
		const problem = claimPathsProblem(paths);
		if (problem) issues.add(problem.index === undefined ? `${path}.paths` : `${path}.paths[${problem.index}]`, problem.code, problem.message, at);
		return;
	}
	paths.forEach((pattern, index) => {
		const message = plainText(pattern) ? claimPathProblem(pattern) : null;
		if (message) issues.add(`${path}.paths[${index}]`, 'CLAIM_PATH_INVALID', message, at);
	});
}

/** What is wrong with an `issue.update` as a whole: it changes nothing, or adds and removes one label. */
function issueUpdateIssues(config: Record<string, unknown>, path: string, at: { nodeId: string }, issues: Issues): void {
	const list = (value: unknown): string[] => (Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []);
	const added = list(config.addLabels);
	const removed = new Set(list(config.removeLabels));
	const changes = typeof config.comment === 'string' || typeof config.status === 'string' || typeof config.assignee === 'string' || added.length > 0 || removed.size > 0;
	if (!changes) issues.add(path, 'ISSUE_UPDATE_EMPTY', 'Say what to change: a comment, labels, an assignee or a status', at);
	if (added.some((label) => removed.has(label))) issues.add(`${path}.removeLabels`, 'ISSUE_LABEL_CONFLICT', 'A label is both added and removed', at);
}

/**
 * What is wrong with an `agent.answer` as a whole: it presses nothing, both a choice and
 * keys, or more keys than one dispatch carries. Each field is in bounds on its own, but a
 * list of high choices is not: `[8, 8, 8, 8]` is 4 × 8 + 1 = 33 keys.
 */
function answerIssues(config: Record<string, unknown>, path: string, at: { nodeId: string }, issues: Issues): void {
	const choice = config.choice !== undefined;
	const keys = Array.isArray(config.keys) && config.keys.length > 0;
	if (choice && keys) issues.add(`${path}.keys`, 'ANSWER_CHOICE_AND_KEYS', 'Give a choice or keys, not both', at);
	if (!choice && !keys && typeof config.text !== 'string') issues.add(path, 'ANSWER_EMPTY', 'Say how to answer: a choice, keys or text', at);
	if (Array.isArray(config.choice) && config.choice.length > 1 && config.text !== undefined) {
		issues.add(`${path}.text`, 'ANSWER_CHOICES_TEXT', 'Several questions are answered by choice alone; leave the text out', at);
	}
	const pressed = answerKeys(config).length;
	if (choice && pressed > WORKFLOW_ANSWER_KEY_LIMIT) {
		issues.add(`${path}.choice`, 'ANSWER_TOO_MANY_KEYS', `These choices press ${pressed} keys; one answer presses at most ${WORKFLOW_ANSWER_KEY_LIMIT}`, at);
	}
}

/**
 * The keys an `agent.answer` presses before its text.
 *
 * Measured on Claude Code 2.1.345 (2026-12-13): a dialog opens with its first option
 * highlighted, and Enter selects the highlighted one. So one choice n is `down` n-1 times
 * and Enter; with text, the text is typed on the option's row and the dispatch's own
 * submit presses the Enter, so no Enter is among the keys. A list answers one question
 * each, and the dialog then ends on a submit row that takes one more Enter. Anything
 * else is `keys`, pressed as written.
 */
export function answerKeys(config: Record<string, unknown>): string[] {
	const down = (n: number): string[] => Array.from({ length: n - 1 }, () => 'down');
	const choice = config.choice;
	const picks = Array.isArray(choice) ? choice : [choice];
	if (picks.length > 0 && picks.every((n): n is number => typeof n === 'number' && Number.isInteger(n) && n >= 1)) {
		if (picks.length > 1) return [...picks.flatMap((n) => [...down(n), 'enter']), 'enter'];
		const [n] = picks as [number];
		return typeof config.text === 'string' ? down(n) : [...down(n), 'enter'];
	}
	return Array.isArray(config.keys) ? config.keys.filter((key): key is string => typeof key === 'string') : [];
}

/** The template texts a node's settings hold, each with the setting it is in. */
export function nodeTemplateTexts(node: Pick<WorkflowNode, 'type' | 'config'>): Array<{ field: string; text: string }> {
	const spec = WORKFLOW_NODE_TYPES[node.type];
	if (!spec) return [];
	return Object.entries(spec.fields).flatMap(([name, field]) => templateTexts(field, node.config[name]).map((text) => ({ field: name, text })));
}

/** The template texts a field holds, by its kind. */
function templateTexts(field: WorkflowField, value: unknown): string[] {
	if (field.kind === 'template') return typeof value === 'string' ? [value] : [];
	if (field.kind === 'templates') return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
	if (field.kind === 'json') return jsonStrings(value);
	if (field.kind === 'stateValues') return stateValueEntries(value).map(([, text]) => text);
	if (field.kind === 'questions') return isRecord(value) && typeof value.rules === 'string' ? [value.rules] : [];
	if (field.kind === 'execOutcomes' && Array.isArray(value)) {
		return value.flatMap((outcome) => (isRecord(outcome) && isRecord(outcome.set) ? Object.values(outcome.set).filter((text): text is string => typeof text === 'string') : []));
	}
	if (field.kind === 'localized' && isRecord(value)) {
		return Object.values(value).flatMap((words) => (isRecord(words) ? Object.values(words).filter((text): text is string => typeof text === 'string') : []));
	}
	return [];
}

/** Whether an event trigger's `program` means anything for `event`. */
export function eventNamesProgram(event: unknown): boolean {
	return (WORKFLOW_PROGRAM_EVENTS as readonly unknown[]).includes(event);
}

/** Whether a request with `method` carries a body. */
export function httpMethodHasBody(method: unknown): boolean {
	return method === 'POST' || method === 'PUT' || method === 'PATCH' || method === 'DELETE';
}

/** A branch name a default names: an edge condition's shape (`failure`, `waiting`, an option id). */
const DEFAULT_BRANCH_PATTERN = OPTION_ID_PATTERN;

/** `defaults` in its shape: what it says is checked against the graph in `checkDefaults`. Empty is absent. */
function parseDefaults(value: unknown, issues: Issues): WorkflowDefaults | undefined {
	if (value === undefined) return undefined;
	const shape = 'defaults is { any?: { branch: nodeId }, kinds?: { nodeType: { branch: nodeId } } }';
	if (!isRecord(value)) {
		issues.add('defaults', 'FIELD_INVALID', shape);
		return undefined;
	}
	unknownKeys(value, ['any', 'kinds'], 'defaults', issues);
	const targets = (raw: unknown, path: string): Record<string, string> => {
		const map: Record<string, string> = {};
		if (!isRecord(raw) || Object.keys(raw).length > WORKFLOW_DEFAULT_LIMITS.branches) {
			issues.add(path, 'FIELD_INVALID', `${path} maps at most ${WORKFLOW_DEFAULT_LIMITS.branches} branch names to node ids`);
			return map;
		}
		for (const [branch, target] of Object.entries(raw)) {
			if (target === '' && DEFAULT_BRANCH_PATTERN.test(branch)) {
				issues.add(`${path}.${branch}`, 'FIELD_REQUIRED', 'A default names the node it goes to');
				continue;
			}
			if (!DEFAULT_BRANCH_PATTERN.test(branch) || typeof target !== 'string' || !ID_PATTERN.test(target)) {
				issues.add(`${path}.${branch}`, 'FIELD_INVALID', 'A default maps a branch name to a node id');
				continue;
			}
			map[branch] = target;
		}
		return map;
	};
	const out: WorkflowDefaults = {};
	if (value.any !== undefined) {
		const any = targets(value.any, 'defaults.any');
		if (Object.keys(any).length > 0) out.any = any;
	}
	if (value.kinds !== undefined) {
		const raw = value.kinds;
		if (!isRecord(raw) || Object.keys(raw).length > WORKFLOW_DEFAULT_LIMITS.kinds) {
			issues.add('defaults.kinds', 'FIELD_INVALID', `defaults.kinds names at most ${WORKFLOW_DEFAULT_LIMITS.kinds} node types`);
		} else {
			const kinds: Record<string, Record<string, string>> = {};
			for (const [kind, branches] of Object.entries(raw)) {
				// ⚠ ONLY A KNOWN TYPE BECOMES A KEY: `__proto__` from JSON is an own key, and assigning it would set the prototype.
				if (!Object.hasOwn(WORKFLOW_NODE_TYPES, kind)) {
					issues.add(`defaults.kinds["${kind}"]`, 'DEFAULT_UNKNOWN_KIND', `No node type ${kind}`);
					continue;
				}
				const map = targets(branches, `defaults.kinds["${kind}"]`);
				if (Object.keys(map).length > 0) kinds[kind] = map;
			}
			if (Object.keys(kinds).length > 0) out.kinds = kinds;
		}
	}
	return out.any || out.kinds ? out : undefined;
}

/**
 * Parses and checks a definition. On success the result holds only the fields this
 * schema knows; on failure every issue found, each tied to its node or edge.
 *
 * `placed`: the nodes of the version this one replaces. A definition without positions then keeps
 * theirs, by node id, and only its new nodes are placed (`placeNewNodes`).
 */
export function parseWorkflow(value: unknown, options: { stored?: boolean; placed?: readonly WorkflowNode[]; placedBlocks?: readonly WorkflowBlock[]; expanded?: boolean } = {}): WorkflowParseResult {
	const issues = new Issues();
	// ⚠ A SAVE CHECK MAY GET STRICTER ONLY TOGETHER WITH A WAY FOR WHAT WAS SAVED TO LOAD AND RUN. A stored version is
	// read without the pattern guard; the step that would run a pattern the guard refuses fails with a sentence.
	issues.stored = options.stored === true;
	if (!isRecord(value)) return { ok: false, issues: [{ path: '', code: 'FIELD_INVALID', message: 'A workflow is an object' }] };
	issues.picksAi = [value, ...(Array.isArray(value.blocks) ? value.blocks : [])].some((part) => isRecord(part) && Array.isArray(part.nodes)
		&& part.nodes.some((node) => isRecord(node) && node.type === 'session.pick' && isRecord(node.config) && node.config.ai !== undefined));
	if (value.blocks !== undefined) {
		return compileBlocks(value, options, parseWorkflow, (node, path) => {
			parseNode(node, 0, issues, new Set());
			const issue = issues.list[0];
			return issue && { ...issue, path: path + '.' + issue.path };
		}, (block) => {
			// Use the same cycle, branch, reachability and repeat checks even before
			// the first call. The synthetic entry cannot collide with an authored id.
			const trigger: WorkflowNode = { id: ':entry', type: 'trigger.manual', position: { x: 0, y: 0 }, config: {} };
			checkGraph({
				schema: WORKFLOW_SCHEMA, inputs: [], name: block.id, nodes: [trigger, ...block.nodes],
				edges: [{ id: ':start', from: trigger.id, to: block.entry, when: 'success' }, ...block.edges],
			}, issues);
			const issue = issues.list[0];
			return issue && { ...issue, path: 'blocks.' + block.id + '.' + issue.path };
		});
	}
	const limits = options.expanded ? EXPANDED_WORKFLOW_LIMITS : WORKFLOW_LIMITS;
	unknownKeys(value, ['schema', 'name', 'description', 'inputs', 'nodes', 'edges', 'concurrency', 'hostScope', 'issues', 'allowBypass', 'requireStartApproval', 'onCancel', 'pauseOn', 'defaults', 'layout'], '', issues);
	if (value.schema !== WORKFLOW_SCHEMA) issues.add('schema', 'SCHEMA_UNSUPPORTED', `schema must be ${WORKFLOW_SCHEMA}`);
	const name = typeof value.name === 'string' ? value.name.trim() : '';
	if (name.length === 0 || name.length > WORKFLOW_LIMITS.name) issues.add('name', 'FIELD_INVALID', `name is 1 to ${WORKFLOW_LIMITS.name} characters`);
	if (value.description !== undefined && typeof value.description !== 'string') issues.add('description', 'FIELD_INVALID', 'description is text');
	else if (value.description !== undefined) overLimit(issues, 'description', 'DESCRIPTION_TOO_LONG', value.description.length, 'characters');
	const inputs = parseInputs(value.inputs, issues);
	const rawNodes = Array.isArray(value.nodes) ? value.nodes : [];
	const rawEdges = value.edges === undefined ? [] : Array.isArray(value.edges) ? value.edges : null;
	if (!Array.isArray(value.nodes)) issues.add('nodes', 'FIELD_INVALID', `nodes is a list of at most ${limits.nodes}`);
	if (rawEdges === null) issues.add('edges', 'FIELD_INVALID', `edges is a list of at most ${limits.edges}`);
	overLimit(issues, 'nodes', 'TOO_MANY_NODES', rawNodes.length, 'nodes', limits.nodes);
	overLimit(issues, 'edges', 'TOO_MANY_EDGES', rawEdges?.length ?? 0, 'edges', limits.edges);
	const unplaced = new Set<WorkflowNode>();
	const nodes = rawNodes.slice(0, limits.nodes).flatMap((node, index) => {
		const parsed = parseNode(node, index, issues, unplaced);
		return parsed ? [parsed] : [];
	});
	const edges = (rawEdges ?? []).slice(0, limits.edges).flatMap((edge, index) => {
		const parsed = parseEdge(edge, index, issues);
		return parsed ? [parsed] : [];
	});
	let concurrency: WorkflowDefinition['concurrency'];
	if (value.concurrency !== undefined) {
		if (isRecord(value.concurrency)) unknownKeys(value.concurrency, CONCURRENCY_KEYS, 'concurrency', issues);
		concurrency = parseConcurrency(value.concurrency, (path, code, message) => issues.add(path, code, message));
	}
	let hostScope: WorkflowDefinition['hostScope'];
	if (value.hostScope !== undefined) {
		const raw = value.hostScope;
		const ids = isRecord(raw) ? raw.hostIds : undefined;
		const tags = isRecord(raw) ? raw.tags : undefined;
		const idsOk = ids === undefined || (Array.isArray(ids) && ids.length <= 64 && ids.every((id) => typeof id === 'string' && UUID_PATTERN.test(id)));
		const tagsOk = tags === undefined || (Array.isArray(tags) && tags.length <= 32 && tags.every((tag) => typeof tag === 'string' && TAG_PATTERN.test(tag)));
		if (!isRecord(raw) || !idsOk || !tagsOk) issues.add('hostScope', 'FIELD_INVALID', 'hostScope is { hostIds?: uuid[], tags?: string[] }');
		else {
			unknownKeys(raw, ['hostIds', 'tags'], 'hostScope', issues);
			hostScope = { ...(ids ? { hostIds: ids as string[] } : {}), ...(tags ? { tags: tags as string[] } : {}) };
		}
	}
	for (const flag of ['allowBypass', 'requireStartApproval'] as const) {
		if (value[flag] !== undefined && typeof value[flag] !== 'boolean') issues.add(flag, 'FIELD_INVALID', `${flag} is true or false`);
	}
	const onCancel = (WORKFLOW_ON_CANCEL as readonly unknown[]).includes(value.onCancel) ? (value.onCancel as WorkflowOnCancel) : undefined;
	if (value.onCancel !== undefined && !onCancel) issues.add('onCancel', 'FIELD_INVALID', `onCancel is one of ${WORKFLOW_ON_CANCEL.join(', ')}`);
	const remembered = parseWorkflowIssues(value.issues, (path, code, message) => issues.add(path, code, message));
	const pauseOn = value.pauseOn === undefined ? undefined : parsePauseOn(value.pauseOn, (path, code, message) => issues.add(path, code, message));
	const defaults = parseDefaults(value.defaults, issues);
	if (value.layout !== undefined && value.layout !== WORKFLOW_LAYOUT_AUTO) issues.add('layout', 'FIELD_INVALID', `layout is "${WORKFLOW_LAYOUT_AUTO}", or left out`);
	const auto = value.layout === WORKFLOW_LAYOUT_AUTO;
	// ⚠ ALL, NONE, OR AUTO. A few missing positions cannot be placed next to cards a person put where they are.
	if (!auto && unplaced.size > 0 && unplaced.size < nodes.length) {
		nodes.forEach((node, index) => {
			if (unplaced.has(node)) issues.add(`nodes[${index}].position`, 'POSITION_MISSING', `Node ${node.id} has no position while others do: give every node a position, give none, or set layout to "${WORKFLOW_LAYOUT_AUTO}"`, { nodeId: node.id });
		});
	}
	const definition: WorkflowDefinition = {
		schema: WORKFLOW_SCHEMA,
		name,
		...(typeof value.description === 'string' ? { description: value.description } : {}),
		inputs,
		nodes,
		edges,
		...(concurrency ? { concurrency } : {}),
		...(hostScope ? { hostScope } : {}),
		...(remembered ? { issues: remembered } : {}),
		...(typeof value.allowBypass === 'boolean' ? { allowBypass: value.allowBypass } : {}),
		...(typeof value.requireStartApproval === 'boolean' ? { requireStartApproval: value.requireStartApproval } : {}),
		...(onCancel ? { onCancel } : {}),
		...(pauseOn ? { pauseOn } : {}),
		...(defaults ? { defaults } : {}),
		...(auto ? { layout: WORKFLOW_LAYOUT_AUTO } : {}),
	};
	checkGraph(definition, issues);
	checkReferences(definition, issues);
	if (issues.list.length > 0) return { ok: false, issues: issues.list };
	if (auto || (unplaced.size > 0 && unplaced.size === nodes.length)) {
		const places = auto ? layoutPositions(definition) : placeNewNodes(definition, options.placed ?? []);
		for (const node of definition.nodes) node.position = places.get(node.id) ?? node.position;
	}
	return { ok: true, definition };
}

/** The trigger node of a definition that parsed. */
export function triggerOf(definition: Pick<WorkflowDefinition, 'nodes'>): WorkflowNode | null {
	return definition.nodes.find((node) => isTriggerType(node.type)) ?? null;
}

export type InputCoercion = { ok: true; value: string | number | boolean } | { ok: false; message: string };

/** One input value as the form or the API gave it, in the input's type. */
export function coerceInput(input: Pick<WorkflowInput, 'key' | 'type' | 'options'> & { label?: string }, raw: unknown): InputCoercion {
	switch (input.type) {
		case 'string':
		case 'text': {
			const max = input.type === 'string' ? 1_000 : 16_000;
			if (typeof raw !== 'string' || raw.length > max) return { ok: false, message: `${input.key} is text of at most ${max} characters` };
			return { ok: true, value: raw };
		}
		case 'number': {
			const value = typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : raw;
			if (!finiteNumber(value)) return { ok: false, message: `${input.key} is a number` };
			return { ok: true, value };
		}
		case 'boolean':
			if (typeof raw === 'boolean') return { ok: true, value: raw };
			if (raw === 'true' || raw === 'false') return { ok: true, value: raw === 'true' };
			return { ok: false, message: `${input.key} is true or false` };
		case 'select':
			if (typeof raw !== 'string' || !(input.options ?? []).includes(raw)) return { ok: false, message: `${input.key} is one of its options` };
			return { ok: true, value: raw };
	}
}

export type InputsResult = { ok: true; values: Record<string, string | number | boolean> } | { ok: false; issues: WorkflowIssue[] };

/**
 * A run's inputs: each declared one coerced, defaults filled, unknown ones refused.
 * ⚠ A DEFAULT OF "" IS A VALUE, in every start: an optional text input that has a default is never absent (`mayBeEmpty`).
 */
export function resolveInputs(declared: readonly WorkflowInput[], given: Record<string, unknown>): InputsResult {
	const issues: WorkflowIssue[] = [];
	const values: Record<string, string | number | boolean> = {};
	const known = new Set(declared.map((input) => input.key));
	for (const key of Object.keys(given)) {
		if (!known.has(key)) issues.push({ path: `inputs.${key}`, code: 'UNKNOWN_FIELD', message: `Unknown input ${key}` });
	}
	for (const input of declared) {
		const own = Object.hasOwn(given, input.key) ? given[input.key] : undefined;
		const blank = mayBeEmpty(input);
		// "" given where it cannot be a value is "not given": an optional input then takes its default.
		const raw = own === undefined || (own === '' && !blank && !input.required) ? input.default : own;
		if (raw === undefined || (raw === '' && !blank)) {
			if (input.required) issues.push({ path: `inputs.${input.key}`, code: 'FIELD_REQUIRED', message: `${input.key} is required` });
			continue;
		}
		const coerced = coerceInput(input, raw);
		if (coerced.ok) values[input.key] = coerced.value;
		else issues.push({ path: `inputs.${input.key}`, code: 'FIELD_INVALID', message: coerced.message });
	}
	return issues.length > 0 ? { ok: false, issues } : { ok: true, values };
}

/**
 * An ended run's inputs with the defaults it lacks, for a run that continues it: a run stored before a default of "" was
 * kept has no such input, and would fail again on the step that reads it. What the run holds is never changed.
 */
export function withInputDefaults(declared: readonly WorkflowInput[], stored: Readonly<Record<string, string | number | boolean>>): Record<string, string | number | boolean> {
	const lacking = declared.filter((input) => !Object.hasOwn(stored, input.key)).map((input) => resolveInputs([input], {}));
	return Object.assign({}, ...lacking.map((one) => (one.ok ? one.values : {})), stored) as Record<string, string | number | boolean>;
}
