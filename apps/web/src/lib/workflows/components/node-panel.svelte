<script lang="ts">
  /**
   * A node's settings, in a panel docked beside the graph (2026-12 redesign): on its right on
   * a wide screen (400px), under it on a phone (62dvh). It is not a dialog — no scrim, no
   * blur, no focus trap — so the graph stays in view and in reach while a node is edited, and
   * the page narrows the canvas to make room instead of covering it.
   *
   * The form is generated from the node type's spec (`nodeFields`), and every change goes
   * straight into the draft, which `parseWorkflow` judges at once: the problems shown
   * under a field are the parser's, filed by the path it reported (`issueField`). There
   * the draft is what the graph shows and what Save sends. Cancel (and Escape, and the close
   * button) asks the page to put the draft back as it was when the panel opened; Apply keeps
   * it. Where the panel edits a step of a running run instead, Apply sends it to the server.
   */
  import { AI_FROM_MAX, AI_LABELS_MAX, aiNamings, asksBeforeNothing, JUDGE_HOST_BRANCH, APPROVAL_FACTS_MAX, CLEANUP_ENTRY_TYPE, cleanupNodeIds, cleansUpAfterHandover, execOutcomeWarnings, ISSUE_SAVE_LIMITS, ISSUE_SKIP_DEFAULT, ISSUE_SKIP_HELD, ISSUE_SKIP_LIMITS, isTriggerType, NODE_RUN_TYPE, REPEAT_TYPE, QUESTIONS_MAX, QUESTIONS_PERSON_MINUTES, QUESTIONS_RULES_MAX, TASK_OUTCOMES_MAX, TASK_TYPE, WORKFLOW_NODE_TYPES, type WorkflowIssue, type WorkflowNode } from "@pdmux/core";
  import TrashIcon from "@lucide/svelte/icons/trash-2";
  import PlusIcon from "@lucide/svelte/icons/plus";
  import SettingsIcon from "@lucide/svelte/icons/settings";
  import XIcon from "@lucide/svelte/icons/x";
  import ArrowRightIcon from "@lucide/svelte/icons/arrow-right";
  import KeyRoundIcon from "@lucide/svelte/icons/key-round";
  import { tick } from "svelte";
  import { Button } from "#lib/components/ui/button/index.js";
  import { Checkbox } from "#lib/components/ui/checkbox/index.js";
  import { Input } from "#lib/components/ui/input/index.js";
  import { Label } from "#lib/components/ui/label/index.js";
  import * as Select from "#lib/components/ui/select/index.js";
  import SelectName from "#lib/components/select-name.svelte";
  import { Switch } from "#lib/components/ui/switch/index.js";
  import { Textarea } from "#lib/components/ui/textarea/index.js";
  import { fmt, getI18n } from "#lib/i18n/index.js";
  import { LOCALES, localeNames } from "#lib/i18n/messages.js";
  import { useSettings } from "#lib/settings/settings-state.svelte.js";
  import type { GraphEditor } from "../editor-state.svelte";
  import { BLOCK_CALL, inputValues } from "../local-blocks";
  import { inheritedByNode } from "../defaults";
  import { changeTrigger, defaultConfig, issueField, NODE_TYPE_ORDER, replaceNode } from "../graph";
  import { askAboutAnswers, askAboutHosts, choosesHost, hangingLines, hostSources, lookChoices, looksWithoutProgram, pickChoices, withHostSource, type StepChoice, type StepRefusal } from "../host-choice-form";
  import { nodeIcon } from "../node-icons";
  import { valueLabel as choiceLabel } from "../value-label";
  import {
    answerKeyNames,
    answerKeysOf,
    approvalLanguages,
    choicesOf,
    choicesText,
    skipOf,
    questionsFor,
    questionsOf,
    withQuestionsMax,
    withQuestionsPersonMinutes,
    withQuestionsRules,
    withSkip,
    saveOf,
    withSave,
    choiceDefault,
    choiceWritten,
    configUntaken,
    configWith,
    constraintText,
    edgeConditionLabel,
    fieldLabel as fieldLabelOf,
    fieldMessages,
    grantsOf,
    issueText,
    linesOf,
    nodeFields,
    nodeTitle,
    hostCannot,
    newNodeWords,
    permissionChoices,
    programIdOf,
    permissionHint,
    programChoices,
    resumeChoices,
    sessionChoices,
    sinceChoices,
    tagsOf,
    translationOf,
    typeLabel,
    withField,
    withTranslation,
    type FieldSpec,
    type ScopedHost,
    type TranslationPart,
  } from "../node-form";
  import { asksSeveral, undecidedAfterRename } from "../judge-votes";
  import { aiPairsOf, answeredAis, followedModes, followedPick, followingConfig, mayLeaveClaude, startsWithOwnProgram, stepsBefore } from "../ai-fields";
  import { catalogOf, modelChoices } from "../programs";
  import { pendingProblems, retryShown, withRetryPart } from "../retry-form";
  import RetryPendingField from "./retry-pending-field.svelte";
  import CheckRulesField from "./check-rules-field.svelte";
  import ExecJobField from "./exec-job-field.svelte";
  import ExecOutcomesField from "./exec-outcomes-field.svelte";
  import IssueAgeField from "./issue-age-field.svelte";
  import IssueMemoryField from "./issue-memory-field.svelte";
  import IssueProjectsField from "./issue-projects-field.svelte";
  import IssueStageField from "./issue-stage-field.svelte";
  import IssueTriesField from "./issue-tries-field.svelte";
  import OutcomeLabelsField from "./outcome-labels-field.svelte";
  import AiPairs from "./ai-pairs.svelte";
  import AiChoice from "./ai-choice.svelte";
  import ModelPicker from "./model-picker.svelte";
  import NodeRun from "./node-run.svelte";
  import ResumeField from "./resume-field.svelte";
  import ProgramPicker from "./program-picker.svelte";
  import ScheduleEditor from "./schedule-editor.svelte";
  import StepSelect from "./step-select.svelte";
  import UnclearWhenField from "./unclear-when-field.svelte";
  import CleanupEndsField from "./cleanup-ends-field.svelte";
  import ApproversField from "./approvers-field.svelte";
  import { factEditRows, withFactAdded } from "../approval-facts";
  import type { OpenWorkflow } from "../node-run-view";
  import InfoHint from "#lib/dashboard/components/info-hint.svelte";

  let {
    editor,
    nodeId,
    hosts,
    editable,
    canManage = false,
    placement = "side",
    onDeleteNode,
    onCancel,
    onApply,
    apply,
    notice,
    enabledAt,
    withheld,
    workflow,
    workflowId,
    onEditBlock,
  }: {
    editor: GraphEditor;
    onEditBlock?: (id: string) => void;
    nodeId: string | null;
    hosts: readonly ScopedHost[];
    editable: boolean;
    /** May define a new AI program from the program field. */
    canManage?: boolean;
    /** Beside the graph (a wide screen) or under it (a phone). */
    placement?: "side" | "bottom";
    onDeleteNode: (id: string) => void;
    /** Cancel, Escape and the close button: the page puts back what the panel changed and closes it. */
    onCancel: () => void;
    /** Apply: keep the change and close. */
    onApply: () => void;
    /**
     * Where the panel edits something other than a draft that Save sends — a step of a
     * running run — Apply sends it, under this label, and stays open until that succeeds.
     */
    apply?: { label: string; busy: boolean };
    /** A line above the form saying what the change applies to. */
    notice?: string;
    /** When the workflow was last switched on, for the queue's "only issues made since"; undefined where the page does not know. */
    enabledAt?: string | null;
    /** The workflow whose draft this is: a judge can then be run by itself. Left out where the panel edits a step of a run. */
    workflow?: OpenWorkflow;
    /** The workflow whose runs may be read for what a step could not do last time; left out inside a block and in a run. */
    workflowId?: string;
    /**
     * Fields the API leaves out for this reader (a team's: the owner's places and people, `share-access.ts`): not shown,
     * since an empty one would say the step has none, and no problem is shown either, as none is the reader's to fix.
     */
    withheld?: readonly string[];
  } = $props();

  const i18n = getI18n();
  const copy = $derived(i18n.t.workflows);
  const node = $derived(editor.node(nodeId));
  const block = $derived(node?.type === BLOCK_CALL ? editor.draft.blocks?.find((one) => one.id === node?.config.block) : null);
  /** The outcomes of this command that no line leaves: the panel says so under each. */
  const unconnectedOutcomes = $derived(node ? execOutcomeWarnings(editor.draft).filter((warning) => warning.nodeId === node.id).map((warning) => warning.outcome) : []);
  const problems = $derived(node && !withheld ? [...(editor.index.byNode.get(node.id) ?? []), ...groupLines(node)] : []);
  /** In a run a step is sent by itself, so a line out of its repeat group that hung on one of its branches is said here too. */
  function groupLines(current: WorkflowNode): WorkflowIssue[] {
    return apply && current.group ? (editor.index.byNode.get(current.group) ?? []).filter((issue) => issue.code === "EDGE_BAD_CONDITION") : [];
  }
  /** Fields drawn outside the spec's list: the node's own name, timeout, retry and onError. */
  const OWN_FIELDS = new Set(["name", "timeoutMs", "retry", "onError"]);
  /** What is wrong with a job's time limit: said by the line under its own box, which is there while the switch is on. */
  function aboutJobLimit(issue: { path: string }): boolean {
    return node?.type === "host.exec" && node.config.detached === true && issueField(issue) === "timeLimitMinutes";
  }
  /** Issues with a control to sit under; the rest are listed at the top. */
  function onAField(issue: { path: string }): boolean {
    const field = issueField(issue);
    if (!field || !node) return false;
    if (aboutJobLimit(issue)) return true;
    return OWN_FIELDS.has(field) || fields.some((spec) => spec.name === field);
  }
  /** What the connection of this name reaches; undefined where the page does not know. */
  const connectionKind = (name: unknown) => editor.connections?.find((connection) => connection.name === name)?.kind;
  /** The pick whose AI this step starts, or could start if it named no program of its own. */
  const followed = $derived(node ? followedPick(editor.draft, node) : null);
  const follows = $derived(followed !== null && !node?.config.program);
  /** The model and the effort of a start that follows are the AI's; one that is set all the same is shown, to be emptied. */
  const fields = $derived(node ? nodeFields(node.type, node.config, connectionKind(node.config.connection)).filter((spec) => !withheld?.includes(spec.name) && (!follows || !["model", "effort"].includes(spec.name) || node.config[spec.name] !== undefined)) : []);
  /** The branches it takes from the workflow's defaults: listed here, because the canvas draws no line for them. */
  const inherited = $derived(node ? (inheritedByNode(editor.draft).get(node.id) ?? []) : []);
  function titleOf(id: string): string {
    const target = editor.draft.nodes.find((candidate) => candidate.id === id);
    return target ? nodeTitle(target, copy) : id;
  }
  /**
   * The template variables are explained once per panel, behind an info button on the first
   * field that takes them. As a sentence under every such field they repeated twice in one
   * screen of an approval and ran to the panel's edge (2026-12 review).
   */
  const variablesAt = $derived(fields.find((spec) => spec.field.kind === "template" || spec.field.kind === "templates" || spec.field.kind === "stateValues")?.name);
  /** Types whose name and fields already say what their description would: nothing to explain beside the title. */
  const NAMED_ENOUGH = new Set(["trigger.manual", "trigger.schedule", "session.pick", "agent.prompt", "session.screen", "lease.release", "host.exec", "approval", "condition", "delay"]);
  const about = $derived(node && !NAMED_ENOUGH.has(node.type) ? ((copy.nodeTypes as Record<string, { description: string }>)[node.type]?.description ?? "") : "");
  /** What somebody must know before the step is used, such as that it costs something: in the open, above its fields. */
  const nodeRule = $derived(node?.type === "handoff" && cleansUpAfterHandover(editor.draft) ? copy.sheet.handoffCleanup : node ? (copy.nodeRules as Record<string, string | undefined>)[node.type] : undefined);
  /** The steps that write a text with a value missing instead of failing: what stands in its place is told with the values. */
  const NOT_RUN: Readonly<Record<string, "valueNotRunMessage" | "valueNotRunComment">> = { approval: "valueNotRunMessage", handoff: "valueNotRunMessage", notify: "valueNotRunMessage", "issue.update": "valueNotRunComment" };
  const variables = $derived([copy.sheet.templateHint, ...(node && NOT_RUN[node.type] ? [copy.sheet[NOT_RUN[node.type]!]] : [])]);
  const settings = useSettings();
  /** What a body field's text area holds: the JSON as typed, which may not parse yet. */
  let jsonText = $state<{ key: string; text: string } | null>(null);
  const nodeProblems = $derived(problems.filter((issue) => !onAField(issue) && !linesLeft.includes(issue)));
  const catalog = $derived(catalogOf(editor.programs));
  /** The program an `agent.start` names, as the catalog knows it. */
  const programOf = (current: WorkflowNode) => catalog.find((program) => program.id === programIdOf(current));
  const aiName = (name: string): string => editor.ais?.find(({ key }) => key === name)?.label ?? name;
  /** What this pick's sessions start by themselves, whatever AI it chooses. */
  const ownStarts = $derived(node?.type === "session.pick" && node.config.ai !== undefined ? startsWithOwnProgram(editor.draft, node.id) : []);
  function setProgram(program: string): void {
    if (node && program === "" && followed) update({ ...node, config: followingConfig(node.config) });
    else setField("program", program);
  }
  /** ⚠ ONLY A STEP THAT KNOWS `aiFrom` MAY TAKE ITS AI FROM AN ANSWER: the server refuses one that comes to a name not listed there. */
  const answers = $derived(node && WORKFLOW_NODE_TYPES[node.type]?.fields.aiFrom ? answeredAis(editor.draft, node) : []);
  /** The names an answer may come to are the judge's own answers to begin with. */
  function setAi(name: string | undefined): void {
    setTaking("ai", name);
    const answered = answers.find((one) => one.value === name);
    if (answered && node?.config.aiFrom === undefined) setField("aiFrom", answered.names);
  }
  /** Every name the step may come to. */
  const aiNames = $derived(node ? aiNamings({ nodes: [node] }).map(({ name }) => name) : []);
  function letFollow(start: WorkflowNode): void {
    editor.apply(replaceNode(editor.draft, start.id, { ...start, config: followingConfig(start.config) }));
  }
  const triggerTypes = NODE_TYPE_ORDER.filter((type) => isTriggerType(type));
  const UNSET = "__unset__";
  let heading = $state<HTMLElement | null>(null);
  let root = $state<HTMLElement | null>(null);
  /** The heading takes focus whenever the panel opens on a node, or switches to another. */
  let focused: string | null = null;
  $effect(() => {
    const id = node?.id ?? null;
    if (!id || id === focused || !heading) return;
    focused = id;
    void tick().then(() => heading?.focus({ preventScroll: true }));
  });
  /** Widgets a person types into; a choice from a list needs no length or range hint. */
  const TYPED_WIDGETS = new Set(["text", "textarea", "number", "lines", "tags"]);

  function fieldProblems(name: string): string[] {
    return node ? fieldMessages(problems.filter((issue) => !aboutJobLimit(issue)), node, name, copy) : [];
  }

  /**
   * A command of the clean-up runs on a host, or on the host of a session the run picked: the run gave that session back,
   * so `session` only names where, and the two are never set together.
   */
  const cleanupCommand = $derived(node?.type === "host.exec" && cleanupNodeIds(editor.draft).has(node.id));

  function fieldLabel(name: string): string {
    if (cleanupCommand && name === "session") return copy.sheet.cleanupSession;
    return fieldLabelOf(node?.type ?? "", name, copy);
  }

  function valueLabel(name: string, value: string): string {
    return choiceLabel(name, value, copy);
  }

  /**
   * What is said about a field besides its name: `about` stands behind the circled i at its label, `rule` (what may be
   * written, and what to know before it is) under its control. The step's own words for both, or the field's.
   */
  function fieldWords(name: string): { about?: string; rule?: string } {
    const type = node?.type ?? "";
    // Closed in a clean-up, the switch says why and not what it would be good for. Left on there, the problem says it.
    if (cleanupCommand && name === "detached") return node?.config.detached === true ? {} : { rule: copy.sheet.detachedCleanup };
    const ownAbout = (copy.typeFieldHints as Record<string, Record<string, string> | undefined>)[type]?.[name];
    const ownRule = (copy.typeFieldRules as Record<string, Record<string, string> | undefined>)[type]?.[name];
    if (ownAbout || ownRule) return { about: ownAbout, rule: ownRule };
    return { about: (copy.fieldHints as Record<string, string | undefined>)[name], rule: (copy.fieldRules as Record<string, string | undefined>)[name] };
  }

  /** Names both for a screen reader: neither is in the field's label. */
  function describedBy(id: string, name: string): string | undefined {
    const { about, rule } = fieldWords(name);
    return [about ? `${id}-about` : "", rule ? `${id}-rule` : ""].filter(Boolean).join(" ") || undefined;
  }

  /** Widgets of several controls: their label names the group, and the description is the group's. */
  const GROUPS: ReadonlySet<string> = new Set(["aiNames", "aiLabels", "hosts", "unclearWhen", "runEnds", "checkRules", "execOutcomes", "outcomes", "judgeChoices", "options", "facts", "approvers", "skip", "save", "detached", "issueMemory", "issueStage", "issueProjects"]);

  function update(next: WorkflowNode): void {
    if (!node || !editable) return;
    editor.apply(replaceNode(editor.draft, node.id, next));
  }

  function setField(name: string, value: unknown): void {
    if (!node) return;
    update({ ...node, config: configWith(node.type, node.config, name, value, name === "connection" ? connectionKind(value) : undefined) });
  }

  /** What a step's settings were before one of them took others away: put back when it is unset again while the panel is open. */
  const beforeTaking = new Map<string, Record<string, unknown>>();

  /** Sets a field that takes others away while it is set (`TAKES_AWAY`), or unsets it and gives those back. */
  function setTaking(name: string, value: unknown): void {
    if (!node) return;
    const key = `${node.id}:${name}`;
    if (value !== undefined) {
      if (node.config[name] === undefined) beforeTaking.set(key, node.config);
      return setField(name, value);
    }
    update({ ...node, config: configUntaken(node.type, node.config, name, beforeTaking.get(key)) });
    beforeTaking.delete(key);
  }

  function jsonOf(current: WorkflowNode, name: string): { text: string; invalid: boolean } {
    const key = `${current.id}:${name}`;
    if (jsonText?.key === key) return { text: jsonText.text, invalid: parsedJson(jsonText.text) === INVALID };
    const value = current.config[name];
    return { text: value === undefined ? "" : JSON.stringify(value, null, 2), invalid: false };
  }

  const INVALID = Symbol("invalid");
  function parsedJson(text: string): unknown {
    if (text.trim() === "") return undefined;
    try {
      return JSON.parse(text) as unknown;
    } catch {
      return INVALID;
    }
  }

  /** Keeps what was typed; the config takes it once it parses, so a half-typed brace is not an error on every key. */
  function setJson(current: WorkflowNode, name: string, text: string): void {
    jsonText = { key: `${current.id}:${name}`, text };
    const parsed = parsedJson(text);
    if (parsed !== INVALID) setField(name, parsed);
  }

  function setOwn(key: "name" | "timeoutMs" | "onError", value: string | number | undefined): void {
    if (!node) return;
    const next: WorkflowNode = { ...node };
    if (value === undefined || value === "") delete next[key];
    else if (key === "name" && typeof value === "string") next.name = value;
    else if (key === "timeoutMs" && typeof value === "number") next.timeoutMs = value;
    else if (key === "onError" && (value === "stop" || value === "continue")) next.onError = value;
    update(next);
  }

  /** Sets where a step works. In a clean-up command the host and the session it names the host by take each other's place. */
  function setTarget(name: string, value: string | undefined): void {
    if (!node) return;
    if (!cleanupCommand || value === undefined) return setField(name, value);
    const { session: _session, hostId: _hostId, ...config } = node.config;
    update({ ...node, config: { ...config, [name]: value } });
  }

  function setRetry(part: "attempts" | "delayMs", raw: string): void {
    if (node) update(withRetryPart(node, part, raw));
  }

  function numberOf(raw: string): number | undefined {
    if (raw.trim() === "") return undefined;
    const value = Number(raw);
    return Number.isFinite(value) ? value : undefined;
  }

  function text(value: unknown): string {
    return typeof value === "string" ? value : "";
  }

  // `labels` and `grants` ride along untouched: renaming an option keeps what it says in other
  // languages and what it grants.
  type OptionRow = { id: string; label: string; labels?: unknown; grants?: unknown };
  function optionsOf(value: unknown): OptionRow[] {
    if (!Array.isArray(value)) return [];
    return value.map((option) => {
      const record = option !== null && typeof option === "object" ? (option as Record<string, unknown>) : {};
      return {
        id: text(record.id),
        label: text(record.label),
        ...(record.labels !== undefined ? { labels: record.labels } : {}),
        ...(record.grants !== undefined ? { grants: record.grants } : {}),
      };
    });
  }

  const TITLE: TranslationPart = { kind: "words", name: "title" };
  const MESSAGE: TranslationPart = { kind: "words", name: "message" };
  function optionPart(id: string): TranslationPart {
    return { kind: "option", id };
  }

  function setTranslation(language: string, part: TranslationPart, value: string): void {
    if (!node || !editable) return;
    update({ ...node, config: withTranslation(node.config, language, part, value) });
  }

  /** A language's own name as its catalog writes it, or its code for one the app has no catalog for. */
  function languageName(language: string): string {
    return localeNames[language] ?? language;
  }

  function setOption(index: number, part: "id" | "label", value: string): void {
    if (!node) return;
    const rows = optionsOf(node.config.options).map((row, at) => (at === index ? { ...row, [part]: value } : row));
    setField("options", rows);
  }

  /** The permissions an answer grants, as typed; an empty box grants nothing and writes no key. */
  function setOptionGrants(index: number, raw: string): void {
    if (!node) return;
    const names = grantsOf(raw);
    const rows = optionsOf(node.config.options).map((row, at) => {
      if (at !== index) return row;
      const next: OptionRow = { ...row };
      delete next.grants;
      return names.length > 0 ? { ...next, grants: names } : next;
    });
    setField("options", rows);
  }

  function grantsText(value: unknown): string {
    return Array.isArray(value) ? value.filter((name) => typeof name === "string").join(", ") : "";
  }

  function addOption(): void {
    if (!node) return;
    const rows = optionsOf(node.config.options);
    const taken = new Set(rows.map((row) => row.id));
    let n = rows.length + 1;
    while (taken.has(`option${n}`)) n++;
    setField("options", [...rows, { id: `option${n}`, label: fmt(copy.sheet.optionDefault, { n }) }]);
  }

  function setFact(index: number, part: "label" | "value", typed: string): void {
    if (!node) return;
    setField("facts", factEditRows(node.config.facts).map((row, at) => (at === index ? { ...row, [part]: typed } : row)));
  }

  function addFact(): void {
    if (!node) return;
    setField("facts", withFactAdded(factEditRows(node.config.facts)));
  }

  function removeFact(index: number): void {
    if (!node) return;
    const rows = factEditRows(node.config.facts).filter((_, at) => at !== index);
    setField("facts", rows.length > 0 ? rows : undefined);
  }

  function factPart(index: number): TranslationPart {
    return { kind: "fact", index };
  }

  function removeOption(index: number): void {
    if (!node) return;
    setField("options", optionsOf(node.config.options).filter((_, at) => at !== index));
  }

  /** A judge's answer as the form edits it; its labels in other languages ride along untouched. */
  type ChoiceRow = { id: string; description: string; label?: string; labels?: unknown; unanimous?: true };
  function judgeChoicesOf(value: unknown): ChoiceRow[] {
    if (!Array.isArray(value)) return [];
    return value.map((choice) => {
      const record = choice !== null && typeof choice === "object" ? (choice as Record<string, unknown>) : {};
      return {
        id: text(record.id),
        description: text(record.description),
        ...(typeof record.label === "string" ? { label: record.label } : {}),
        ...(record.labels !== undefined ? { labels: record.labels } : {}),
        ...(record.unanimous === true ? { unanimous: true as const } : {}),
      };
    });
  }

  function setChoice(index: number, part: "id" | "description" | "label", value: string): void {
    if (!node) return;
    const before = judgeChoicesOf(node.config.choices);
    const undecided = part === "id" ? undecidedAfterRename(node.config.undecided, before.map((row) => row.id), index, value) : node.config.undecided;
    setField("choices", before.map((row, at) => {
      if (at !== index) return row;
      const next = { ...row, [part]: value };
      // A cleared label is no label, so the branch reads as its id instead of saving "".
      if (part === "label" && value.length === 0) delete next.label;
      return next;
    }));
    if (undecided !== node.config.undecided) setField("undecided", undecided);
  }

  /** Whether an answer is taken only when every answer is that one. Off is left out, so a judge never set so reads as before. */
  function setUnanimous(index: number, on: boolean): void {
    if (!node) return;
    setField("choices", judgeChoicesOf(node.config.choices).map((row, at) => {
      if (at !== index) return row;
      const { unanimous: _unanimous, ...rest } = row;
      return on ? { ...rest, unanimous: true as const } : rest;
    }));
  }

  function addChoice(): void {
    if (!node) return;
    const rows = judgeChoicesOf(node.config.choices);
    const taken = new Set(rows.map((row) => row.id));
    let n = rows.length + 1;
    while (taken.has(`answer${n}`)) n++;
    setField("choices", [...rows, { id: `answer${n}`, label: fmt(copy.sheet.choiceDefault, { n }), description: "" }]);
  }

  /** What a list of `choices` calls a step: two of one name say their ids too. */
  function namesAmong(choices: readonly { id: string }[]): (id: string) => string {
    const names = choices.map((choice) => titleOf(choice.id));
    return (id) => {
      const name = titleOf(id);
      return names.filter((one) => one === name).length > 1 ? `${name} (${id})` : name;
    };
  }

  /** The pick names a step, not a session number. Distinguish hosts before falling back to an id. */
  function sessionLabels(ids: readonly string[]): Map<string, string> {
    const labels = new Map<string, string>();
    const counts = new Map<string, number>();
    for (const id of ids) {
      const selected = editor.draft.nodes.find((candidate) => candidate.id === id)?.config.hostIds;
      const names = Array.isArray(selected) ? hosts.filter((host) => selected.includes(host.id)).map((host) => host.label) : [];
      const where = names.length ? names.join(", ") : Array.isArray(selected) && selected.length ? "" : copy.sheet.anyHost;
      const text = [titleOf(id), where].filter(Boolean).join(" · ");
      labels.set(id, text);
      counts.set(text, (counts.get(text) ?? 0) + 1);
    }
    for (const [id, text] of labels) if (counts.get(text)! > 1) labels.set(id, `${text} (${id})`);
    return labels;
  }

  /** The steps one of the settings may name, as a list shows them. */
  function stepOptions(choices: readonly StepChoice[], refusals: Readonly<Partial<Record<StepRefusal, string>>>) {
    const nameOf = namesAmong(choices);
    return choices.map((choice) => ({ id: choice.id, name: nameOf(choice.id), refused: choice.refusal === null ? null : (refusals[choice.refusal] ?? "") }));
  }

  /** Where a judge's answers come from: a look's hosts, or the ones written here (null), with the lines that hang on them. */
  function setAnswersFrom(current: WorkflowNode, look: string | null): void {
    if (!editable) return;
    // A step of a run under way is sent by itself, and its lines follow there: the editor shows them (`WorkflowEditor.apply`).
    const lines = apply === undefined;
    const aside = editor.answersAside.get(current.id) ?? null;
    if (look === null) {
      editor.apply(askAboutAnswers(editor.draft, current.id, aside, defaultConfig(current.type, newNodeWords(copy, i18n.locale)), lines));
      editor.answersAside.delete(current.id);
      return;
    }
    if (choosesHost(current.config)) return setField("choicesFrom", look);
    const changed = askAboutHosts(editor.draft, current.id, look, lines);
    if (!changed) return;
    editor.answersAside.set(current.id, changed.aside);
    editor.apply(changed.definition);
  }

  /** What is wrong with the step itself. A line on a branch it no longer has is named: the graph may show several. */
  const hanging = $derived([node, apply ? editor.node(node?.group ?? null) : null].flatMap((from) => (from && node ? hangingLines(editor.draft, from, editor.answersAside.get(node.id) ?? null, i18n.locale) : [])));
  /** In a run, what a judge that changes over now chooses between (`judgeLines`); null for one that does not, and in the editor. */
  const turnedTo = $derived.by((): "hosts" | "answers" | null => {
    const before = apply && node?.type === "agent.judge" ? editor.saved.nodes.find((one) => one.id === node.id) : undefined;
    if (!node || !before || choosesHost(before.config) === choosesHost(node.config)) return null;
    return choosesHost(node.config) ? "hosts" : "answers";
  });
  /** The lines that cannot follow it: said at the field that was changed, for nothing can be sent while there is one. */
  const linesLeft = $derived(turnedTo === null ? [] : problems.filter((issue) => issue.code === "EDGE_BAD_CONDITION"));
  /** Whether the host it chose led on: every answer takes that way now. */
  const answersGoOneWay = $derived(turnedTo === "answers" && editor.saved.edges.some((edge) => edge.from === node?.id && edge.when === JUDGE_HOST_BRANCH));
  function problemText(issue: WorkflowIssue): string {
    const line = issue.code === "EDGE_BAD_CONDITION" ? hanging.find((one) => one.id === issue.edgeId) : undefined;
    return line ? fmt(apply ? copy.sheet.lineHangsRun : copy.sheet.lineHangs, { when: line.when, step: titleOf(line.to) }) : issueText(issue, copy);
  }

  function removeChoice(index: number): void {
    if (!node) return;
    setField("choices", judgeChoicesOf(node.config.choices).filter((_, at) => at !== index));
  }

  /** A task's outcome as the form edits it: the branch's name, and the pattern its result is matched by. */
  type OutcomeRow = { name: string; pattern: string; labels?: unknown };
  function outcomesOf(value: unknown): OutcomeRow[] {
    if (!Array.isArray(value)) return [];
    return value.map((outcome) => {
      const record = outcome !== null && typeof outcome === "object" ? (outcome as Record<string, unknown>) : {};
      return { name: text(record.name), pattern: text(record.pattern), ...(record.labels !== undefined ? { labels: record.labels } : {}) };
    });
  }

  function setOutcome(index: number, part: keyof OutcomeRow, value: string): void {
    if (!node) return;
    setField("outcomes", outcomesOf(node.config.outcomes).map((row, at) => (at === index ? { ...row, [part]: value } : row)));
  }

  function setOutcomeRow(index: number, next: OutcomeRow): void {
    if (!node) return;
    setField("outcomes", outcomesOf(node.config.outcomes).map((row, at) => (at === index ? next : row)));
  }

  function addOutcome(): void {
    if (!node) return;
    const rows = outcomesOf(node.config.outcomes);
    const taken = new Set(rows.map((row) => row.name));
    let n = rows.length + 1;
    while (taken.has(`outcome${n}`)) n++;
    // The pattern starts empty: the save names it as the problem, where a guess would match the wrong line.
    setField("outcomes", [...rows, { name: `outcome${n}`, pattern: "" }]);
  }

  function removeOutcome(index: number): void {
    if (!node) return;
    setField("outcomes", outcomesOf(node.config.outcomes).filter((_, at) => at !== index));
  }

  /** The headings a task's long form is read by: what it reads back, and how it reminds. */
  const SECTIONS: Readonly<Record<string, Readonly<Record<string, "taskResult" | "taskNudges" | "taskQuestions">>>> = {
    [TASK_TYPE]: { result: "taskResult", nudges: "taskNudges", questions: "taskQuestions" },
    "agent.wait": { questions: "taskQuestions" },
  };

  function toggleHost(id: string, on: boolean): void {
    if (!node) return;
    const current = Array.isArray(node.config.hostIds) ? node.config.hostIds.map(String) : [];
    setField("hostIds", on ? [...new Set([...current, id])] : current.filter((value) => value !== id));
  }
</script>

{#snippet rules(spec: FieldSpec)}
  {@const constraint = constraintText(spec.field, copy)}
  {@const rule = fieldWords(spec.name).rule}
  {#if rule}<p id={`node-${node?.id}-${spec.name}-rule`} class="text-muted-foreground text-xs" data-testid="workflow-field-hint">{rule}</p>{/if}
  {#if constraint && TYPED_WIDGETS.has(spec.widget)}
    <p class="text-muted-foreground text-xs">{constraint}</p>
  {/if}
{/snippet}

<!--
  A field's name, with the circled i that holds what it is for. The first field that takes template variables has them
  behind the same one. Pulled into the label's line, so a 24px button does not grow the row. On touch the row grows to
  the button's 44px: pulled in, its lower 8px lay under the field below.
-->
{#snippet label(id: string, spec: FieldSpec)}
  {@const words = fieldWords(spec.name)}
  <div class="flex min-h-4 items-center gap-1">
    {#if spec.widget === "localized"}
      <!-- A heading, not a label: the boxes below each have their own. -->
      <p class="text-sm leading-none font-medium">{fieldLabel(spec.name)}</p>
    {:else}
      <Label id={`${id}-label`} for={id}>{fieldLabel(spec.name)}{spec.field.required ? " *" : ""}</Label>
    {/if}
    {#if spec.name === variablesAt}
      <span class="relative -my-3 inline-flex pointer-coarse:my-0">
        <InfoHint label={words.about ? fieldLabel(spec.name) : copy.sheet.variables} text={words.about ? [words.about, ...variables] : variables} />
        <!-- The list of variables is for whoever opens it: read with the field each time, it would bury the field's own words. -->
        {#if words.about}<span id={`${id}-about`} class="sr-only">{words.about}</span>{/if}
      </span>
    {:else if words.about}
      <span class="-my-3 inline-flex pointer-coarse:my-0"><InfoHint label={fieldLabel(spec.name)} text={words.about} descriptionId={`${id}-about`} /></span>
    {/if}
  </div>
{/snippet}

{#snippet control(current: WorkflowNode, spec: FieldSpec)}
  {@const id = `node-${current.id}-${spec.name}`}
  {@const described = describedBy(id, spec.name)}
  {@const value = current.config[spec.name]}
  {#if spec.widget === "text"}
    <Input class="tap-target" {id} aria-describedby={described} value={text(value)} disabled={!editable} oninput={(event) => setField(spec.name, event.currentTarget.value)} data-testid="workflow-field-input" />
  {:else if spec.widget === "textarea"}
    <Textarea {id} aria-describedby={described} rows={6} value={text(value)} disabled={!editable} oninput={(event) => setField(spec.name, event.currentTarget.value)} data-testid="workflow-field-input" />
    {#if current.type === "session.pick" && spec.name === "prefer" && editable}
      <!-- What steps before this one say about a host, written for the person: the ids in it are nobody's to remember. -->
      {#each hostSources(editor.draft, current.id).filter((source) => !text(value).includes(source.value)) as source (source.id)}
        <Button variant="outline" size="sm" class="tap-target h-auto w-fit max-w-full justify-start text-left whitespace-normal" onclick={() => setField(spec.name, withHostSource(value, source))} data-testid="workflow-prefer-source" data-step={source.id}>
          <PlusIcon class="size-4" aria-hidden="true" /><span class="min-w-0 wrap-anywhere">{fmt(source.kind === "chosen" ? copy.sheet.preferChosen : copy.sheet.preferPrinted, { step: titleOf(source.id) })}</span>
        </Button>
      {/each}
    {/if}
  {:else if spec.widget === "number"}
    <Input class="tap-target" {id} aria-describedby={described} type="number" inputmode="numeric" value={typeof value === "number" ? String(value) : ""} disabled={!editable} oninput={(event) => setField(spec.name, numberOf(event.currentTarget.value))} data-testid="workflow-field-input" />
  {:else if spec.widget === "choices"}
    <Input class="tap-target" {id} inputmode="numeric" value={choicesText(value)} disabled={!editable} onchange={(event) => setField(spec.name, choicesOf(event.currentTarget.value))} data-testid="workflow-field-input" />
    <p class="text-muted-foreground text-xs">{copy.sheet.choicesHint}</p>
  {:else if spec.widget === "switch"}
    {@const defaultOn = spec.name === "holdAccount"}
    <Switch {id} aria-describedby={described} class="tap-area" checked={value === undefined ? defaultOn : value === true} disabled={!editable}
      onCheckedChange={(checked) => setField(spec.name, defaultOn && checked ? undefined : checked)} data-testid="workflow-field-input" />
  {:else if spec.widget === "lines"}
    <Textarea {id} aria-describedby={described} rows={3} class="max-h-60 font-mono text-xs" value={Array.isArray(value) ? value.join("\n") : ""} disabled={!editable} oninput={(event) => setField(spec.name, linesOf(event.currentTarget.value))} data-testid="workflow-field-input" />
    <p class="text-muted-foreground text-xs">{copy.sheet.onePerLine}</p>
  {:else if spec.widget === "tags"}
    <Input class="tap-target" {id} aria-describedby={described} value={Array.isArray(value) ? value.join(", ") : ""} disabled={!editable} onchange={(event) => setField(spec.name, tagsOf(event.currentTarget.value))} data-testid="workflow-field-input" />
    <p class="text-muted-foreground text-xs">{copy.sheet.commaSeparated}</p>
  {:else if spec.widget === "keys"}
    <Input class="tap-target" {id} value={Array.isArray(value) ? value.join(", ") : ""} disabled={!editable} autocapitalize="none" autocomplete="off" spellcheck={false} onchange={(event) => { const keys = answerKeysOf(event.currentTarget.value); setField(spec.name, keys); event.currentTarget.value = keys.join(", "); }} data-testid="workflow-field-input" />
    <p class="text-muted-foreground text-xs" data-testid="workflow-field-keys-hint">{fmt(copy.sheet.keysHint, { keys: answerKeyNames() })}</p>
  {:else if spec.widget === "select"}
    {@const chosen = text(value) || choiceDefault(spec) || ""}
    <Select.Root type="single" value={chosen || UNSET} disabled={!editable} onValueChange={(next) => setField(spec.name, next === UNSET ? undefined : choiceWritten(spec.name, next))}>
      <Select.Trigger {id} aria-describedby={described} class="tap-target w-full" data-testid="workflow-field-select">{chosen ? valueLabel(spec.name, chosen) : copy.sheet.unset}</Select.Trigger>
      <Select.Content>
        {#if !spec.field.required && !choiceDefault(spec)}<Select.Item value={UNSET}>{copy.sheet.unset}</Select.Item>{/if}
        {#each spec.field.values ?? [] as option (option)}<Select.Item value={option}>{valueLabel(spec.name, option)}</Select.Item>{/each}
      </Select.Content>
    </Select.Root>
  {:else if spec.widget === "session"}
    {@const picks = sessionChoices(editor.draft, current)}
    {@const none = cleanupCommand ? copy.sheet.unset : copy.sheet.automatic}
    {@const labels = sessionLabels(picks)}
    {@const selected = labels.get(text(value)) ?? (text(value) || none)}
    <Select.Root type="single" value={text(value) || UNSET} disabled={!editable} onValueChange={(next) => setTarget(spec.name, next === UNSET ? undefined : next)}>
      <Select.Trigger {id} aria-describedby={described} class="tap-target w-full min-w-0" title={selected} data-testid="workflow-field-select"><SelectName text={selected} /></Select.Trigger>
      <Select.Content>
        <Select.Item class="pointer-coarse:min-h-11" value={UNSET}>{none}</Select.Item>
        {#each picks as pick (pick)}<Select.Item class="pointer-coarse:min-h-11" value={pick}><SelectName text={labels.get(pick) ?? pick} wrap /></Select.Item>{/each}
      </Select.Content>
    </Select.Root>
  {:else if spec.widget === "since"}
    {@const steps = sinceChoices(editor.draft, current)}
    <!-- A step that is gone stays in the list by its id, so that what the save refuses can be seen there. -->
    {@const since = [...steps, ...(text(value) && !steps.includes(text(value)) ? [text(value)] : [])].map((step) => ({ id: step }))}
    {@const nameOf = namesAmong(since)}
    <StepSelect {id} describedBy={described} value={text(value)} shown={text(value) ? nameOf(text(value)) : copy.checkRule.since} options={since.map((step) => ({ id: step.id, name: nameOf(step.id), refused: null }))}
      lead={copy.sheet.unset} {editable} onChange={(next) => setField(spec.name, next ?? undefined)} testid="workflow-field-since" />
  {:else if spec.widget === "pick"}
    {@const options = stepOptions(pickChoices(editor.draft, current.id), copy.sheet.pickRefused)}
    <StepSelect {id} describedBy={described} value={text(value)} shown={options.find((option) => option.id === text(value))?.name ?? (text(value) || copy.sheet.pickChoose)} {options}
      none={{ name: copy.sheet.pickNone, refused: copy.sheet.pickNoneWhy }} {editable} onChange={(next) => setField(spec.name, next ?? undefined)} />
  {:else if spec.widget === "unclearWhen"}
    <UnclearWhenField config={current.config} noProgram={looksWithoutProgram(editor.draft, current.config)} {editable} onChange={(next) => setField(spec.name, next)} />
  {:else if spec.widget === "runEnds"}
    <CleanupEndsField {id} when={value} {editable} onChange={(next) => setField(spec.name, next)} />
  {:else if spec.widget === "answersFrom"}
    {@const options = stepOptions(lookChoices(editor.draft, current.id), copy.sheet.lookRefused).map((option) => ({ ...option, name: fmt(copy.sheet.answersLook, { step: option.name }) }))}
    <StepSelect {id} describedBy={described} value={text(value)} shown={options.find((option) => option.id === text(value))?.name ?? (text(value) || copy.sheet.answersHere)} {options}
      lead={copy.sheet.answersHere} none={{ name: copy.sheet.lookNone, refused: copy.sheet.lookNoneWhy }} {editable} onChange={(next) => setAnswersFrom(current, next)} testid="workflow-answers-from" />
    {#each linesLeft as issue, index (index)}<p class="text-status-danger text-xs wrap-anywhere" data-testid="workflow-field-problem">{problemText(issue)}</p>{/each}
    {#if answersGoOneWay}<p class="text-muted-foreground text-xs" data-testid="workflow-answers-one-way">{copy.sheet.answersOneWay}</p>{/if}
  {:else if spec.widget === "resume"}
    {@const choices = resumeChoices(editor.draft, current)}
    <ResumeField {id} value={text(value)} {choices} nameOf={namesAmong(choices)} {editable} onChange={(step) => setTaking(spec.name, step)} />
  {:else if spec.widget === "detached"}
    <ExecJobField {id} node={current} cleanup={cleanupCommand} {editable} bad={problems.some(aboutJobLimit)}
      onSwitch={(on) => setTaking(spec.name, on || undefined)} onLimit={(raw) => setField("timeLimitMinutes", numberOf(raw))} />
  {:else if spec.widget === "checkRules"}
    <CheckRulesField {id} {value} issues={problems} {editable} onChange={(rules) => setField(spec.name, rules)} />
  {:else if spec.widget === "execOutcomes"}
    <ExecOutcomesField {id} {value} issues={problems} {editable} unconnected={unconnectedOutcomes} onChange={(rows) => setField(spec.name, rows)} />
  {:else if spec.widget === "program"}
    <ProgramPicker {id} value={text(value)} {catalog} reported={programChoices(hosts, editor.draft, current, catalog.map((program) => program.id))} disabled={!editable} {canManage} clearable={!spec.field.required || followed !== null} unset={followed ? fmt(copy.sheet.followsPick, { step: titleOf(followed.step) }) : undefined}
      onChange={setProgram} onCatalog={(next) => (editor.programs = next)} />
    {#if programChoices(hosts, editor.draft, current).unknown}<p class="text-muted-foreground text-xs" data-testid="workflow-program-unknown">{copy.sheet.programUnknown}</p>{/if}
    {#if followed && follows && followed.names.length > 0}<p class="text-muted-foreground text-xs wrap-anywhere" data-testid="workflow-follows-pick">{followed.names.length === 1 ? fmt(copy.sheet.followsPickNow, { step: titleOf(followed.step), name: aiName(followed.names[0] ?? "") }) : fmt(copy.sheet.followsPickAmong, { step: titleOf(followed.step), names: followed.names.map(aiName).join(", ") })}</p>{/if}
  {:else if spec.widget === "ai"}
    <AiChoice {id} value={text(value)} rows={editor.ais} own={current.type === "session.pick" ? copy.sheet.aiOwn : copy.sheet.aiOwnClaude} answers={answers.map(({ step, value: answer }) => ({ value: answer, name: fmt(copy.sheet.aiAnswer, { step: titleOf(step) }) }))} {editable} describedBy={described} onChange={setAi} />
    {#if current.type === "agent.judge" && value !== undefined && mayLeaveClaude(aiNames, editor.ais, catalog)}<p class="text-status-warning text-xs" data-testid="workflow-ai-vendor">{copy.sheet.aiJudgeVendor}</p>{/if}
    {#if current.type === "agent.run" && value !== undefined}<p class="text-muted-foreground text-xs" data-testid="workflow-ai-run-only">{copy.sheet.aiRunOnly}</p>{/if}
    {#each ownStarts as start (start.id)}
      <div class="grid min-w-0 justify-items-start gap-1" data-testid="workflow-ai-own-start" data-step={start.id}>
        <p class="text-status-warning text-xs wrap-anywhere">{fmt(copy.sheet.aiStartsOwn, { step: titleOf(start.id), program: catalog.find(({ id: program }) => program === start.config.program)?.label ?? text(start.config.program) })}</p>
        {#if editable}<Button variant="outline" size="sm" class="tap-target h-auto max-w-full text-left whitespace-normal" onclick={() => letFollow(start)} data-testid="workflow-ai-let-follow">{copy.sheet.aiStartsFollow}</Button>{/if}
      </div>
    {/each}
  {:else if spec.widget === "aiNames"}
    <AiPairs {id} pairs={aiPairsOf(value)} labelled={false} max={AI_FROM_MAX} rows={editor.ais} {editable} onChange={(pairs) => setField(spec.name, pairs.length > 0 ? pairs.map(({ ai }) => ai) : undefined)} />
  {:else if spec.widget === "aiLabels"}
    <AiPairs {id} pairs={aiPairsOf(value)} labelled max={AI_LABELS_MAX} rows={editor.ais} {editable} onChange={(pairs) => setField(spec.name, pairs.length > 0 ? pairs : undefined)} />
  {:else if spec.widget === "aiStep"}
    {@const labels = spec.name === "labelsOf"}
    {@const steps = stepsBefore(editor.draft, current, labels ? ["issue.find", "issue.get"] : ["session.pick"])}
    {@const named = [...steps, ...(text(value) && !steps.includes(text(value)) ? [text(value)] : [])].map((step) => ({ id: step }))}
    {@const nameOf = namesAmong(named)}
    {@const lead = labels ? copy.sheet.aiLabelsOfChoose : copy.sheet.aiOtherAny}
    <StepSelect {id} describedBy={described} value={text(value)} shown={text(value) ? nameOf(text(value)) : lead} options={named.map((step) => ({ id: step.id, name: nameOf(step.id), refused: null }))}
      {lead} {editable} onChange={(next) => setField(spec.name, next ?? undefined)} testid={`workflow-field-${spec.name}`} />
  {:else if spec.widget === "model"}
    {@const program = programOf(current)}
    <ModelPicker {id} value={text(value)} program={program?.label ?? (text(current.config.program) || null)} supported={program?.model ?? true}
      suggestions={modelChoices(program, hosts)} disabled={!editable} onChange={(model) => setField(spec.name, model)} />
  {:else if spec.widget === "effort"}
    {@const program = programOf(current)}
    {@const levels = program?.efforts ?? []}
    {@const chosen = text(value)}
    {@const supported = program?.effort ?? false}
    {#if supported && levels.length === 0}
      <Input class="tap-target" {id} value={chosen} placeholder={copy.sheet.effortDefault} disabled={!editable} oninput={(event) => setField(spec.name, event.currentTarget.value.trim() || undefined)} data-testid="workflow-field-effort" />
    {:else}
      <Select.Root type="single" value={chosen || UNSET} disabled={!editable || (!supported && !chosen)} onValueChange={(next) => setField(spec.name, next === UNSET ? undefined : next)}>
        <Select.Trigger {id} class="tap-target w-full" data-testid="workflow-field-effort">{chosen ? valueLabel(spec.name, chosen) : copy.sheet.effortDefault}</Select.Trigger>
        <Select.Content>
          <Select.Item value={UNSET}>{copy.sheet.effortDefault}</Select.Item>
          {#each levels as level (level)}<Select.Item value={level}>{valueLabel(spec.name, level)}</Select.Item>{/each}
          {#if chosen && !levels.includes(chosen)}<Select.Item value={chosen}>{valueLabel(spec.name, chosen)}</Select.Item>{/if}
        </Select.Content>
      </Select.Root>
    {/if}
    {#if program && !supported}<p class="text-muted-foreground text-xs" data-testid="workflow-effort-hint">{fmt(copy.sheet.effortNotSupported, { program: program.label })}</p>{/if}
  {:else if spec.widget === "permission"}
    {@const program = programOf(current)}
    {@const modes = followed && follows && editor.ais ? ["cli", ...followedModes(followed.names, editor.ais, catalog)] : permissionChoices(program, current.type)}
    {@const alone = current.type === "agent.run"}
    {@const chosen = text(value) === (alone ? "cli" : "default") ? "" : text(value)}
    {@const unsaid = alone ? valueLabel(spec.name, "cli") : copy.sheet.permissionDefault}
    <Select.Root type="single" value={chosen || UNSET} disabled={!editable} onValueChange={(next) => setField(spec.name, next === UNSET ? undefined : next)}>
      <Select.Trigger {id} aria-describedby={described} class="tap-target w-full" data-testid="workflow-field-permission">{chosen ? valueLabel(spec.name, chosen) : unsaid}</Select.Trigger>
      <Select.Content>
        <Select.Item value={UNSET}>{unsaid}</Select.Item>
        {#each modes as mode (mode)}<Select.Item value={mode}>{valueLabel(spec.name, mode)}</Select.Item>{/each}
        {#if chosen && !(modes as readonly string[]).includes(chosen)}<Select.Item value={chosen}>{valueLabel(spec.name, chosen)}</Select.Item>{/if}
      </Select.Content>
    </Select.Root>
    <!-- The words on what asks first are about a CLI somebody sits at: an `agent.run` has its own rule. -->
    {#if !alone}<p class="text-muted-foreground text-xs" data-testid="workflow-permission-hint">{permissionHint(chosen, program, copy)}</p>{/if}
    {#if follows}
      {#if chosen && chosen !== "cli"}<p class="text-muted-foreground text-xs" data-testid="workflow-follows-modes">{copy.sheet.followsModes}</p>{/if}
      {#if asksBeforeNothing(current.config.permissionMode)}<p class="text-status-warning text-xs" data-testid="workflow-ai-asks-nothing">{copy.sheet.aiAsksNothing}</p>{/if}
    {/if}
  {:else if spec.widget === "schedule"}
    <ScheduleEditor {id} cron={text(value)} timezone={text(current.config.timezone) || undefined} disabled={!editable}
      onChange={(next) => { if (node) update({ ...node, config: withField(withField(node.config, "cron", next.cron), "timezone", next.timezone) }); }} />
  {:else if spec.widget === "hosts"}
    {@const chosen = Array.isArray(value) ? value.map(String) : []}
    <div class="grid max-h-40 gap-1 overflow-y-auto rounded-md border p-2">
      {#each hosts as host (host.id)}
        <Label class="flex items-center gap-2 font-normal pointer-coarse:min-h-11">
          <Checkbox checked={chosen.includes(host.id)} disabled={!editable} onCheckedChange={(checked) => toggleHost(host.id, checked === true)} />
          <span class="truncate">{host.label}</span>
        </Label>
      {/each}
    </div>
    {#if chosen.length === 0}<p class="text-muted-foreground text-xs">{copy.sheet.anyHost}</p>{/if}
  {:else if spec.widget === "host"}
    <Select.Root type="single" value={text(value) || UNSET} disabled={!editable} onValueChange={(next) => setTarget(spec.name, next === UNSET ? undefined : next)}>
      <Select.Trigger {id} aria-describedby={described} class="tap-target w-full min-w-0" title={hosts.find((host) => host.id === text(value))?.label ?? (text(value) || copy.sheet.unset)} data-testid="workflow-field-select"><SelectName text={hosts.find((host) => host.id === text(value))?.label ?? (text(value) || copy.sheet.unset)} /></Select.Trigger>
      <Select.Content>
        <Select.Item value={UNSET}>{copy.sheet.unset}</Select.Item>
        {#each hosts as host (host.id)}<Select.Item value={host.id}><SelectName text={host.label} wrap /></Select.Item>{/each}
      </Select.Content>
    </Select.Root>
    {#if hostCannot(current.type, hosts.find((host) => host.id === text(value)), current.config)}<p class="text-status-danger text-xs" data-testid="workflow-host-cannot">{current.type === "agent.run" ? copy.sheet.hostCannotRunClaude : copy.sheet.hostCannotRunJob}</p>{/if}
  {:else if spec.widget === "connection"}
    <!-- An issue step speaks a tracker's API, so only a GitHub or Jira connection can serve it. -->
    {@const trackerOnly = node?.type.startsWith("issue.") === true}
    {@const connections = (editor.connections ?? []).filter((connection) => !trackerOnly || connection.kind !== "http")}
    {@const chosen = text(value)}
    {@const known = connections.find((connection) => connection.name === chosen)}
    {@const plain = trackerOnly && !known && (editor.connections ?? []).some((connection) => connection.name === chosen)}
    <Select.Root type="single" value={chosen || UNSET} disabled={!editable} onValueChange={(next) => setField(spec.name, next === UNSET ? undefined : next)}>
      <Select.Trigger {id} class="min-w-0 tap-target w-full" data-testid="workflow-field-connection" title={chosen || copy.sheet.connectionChoose}><SelectName text={chosen || copy.sheet.connectionChoose} /></Select.Trigger>
      <Select.Content>
        {#each connections as connection (connection.id)}
          <Select.Item value={connection.name} label={connection.name}>
            <span class="flex min-w-0 flex-col">
              <span class="truncate" title={connection.name}>{connection.name}</span>
              <span class="text-muted-foreground truncate text-xs">{connection.kind !== "http" ? `${i18n.t.httpConnections.kinds[connection.kind]} · ` : ""}{connection.baseUrl}</span>
            </span>
          </Select.Item>
        {/each}
        {#if chosen && !known}<Select.Item value={chosen}>{chosen}</Select.Item>{/if}
      </Select.Content>
    </Select.Root>
    {#if known}
      <p class="text-muted-foreground truncate text-xs" data-testid="workflow-connection-target">{fmt(copy.sheet.connectionTarget, { url: known.baseUrl, methods: known.methods.join(", ") })}</p>
    {:else if plain}
      <p class="text-status-danger text-xs" data-testid="workflow-connection-not-tracker">{copy.sheet.connectionTracker}</p>
    {:else if chosen && editor.connections}
      <p class="text-status-danger text-xs" data-testid="workflow-connection-missing">{fmt(copy.sheet.connectionMissing, { name: chosen })}</p>
    {:else if editor.connections && connections.length === 0}
      <p class="text-muted-foreground text-xs" data-testid="workflow-connection-none">{trackerOnly ? copy.sheet.connectionTracker : copy.sheet.connectionNone}</p>
    {/if}
    {#if canManage && settings}
      <Button variant="ghost" size="sm" class="tap-target w-fit" onclick={() => settings.show("httpConnections")} data-testid="workflow-connection-settings">
        <SettingsIcon class="size-4" aria-hidden="true" />{copy.sheet.connectionSettings}
      </Button>
    {/if}
  {:else if spec.widget === "json"}
    {@const json = jsonOf(current, spec.name)}
    <Textarea {id} rows={6} class="font-mono text-xs" value={json.text} placeholder={copy.sheet.jsonPlaceholder} disabled={!editable} aria-invalid={json.invalid}
      oninput={(event) => setJson(current, spec.name, event.currentTarget.value)} data-testid="workflow-field-json" />
    {#if json.invalid}<p class="text-status-danger text-xs" data-testid="workflow-json-invalid">{copy.sheet.jsonInvalid}</p>{/if}
    <p class="text-muted-foreground text-xs">{copy.sheet.jsonHint}</p>
  {:else if spec.widget === "options"}
    {@const rows = optionsOf(value)}
    <div class="grid gap-2">
      {#each rows as row, index (index)}
        <div class="grid gap-1.5" data-testid="workflow-option-row">
          <div class="flex items-center gap-2">
            <Input class="tap-target w-24 shrink-0 font-mono text-xs" aria-label={copy.sheet.optionId} value={row.id} disabled={!editable} oninput={(event) => setOption(index, "id", event.currentTarget.value)} />
            <Input class="tap-target min-w-0 flex-1" aria-label={copy.sheet.optionLabel} value={row.label} disabled={!editable} oninput={(event) => setOption(index, "label", event.currentTarget.value)} />
            {#if editable}
              <Button variant="ghost" size="icon-sm" class="shrink-0 pointer-coarse:size-11" aria-label={fmt(copy.sheet.removeOption, { label: row.label || row.id })} onclick={() => removeOption(index)}>
                <XIcon class="size-4" aria-hidden="true" />
              </Button>
            {/if}
          </div>
          <!-- What choosing this answer grants the run's session; a person on the run's page is the only one who can choose it. -->
          <div class="flex items-center gap-2">
            <KeyRoundIcon class="text-muted-foreground size-4 shrink-0" aria-hidden="true" />
            <Input class="tap-target min-w-0 flex-1 font-mono text-xs" aria-label={fmt(copy.sheet.optionGrants, { label: row.label || row.id })} placeholder={copy.sheet.optionGrantsNone}
              value={grantsText(row.grants)} disabled={!editable} autocapitalize="none" autocomplete="off" spellcheck={false}
              onchange={(event) => { setOptionGrants(index, event.currentTarget.value); event.currentTarget.value = grantsOf(event.currentTarget.value).join(", "); }}
              data-testid="workflow-option-grants" data-option={row.id} />
          </div>
        </div>
      {/each}
      <p class="text-muted-foreground text-xs" data-testid="workflow-option-grants-hint">{copy.sheet.optionGrantsHint} {copy.sheet.optionGrantsWho}</p>
      {#if editable}
        <Button variant="outline" size="sm" class="tap-target w-fit" onclick={addOption}><PlusIcon class="size-4" aria-hidden="true" />{copy.sheet.addOption}</Button>
      {/if}
    </div>
  {:else if spec.widget === "judgeUndecided"}
    {@const rows = judgeChoicesOf(current.config.choices)}
    {@const chosen = rows.find((row) => row.id === text(value))}
    {@const shown = chosen?.label || text(value) || copy.sheet.unset}
    <Select.Root type="single" value={text(value) || UNSET} disabled={!editable} onValueChange={(next) => setField(spec.name, next === UNSET ? undefined : next)}>
      <Select.Trigger {id} class="tap-target w-full min-w-0" title={shown} data-testid="workflow-field-select"><SelectName text={shown} /></Select.Trigger>
      <Select.Content>
        <Select.Item value={UNSET}>{copy.sheet.unset}</Select.Item>
        <!-- One that needs every answer cannot be where a split goes. Two rows may hold the same id while it is typed. -->
        {#each rows.filter((row) => row.id && !row.unanimous) as row, index (index)}<Select.Item value={row.id}><SelectName text={row.label || row.id} wrap /></Select.Item>{/each}
      </Select.Content>
    </Select.Root>
  {:else if spec.widget === "judgeChoices"}
    {@const rows = judgeChoicesOf(value)}
    <div class="grid gap-3">
      {#each rows as row, index (index)}
        <div class="grid gap-1.5 rounded-md border p-2" data-testid="workflow-choice-row">
          <div class="flex items-center gap-2">
            <Input class="tap-target min-w-0 flex-1 basis-0 font-mono text-xs" aria-label={copy.sheet.choiceId} value={row.id} disabled={!editable} oninput={(event) => setChoice(index, "id", event.currentTarget.value)} data-testid="workflow-choice-id" />
            <Input class="tap-target min-w-0 flex-1 basis-0" aria-label={copy.sheet.choiceLabel} placeholder={row.id} value={row.label ?? ""} disabled={!editable} oninput={(event) => setChoice(index, "label", event.currentTarget.value)} data-testid="workflow-choice-label" />
            {#if editable}
              <Button variant="ghost" size="icon-sm" class="shrink-0 pointer-coarse:size-11" aria-label={fmt(copy.sheet.removeChoice, { label: row.label || row.id })} onclick={() => removeChoice(index)}>
                <XIcon class="size-4" aria-hidden="true" />
              </Button>
            {/if}
          </div>
          <Textarea rows={2} aria-label={copy.sheet.choiceDescription} placeholder={copy.sheet.choiceDescription} value={row.description} disabled={!editable} oninput={(event) => setChoice(index, "description", event.currentTarget.value)} />
          {#if asksSeveral(current.config)}
            <div class="flex items-center gap-2">
              <Switch id={`${id}-unanimous-${index}`} class="tap-area" checked={row.unanimous === true} disabled={!editable} onCheckedChange={(on) => setUnanimous(index, on)} data-testid="workflow-choice-unanimous" />
              <Label for={`${id}-unanimous-${index}`} class="text-xs font-normal">{copy.sheet.choiceUnanimous}</Label>
            </div>
          {/if}
        </div>
      {/each}
      {#if editable}
        <Button variant="outline" size="sm" class="tap-target w-fit" onclick={addChoice}><PlusIcon class="size-4" aria-hidden="true" />{copy.sheet.addChoice}</Button>
      {/if}
    </div>
  {:else if spec.widget === "outcomes"}
    <!-- In order: the first outcome whose pattern matches is the branch the task takes. -->
    {@const rows = outcomesOf(value)}
    <div class="grid gap-2" data-testid="workflow-outcomes">
      {#each rows as row, index (index)}
        <div class="grid gap-1.5" data-testid="workflow-outcome-block">
        <div class="flex min-w-0 items-center gap-2" data-testid="workflow-outcome-row">
          <Input class="tap-target min-w-0 flex-1 basis-0 font-mono text-xs" aria-label={copy.sheet.outcomeName} value={row.name} disabled={!editable} oninput={(event) => setOutcome(index, "name", event.currentTarget.value)} data-testid="workflow-outcome-name" />
          <Input class="tap-target min-w-0 flex-[2] basis-0 font-mono text-xs" aria-label={copy.sheet.outcomePattern} placeholder={copy.sheet.outcomePattern} value={row.pattern} disabled={!editable} oninput={(event) => setOutcome(index, "pattern", event.currentTarget.value)} data-testid="workflow-outcome-pattern" />
          {#if editable}
            <Button variant="ghost" size="icon-sm" class="shrink-0 pointer-coarse:size-11" aria-label={fmt(copy.sheet.removeOutcome, { name: row.name })} onclick={() => removeOutcome(index)} data-testid="workflow-outcome-remove">
              <XIcon class="size-4" aria-hidden="true" />
            </Button>
          {/if}
        </div>
        <OutcomeLabelsField id={`${id}-outcome-${index}`} {row} siblings={rows} {editable} onChange={(next) => setOutcomeRow(index, next as OutcomeRow)} />
        </div>
      {/each}
      {#if editable && rows.length < TASK_OUTCOMES_MAX}
        <Button variant="outline" size="sm" class="tap-target w-fit" onclick={addOutcome} data-testid="workflow-outcome-add"><PlusIcon class="size-4" aria-hidden="true" />{copy.sheet.addOutcome}</Button>
      {/if}
    </div>
  {:else if spec.widget === "questions"}
    <!--
      Who answers what the coding CLI asks while the step waits: an AI that judges each question, or a person (no block).
      The two boxes belong to the AI, so they show only then. The bounds are the spec's.
    -->
    {@const asked = questionsOf(value)}
    {@const block = (value ?? {}) as Record<string, unknown>}
    <div class="grid gap-3" data-testid="workflow-field-questions">
      <Select.Root type="single" value={asked ? "ai" : "person"} disabled={!editable} onValueChange={(next) => setField(spec.name, questionsFor(next === "ai" ? "ai" : "person", value))}>
        <Select.Trigger {id} class="tap-target w-full" data-testid="workflow-questions-by">{asked ? copy.sheet.questionsAi : copy.sheet.questionsPerson}</Select.Trigger>
        <Select.Content>
          <Select.Item value="ai">{copy.sheet.questionsAi}</Select.Item>
          <Select.Item value="person">{copy.sheet.questionsPerson}</Select.Item>
        </Select.Content>
      </Select.Root>
      {#if asked}
        <p class="text-muted-foreground -mt-1.5 text-xs" data-testid="workflow-questions-cost">{copy.sheet.questionsAiCost}</p>
        <div class="grid gap-1.5">
          <Label for={`${id}-rules`}>{copy.sheet.questionsRules}</Label>
          <Textarea id={`${id}-rules`} rows={3} maxlength={QUESTIONS_RULES_MAX} value={asked.rules} placeholder={copy.sheet.questionsRulesPlaceholder} disabled={!editable}
            oninput={(event) => setField(spec.name, withQuestionsRules(block, event.currentTarget.value))} data-testid="workflow-questions-rules" />
        </div>
        <div class="grid gap-1.5">
          <Label for={`${id}-max`}>{copy.sheet.questionsMax}</Label>
          <Input class="tap-target" id={`${id}-max`} type="number" inputmode="numeric" min={QUESTIONS_MAX.min} max={QUESTIONS_MAX.max} placeholder={String(QUESTIONS_MAX.default)} value={asked.max === undefined ? "" : String(asked.max)} disabled={!editable}
            oninput={(event) => setField(spec.name, withQuestionsMax(block, numberOf(event.currentTarget.value)))} data-testid="workflow-questions-max" />
        </div>
        <div class="grid gap-1.5">
          <Label for={`${id}-person`}>{copy.sheet.questionsPersonMinutes}</Label>
          <Input class="tap-target" id={`${id}-person`} type="number" inputmode="numeric" min={QUESTIONS_PERSON_MINUTES.min} max={QUESTIONS_PERSON_MINUTES.max} value={asked.personMinutes === undefined ? "" : String(asked.personMinutes)} disabled={!editable}
            aria-describedby={`${id}-person-empty`} oninput={(event) => setField(spec.name, withQuestionsPersonMinutes(block, numberOf(event.currentTarget.value)))} data-testid="workflow-questions-person-minutes" />
          <p id={`${id}-person-empty`} class="text-muted-foreground text-xs">{copy.sheet.questionsPersonMinutesEmpty}</p>
        </div>
      {/if}
    </div>
  {:else if spec.widget === "issueMemory"}
    <IssueMemoryField {id} {editable} {value} names={editor.draft.issues?.state ?? []} filter={spec.field.kind === "stateFilter"}
      onChange={(next) => setField(spec.name, next)} />
  {:else if spec.widget === "issueStage"}
    {@const skip = skipOf(current.config.skip)}
    <IssueStageField {id} {editable} {value} name={spec.name} stages={editor.draft.issues?.stages ?? []}
      held={!!skip && skip.held !== "off"} cleanup={cleanupNodeIds(editor.draft).has(current.id)}
      onChange={(next) => setField(spec.name, next)} />
  {:else if spec.widget === "skip"}
    <!--
      The issue queue's memory: which issues `issue.find` passes over. Off is a node that looks at every issue
      the search finds; on, it starts from the defaults the API's spec names. The bounds are the spec's.
    -->
    {@const rule = skipOf(value)}
    <div class="grid gap-3" data-testid="workflow-field-skip">
      <div class="flex items-center gap-2">
        <Switch id={`${id}-on`} class="tap-area" checked={rule !== null} disabled={!editable} onCheckedChange={(checked) => setField(spec.name, checked ? { ...ISSUE_SKIP_DEFAULT } : undefined)} data-testid="workflow-skip-switch" />
        <Label for={`${id}-on`}>{copy.sheet.skipOn}</Label>
      </div>
      {#if rule}
        <div class="grid gap-1.5">
          <Label for={`${id}-held`}>{copy.sheet.skipHeld}</Label>
          <Select.Root type="single" value={rule.held} disabled={!editable} onValueChange={(next) => setField(spec.name, { ...rule, held: next })}>
            <Select.Trigger id={`${id}-held`} class="tap-target w-full" data-testid="workflow-skip-held">{valueLabel("held", rule.held)}</Select.Trigger>
            <Select.Content>
              {#each ISSUE_SKIP_HELD as option (option)}<Select.Item value={option}>{valueLabel("held", option)}</Select.Item>{/each}
            </Select.Content>
          </Select.Root>
        </div>
        <div class="grid gap-1.5">
          <Label for={`${id}-attempts`}>{copy.sheet.skipAttempts}</Label>
          <Input class="tap-target" id={`${id}-attempts`} type="number" inputmode="numeric" min={ISSUE_SKIP_LIMITS.maxAttempts.min} max={ISSUE_SKIP_LIMITS.maxAttempts.max} value={rule.maxAttempts === undefined ? "" : String(rule.maxAttempts)} disabled={!editable}
            oninput={(event) => setField(spec.name, withSkip(rule, "maxAttempts", numberOf(event.currentTarget.value)))} data-testid="workflow-skip-attempts" />
          <p class="text-muted-foreground text-xs">{copy.sheet.skipAttemptsEmpty}</p>
        </div>
        {#if rule.maxAttempts !== undefined}<IssueTriesField {id} {rule} {editable} onChange={(next) => setField(spec.name, next)} />{/if}
        <div class="grid gap-1.5">
          <Label for={`${id}-cooldown`}>{copy.sheet.skipCooldown}</Label>
          <Input class="tap-target" id={`${id}-cooldown`} type="number" inputmode="numeric" min={ISSUE_SKIP_LIMITS.cooldownMinutes.min} max={ISSUE_SKIP_LIMITS.cooldownMinutes.max} value={rule.cooldownMinutes === undefined ? "" : String(rule.cooldownMinutes)} disabled={!editable}
            oninput={(event) => setField(spec.name, withSkip(rule, "cooldownMinutes", numberOf(event.currentTarget.value)))} data-testid="workflow-skip-cooldown" />
        </div>
        <div class="flex items-center gap-3">
          <Switch id={`${id}-remember`} class="tap-area" checked={rule.remember === "always"} disabled={!editable}
            onCheckedChange={(on) => setField(spec.name, withField({ ...rule }, "remember", on ? "always" : undefined))} />
          <Label for={`${id}-remember`}>{copy.issueEditor.remember}</Label>
        </div>
        <IssueAgeField {id} {rule} {editable} {enabledAt} onChange={(next) => setField(spec.name, next)} />
      {:else}
        <p class="text-muted-foreground text-xs">{copy.sheet.skipOff}</p>
      {/if}
    </div>
  {:else if spec.widget === "save"}
    <!--
      Saving the issue to a host as files. Off, the node only reads. On, the node needs a host or a session (the fields
      below), and the sentence below says what authority that takes: the same as a command on that host.
    -->
    {@const saving = saveOf(value)}
    <div class="grid gap-3" data-testid="workflow-field-save">
      <div class="flex items-center gap-2">
        <Switch id={`${id}-on`} class="tap-area" checked={saving !== null} disabled={!editable} onCheckedChange={(checked) => setField(spec.name, checked ? {} : undefined)} data-testid="workflow-save-switch" />
        <Label for={`${id}-on`}>{copy.sheet.saveOn}</Label>
      </div>
      <p class="text-muted-foreground text-xs" data-testid="workflow-save-gate">{copy.sheet.saveGate}</p>
      {#if saving}
        <div class="grid gap-1.5">
          <Label for={`${id}-folder`}>{copy.sheet.saveFolder}</Label>
          <Input class="tap-target font-mono text-xs" id={`${id}-folder`} value={saving.folder ?? ""} disabled={!editable} oninput={(event) => setField(spec.name, withSave(saving, "folder", event.currentTarget.value.trim()))} data-testid="workflow-save-folder" />
          <p class="text-muted-foreground text-xs">{copy.sheet.saveFolderFormat} {copy.sheet.saveFolderHint}</p>
        </div>
        <div class="flex items-center gap-2">
          <Switch id={`${id}-attachments`} class="tap-area" checked={saving.attachments} disabled={!editable} onCheckedChange={(checked) => setField(spec.name, withSave(saving, "attachments", checked))} data-testid="workflow-save-attachments" />
          <Label for={`${id}-attachments`}>{copy.sheet.saveAttachments}</Label>
        </div>
        {#if saving.attachments}
          <!-- Both boxes on one line, also where one name takes two. -->
          <div class="grid grid-cols-2 items-end gap-3">
            <div class="grid gap-1.5">
              <Label for={`${id}-file`}>{copy.sheet.saveMaxFile}</Label>
              <Input class="tap-target" id={`${id}-file`} type="number" inputmode="numeric" min={ISSUE_SAVE_LIMITS.maxFileMiB.min} max={ISSUE_SAVE_LIMITS.maxFileMiB.max} placeholder={String(ISSUE_SAVE_LIMITS.maxFileMiB.default)} value={saving.maxFileMiB === undefined ? "" : String(saving.maxFileMiB)} disabled={!editable}
                oninput={(event) => setField(spec.name, withSave(saving, "maxFileMiB", numberOf(event.currentTarget.value)))} data-testid="workflow-save-max-file" />
            </div>
            <div class="grid gap-1.5">
              <Label for={`${id}-files`}>{copy.sheet.saveMaxFiles}</Label>
              <Input class="tap-target" id={`${id}-files`} type="number" inputmode="numeric" min={ISSUE_SAVE_LIMITS.maxFiles.min} max={ISSUE_SAVE_LIMITS.maxFiles.max} placeholder={String(ISSUE_SAVE_LIMITS.maxFiles.default)} value={saving.maxFiles === undefined ? "" : String(saving.maxFiles)} disabled={!editable}
                oninput={(event) => setField(spec.name, withSave(saving, "maxFiles", numberOf(event.currentTarget.value)))} data-testid="workflow-save-max-files" />
            </div>
          </div>
          <p class="text-muted-foreground text-xs">{copy.sheet.saveFilesHint}</p>
        {/if}
        <div class="grid gap-1.5">
          <div class="flex items-center gap-2">
            <Switch id={`${id}-keep`} class="tap-area" checked={saving.keep === "untilSucceeded"} disabled={!editable} onCheckedChange={(checked) => setField(spec.name, withSave(saving, "keep", checked ? "untilSucceeded" : undefined))} data-testid="workflow-save-keep" />
            <Label for={`${id}-keep`}>{copy.sheet.saveRemove}</Label>
          </div>
          <p class="text-muted-foreground text-xs">{copy.sheet.saveRemoveHint}</p>
        </div>
      {:else}
        <p class="text-muted-foreground text-xs">{copy.sheet.saveOff}</p>
      {/if}
    </div>
  {:else if spec.widget === "issueProjects"}
    <IssueProjectsField {id} nodeId={current.id} config={current.config} issues={problems} kind={connectionKind(current.config.connection)} {editable} {workflowId} onChange={(config) => update({ ...current, config })} />
  {:else if spec.widget === "facts"}
    <!-- Short lines from earlier steps that the card lists under the message; each label's other languages are set below, with the answers'. -->
    {@const rows = factEditRows(value)}
    {@const full = rows.length >= APPROVAL_FACTS_MAX}
    <div class="grid gap-2" data-testid="workflow-facts">
      {#each rows as row, index (index)}
        <div class="grid gap-1.5" data-testid="workflow-fact-row">
          <div class="flex items-center gap-2">
            <Input class="tap-target min-w-0 flex-1" aria-label={copy.sheet.factLabel} placeholder={copy.sheet.factLabel} value={row.label} disabled={!editable}
              oninput={(event) => setFact(index, "label", event.currentTarget.value)} data-testid="workflow-fact-label" />
            {#if editable}
              <Button variant="ghost" size="icon-sm" class="shrink-0 pointer-coarse:size-11" aria-label={fmt(copy.sheet.removeFact, { label: row.label || String(index + 1) })} onclick={() => removeFact(index)} data-testid="workflow-fact-remove">
                <XIcon class="size-4" aria-hidden="true" />
              </Button>
            {/if}
          </div>
          <Input class="tap-target min-w-0 font-mono text-xs" aria-label={fmt(copy.sheet.factValue, { label: row.label || String(index + 1) })} placeholder={copy.sheet.factValuePlaceholder}
            value={row.value} disabled={!editable} autocapitalize="none" autocomplete="off" spellcheck={false}
            oninput={(event) => setFact(index, "value", event.currentTarget.value)} data-testid="workflow-fact-value" />
        </div>
      {/each}
      {#if editable}
        <Button variant="outline" size="sm" class="tap-target w-fit" disabled={full} aria-describedby={full ? `${id}-facts-full` : undefined} onclick={addFact} data-testid="workflow-fact-add"><PlusIcon class="size-4" aria-hidden="true" />{copy.sheet.addFact}</Button>
        {#if full}<p id={`${id}-facts-full`} class="text-muted-foreground text-xs" data-testid="workflow-facts-full">{fmt(copy.sheet.factsMax, { max: APPROVAL_FACTS_MAX })}</p>{/if}
      {/if}
    </div>
  {:else if spec.widget === "approvers"}
    <ApproversField {value} {editable} onChange={(ids) => setField("approvers", ids)} />
  {:else if spec.widget === "localized"}
    <!--
      The approval's (or the hand-over's) words in other languages: what a reader of that language
      sees on the card, in the notification and in the run's record. An empty box shows the words above.
    -->
    {@const rows = optionsOf(current.config.options)}
    {@const facts = factEditRows(current.config.facts)}
    <div class="grid gap-3" data-testid="workflow-field-localized">
      <p class="text-muted-foreground text-xs">{copy.sheet.languagesEmpty}</p>
      {#each approvalLanguages(current.config, LOCALES) as language (language)}
        {@const group = `${id}-${language}`}
        <div class="grid gap-2 rounded-md border p-3" role="group" aria-labelledby={group} data-testid="workflow-language" data-language={language}>
          <p id={group} class="text-sm font-medium">{languageName(language)}</p>
          <!-- An approval translates its title and message; a hand-over only its message. -->
          {#if spec.field.values?.includes("title")}
            <div class="grid gap-1.5">
              <Label for={`${group}-title`} class="text-muted-foreground text-xs">{fieldLabel("title")}</Label>
              <Input class="tap-target" id={`${group}-title`} value={translationOf(current.config, language, TITLE)} placeholder={text(current.config.title)} disabled={!editable}
                oninput={(event) => setTranslation(language, TITLE, event.currentTarget.value)} data-testid="workflow-language-title" />
            </div>
          {/if}
          <div class="grid gap-1.5">
            <Label for={`${group}-message`} class="text-muted-foreground text-xs">{fieldLabel("message")}</Label>
            <Textarea id={`${group}-message`} rows={2} value={translationOf(current.config, language, MESSAGE)} placeholder={text(current.config.message)} disabled={!editable}
              oninput={(event) => setTranslation(language, MESSAGE, event.currentTarget.value)} data-testid="workflow-language-message" />
          </div>
          {#if rows.length > 0}
            <div class="grid grid-cols-[minmax(0,7rem)_minmax(0,1fr)] items-center gap-x-2 gap-y-1.5">
              {#each rows as row, index (index)}
                {@const option = optionPart(row.id)}
                <Label for={`${group}-option-${index}`} class="text-muted-foreground truncate text-xs" title={row.label || row.id}>{row.label || row.id}</Label>
                <Input class="tap-target" id={`${group}-option-${index}`} value={translationOf(current.config, language, option)} placeholder={row.label} disabled={!editable}
                  oninput={(event) => setTranslation(language, option, event.currentTarget.value)} data-testid="workflow-language-option" data-option={row.id} />
              {/each}
            </div>
          {/if}
          {#if facts.length > 0}
            <div class="grid grid-cols-[minmax(0,7rem)_minmax(0,1fr)] items-center gap-x-2 gap-y-1.5" data-testid="workflow-language-facts">
              {#each facts as fact, index (index)}
                {@const part = factPart(index)}
                <Label for={`${group}-fact-${index}`} class="text-muted-foreground truncate text-xs" title={fact.label}>{fact.label || index + 1}</Label>
                <Input class="tap-target" id={`${group}-fact-${index}`} value={translationOf(current.config, language, part)} placeholder={fact.label} disabled={!editable}
                  oninput={(event) => setTranslation(language, part, event.currentTarget.value)} data-testid="workflow-language-fact" data-index={index} />
              {/each}
            </div>
          {/if}
        </div>
      {/each}
    </div>
  {/if}
{/snippet}

<!-- Escape cancels while focus is in the panel; a menu or dialog it opened takes its own Escape first. -->
<svelte:window
  onkeydown={(event) => {
    if (event.key !== "Escape" || event.defaultPrevented || !root || !(event.target instanceof Node) || !root.contains(event.target)) return;
    event.preventDefault();
    onCancel();
  }}
/>

<!--
  Focus goes to the panel's heading, not its first field: on a phone a focused input raises
  the keyboard over the form the person opened to read.
-->
{#if node}
  {@const Icon = nodeIcon(node.type)}
  <aside
    class={[
      "bg-background flex min-h-0 shrink-0 flex-col",
      placement === "side" ? "w-[400px] max-w-[60%] border-l" : "h-[62dvh] max-h-[calc(100%-8rem)] w-full border-t",
    ]}
    aria-labelledby="workflow-node-panel-title"
    data-testid="workflow-node-panel"
    data-placement={placement}
    data-node-id={node.id}
    bind:this={root}
  >
    <header class="border-line-soft flex h-11 shrink-0 items-center gap-2 border-b pr-1 pl-4 pointer-coarse:h-12">
      <Icon class="text-muted-foreground size-4 shrink-0" aria-hidden="true" />
      <div class="flex min-w-0 flex-1 items-center gap-1">
        <h2 bind:this={heading} id="workflow-node-panel-title" tabindex="-1" class="min-w-0 truncate text-sm font-medium outline-none" aria-describedby={[about && "workflow-node-panel-about", nodeRule && "workflow-node-panel-rule"].filter(Boolean).join(" ") || undefined} data-testid="workflow-node-panel-title">
          {typeLabel(node.type, copy)}{#if node.name}: {node.name}{/if}
        </h2>
        {#if about}<InfoHint label={typeLabel(node.type, copy)} text={about} descriptionId="workflow-node-panel-about" />{/if}
      </div>
      <Button variant="ghost" size="icon" class="pointer-coarse:size-11" aria-label={copy.sheet.close} title={copy.sheet.close} onclick={onCancel} data-testid="workflow-node-panel-close">
        <XIcon class="size-4" aria-hidden="true" />
      </Button>
    </header>
      <div class="grid min-h-0 flex-1 content-start gap-4 overflow-y-auto p-4" data-testid="workflow-node-panel-body">
        <p class="text-muted-foreground font-mono text-2xs" data-testid="workflow-node-panel-id">{copy.sheet.id}: {node.id}</p>
        {#if nodeRule}<p id="workflow-node-panel-rule" class="text-sm" data-testid="workflow-node-panel-rule">{nodeRule}</p>{/if}
        {#if notice}<p class="text-muted-foreground text-xs" data-testid="workflow-node-panel-notice">{notice}</p>{/if}
        {#if nodeProblems.length > 0}
          <ul class="border-status-danger/40 bg-status-danger/5 text-status-danger grid gap-1 rounded-md border p-2 text-xs" data-testid="workflow-node-panel-problems">
            {#each nodeProblems as issue, index (index)}<li class="wrap-anywhere">{problemText(issue)}</li>{/each}
          </ul>
        {/if}
        {#if isTriggerType(node.type)}
          <div class="grid gap-1.5">
            <Label for="node-trigger-type">{copy.sheet.triggerType}</Label>
            <Select.Root type="single" value={node.type} disabled={!editable} onValueChange={(type) => { if (node) editor.apply(changeTrigger(editor.draft, node.id, type)); }}>
              <Select.Trigger id="node-trigger-type" class="tap-target w-full" data-testid="workflow-trigger-type">{typeLabel(node.type, copy)}</Select.Trigger>
              <Select.Content>
                {#each triggerTypes as type (type)}<Select.Item value={type}>{typeLabel(type, copy)}</Select.Item>{/each}
              </Select.Content>
            </Select.Root>
          </div>
        {/if}
        <div class="grid gap-1.5">
          <Label for="node-name">{copy.sheet.name}</Label>
          <Input class="tap-target" id="node-name" value={node.name ?? ""} placeholder={copy.sheet.namePlaceholder} disabled={!editable} oninput={(event) => setOwn("name", event.currentTarget.value)} data-testid="workflow-node-name" />
          {#each fieldProblems("name") as message, index (index)}<p class="text-status-danger text-xs">{message}</p>{/each}
        </div>
        {#if block}
          {@const values = inputValues(node)}
          <div class="grid grid-cols-1 gap-2">
            <div class="flex items-center gap-2">
              <span class="min-w-0 flex-1 font-medium wrap-anywhere">{block.name || block.id}</span>
              {#if editable && onEditBlock}
                <Button variant="outline" class="pointer-coarse:h-11" onclick={() => { if (block) onEditBlock?.(block.id); }} data-testid="workflow-call-edit">{copy.blocks.edit}</Button>
              {/if}
            </div>
            {#if !withheld}
              {#each block.inputs as key (key)}
                <Label for={`call-input-${key}`} class="wrap-anywhere">{key}</Label>
                <Textarea class="min-h-11 min-w-0" rows={2} id={`call-input-${key}`} value={values[key] ?? ""} disabled={!editable}
                  oninput={(event) => setField("inputs", { ...values, [key]: event.currentTarget.value })} data-testid="workflow-call-input" />
              {/each}
              {#each Object.keys(block.outputs ?? {}) as key (key)}
                <code class="text-xs wrap-anywhere">{`{{ nodes.${node.id}.output.${key} }}`}</code>
              {/each}
            {/if}
          </div>
        {/if}
        {#each fields as spec (spec.name)}
          {@const issues = fieldProblems(spec.name)}
          {@const section = SECTIONS[node.type]?.[spec.name]}
          {@const id = `node-${node.id}-${spec.name}`}
          {@const group = GROUPS.has(spec.widget)}
          {#if section}<h3 class="text-muted-foreground border-t pt-4 text-xs font-medium uppercase" data-testid="workflow-field-section" data-section={section}>{copy.sheet[section]}</h3>{/if}
          <div class="grid gap-1.5" role={group ? "group" : undefined} aria-labelledby={group ? `${id}-label` : undefined} aria-describedby={group ? describedBy(id, spec.name) : undefined} data-testid="workflow-field" data-field={spec.name} data-invalid={issues.length > 0}>
            <!-- The schedule editor labels its own controls; a second label above "Repeats" read as a stutter. -->
            {#if spec.widget !== "schedule"}{@render label(id, spec)}{/if}
            {@render control(node, spec)}
            {#each issues as message, index (index)}<p class="text-status-danger text-xs" data-testid="workflow-field-problem">{message}</p>{/each}
            {@render rules(spec)}
          </div>
        {/each}
        {#if inherited.length > 0}
          <section class="grid gap-2 border-t pt-4" aria-labelledby="node-inherited-title" data-testid="workflow-node-inherited-list">
            <div class="flex min-h-4 items-center gap-1">
              <h3 id="node-inherited-title" class="text-muted-foreground text-xs font-medium uppercase">{copy.sheet.inherited}</h3>
              <span class="-my-3 inline-flex pointer-coarse:my-0"><InfoHint label={copy.sheet.inherited} text={copy.sheet.inheritedHelp} /></span>
            </div>
            <ul class="grid gap-1.5 text-sm">
              {#each inherited as edge (edge.id)}
                <li class="grid gap-0.5" data-testid="workflow-node-inherited-row" data-when={edge.when} data-target={edge.to} data-scope={edge.scope}>
                  <span class="flex min-w-0 items-center gap-1.5">
                    <span class="shrink-0">{edgeConditionLabel(node, edge.when, copy, i18n.locale, editor.draft)}</span>
                    <ArrowRightIcon class="text-muted-foreground size-3.5 shrink-0" aria-hidden="true" />
                    <span class="min-w-0 truncate" title={titleOf(edge.to)}>{titleOf(edge.to)}</span>
                  </span>
                  <span class="text-muted-foreground text-xs">{edge.scope === "kind" ? fmt(copy.sheet.inheritedFromKind, { type: typeLabel(node.type, copy) }) : copy.sheet.inheritedFromAny}</span>
                </li>
              {/each}
            </ul>
          </section>
        {/if}
        <!-- The clean-up's entry does nothing itself: its time limit is the whole clean-up's, above. A repeat group waits for its steps, which have their own. -->
        {#if !isTriggerType(node.type) && node.type !== CLEANUP_ENTRY_TYPE && node.type !== REPEAT_TYPE && node.type !== BLOCK_CALL}
          <fieldset class="grid gap-3 border-t pt-4">
            <legend class="text-muted-foreground pt-4 text-xs font-medium uppercase">{copy.sheet.errorHandling}</legend>
            <div class="grid gap-1.5">
              <Label for="node-timeout">{copy.fields.timeoutMs}</Label>
              <Input class="tap-target" id="node-timeout" type="number" inputmode="numeric" value={node.timeoutMs === undefined ? "" : String(node.timeoutMs)} disabled={!editable} oninput={(event) => setOwn("timeoutMs", numberOf(event.currentTarget.value))} />
              {#each fieldProblems("timeoutMs") as message, index (index)}<p class="text-status-danger text-xs">{message}</p>{/each}
            </div>
            <div class="grid grid-cols-2 items-end gap-2">
              <div class="grid gap-1.5">
                <Label for="node-retry-attempts">{copy.fields.retryAttempts}</Label>
                <Input class="tap-target" id="node-retry-attempts" type="number" inputmode="numeric" value={retryShown(node).attempts} disabled={!editable} oninput={(event) => setRetry("attempts", event.currentTarget.value)} />
              </div>
              <div class="grid gap-1.5">
                <Label for="node-retry-delay">{copy.fields.retryDelayMs}</Label>
                <Input class="tap-target" id="node-retry-delay" type="number" inputmode="numeric" value={retryShown(node).delayMs} disabled={!editable || retryShown(node).attempts === ""} oninput={(event) => setRetry("delayMs", event.currentTarget.value)} />
              </div>
            </div>
            {#if node.type === "host.exec"}<RetryPendingField {node} {editable} onChange={update} />{/if}
            <!-- The waiting says what is wrong with it under its own boxes. -->
            {#if pendingProblems(node).size === 0}{#each fieldProblems("retry") as message, index (index)}<p class="text-status-danger text-xs">{message}</p>{/each}{/if}
            <div class="grid gap-1.5">
              <Label for="node-on-error">{copy.fields.onError}</Label>
              <Select.Root type="single" value={node.onError ?? UNSET} disabled={!editable} onValueChange={(next) => setOwn("onError", next === UNSET ? undefined : next)}>
                <Select.Trigger id="node-on-error" class="tap-target w-full">{node.onError ? valueLabel("onError", node.onError) : copy.sheet.unset}</Select.Trigger>
                <Select.Content>
                  <Select.Item value={UNSET}>{copy.sheet.unset}</Select.Item>
                  <Select.Item value="stop">{valueLabel("onError", "stop")}</Select.Item>
                  <Select.Item value="continue">{valueLabel("onError", "continue")}</Select.Item>
                </Select.Content>
              </Select.Root>
            </div>
          </fieldset>
        {/if}
        {#if workflow && node.type === NODE_RUN_TYPE}
          {#key node.id}<NodeRun {workflow} definition={editor.draft} dirty={editor.dirty} {node} {hosts} {editable} />{/key}
        {/if}
      </div>
      <footer class="flex shrink-0 items-center justify-between gap-2 border-t px-4 py-3 pointer-coarse:py-2">
        {#if editable && !isTriggerType(node.type)}
          <Button variant="ghost" class="text-status-danger hover:text-status-danger -ml-2.5 pointer-coarse:h-11" onclick={() => { if (node) onDeleteNode(node.id); }} data-testid="workflow-node-delete">
            <TrashIcon class="size-4" aria-hidden="true" />{copy.editor.deleteNode}
          </Button>
        {:else}
          <span></span>
        {/if}
        <div class="flex items-center gap-2">
          {#if editable}
            <Button variant="outline" class="pointer-coarse:h-11" onclick={onCancel} data-testid="workflow-node-panel-cancel">{copy.sheet.cancel}</Button>
            <Button class="pointer-coarse:h-11" disabled={apply ? apply.busy || problems.length > 0 : false} onclick={onApply} data-testid="workflow-node-panel-apply">{apply?.label ?? copy.sheet.apply}</Button>
          {:else}
            <Button variant="outline" class="pointer-coarse:h-11" onclick={onCancel} data-testid="workflow-node-panel-cancel">{copy.sheet.close}</Button>
          {/if}
        </div>
      </footer>
  </aside>
{/if}
