import { CLEANUP_ENTRY_TYPE, type WorkflowDefinition } from "@pdmux/core";

import { HOST_SAID } from "./agent-run";
import type { KeyBackedSession } from "../auth/key-surface";
import { withoutWrittenNames } from "../issue-trackers/issue-save-write";
import { withoutTranscripts } from "./exec-attempts";
import { choosesHost, keptOffer } from "./judge-hosts";
import type { RunGroupView } from "./run-group-views";
import type { QueueReason } from "./workflow-engine";
import type { PausedView } from "./workflow-pause";
import type { ApprovalView, RunDetail, StepView } from "./workflows.service";

/**
 * What a read-tier key gets of a workflow run: its status and nothing that came from a host
 * or from outside.
 *
 * Kept: the run's state, ending and sentence; the run's definition and its recorded changes
 * (who edited a run, and how: written by people, not by a host); each step's kind, title,
 * state, times, branch taken, failure code and sentence. Left out: each step's output and its
 * hook note (what it fell back on, read from the host),
 * (captured screen lines, command output, the trigger's content, an approval's rendered
 * text), the sessions a person typed into (`stopped`, `typedSinceEnd`) and the run's inputs. A step's output is where a host's text lands, so the whole
 * output goes, not a field of it. The sentence of a judge that gave no usable answer goes too, and the
 * names of the attachments a save wrote before it stopped, from the step, its group and the run
 * (`failureForReadKey`).
 */
export function isReadKey(session: KeyBackedSession): boolean {
  return session.apiKey?.tier === "read";
}

/** The codes whose sentence quotes what a CLI printed, or a folder on the host. */
const HOST_SENTENCES: ReadonlySet<string> = new Set(["JUDGE_FAILED", "JUDGE_NO_ANSWER", "JUDGE_UNSAFE", "AGENT_RUN_FAILED", "AGENT_RUN_NO_RESULT", "JOB_START_FAILED"]);

/**
 * A run's or a step's failure for a read-tier key. Most sentences are the server's own. A judge's is what the CLI on the
 * host printed, so it is left out and the code says what happened. A save that stopped partway names the attachments it
 * had written, which the tracker named: the sentence keeps how many.
 */
export function failureForReadKey<T extends { code: string | null; message: string | null }>(row: T): T {
  // A host refuses with any code: there the sentence itself says whose words follow.
  return row.code !== null && (HOST_SENTENCES.has(row.code) || row.message?.includes(HOST_SAID)) ? { ...row, message: null } : row.message === null ? row : { ...row, message: withoutWrittenNames(row.message) };
}

/** A page of runs as its reader gets it: a read-tier key without those sentences. */
export function runsForReader<T extends { runs: Array<{ code: string | null; message: string | null }> }>(page: T, readKey: boolean): T {
  return readKey ? { ...page, runs: page.runs.map(failureForReadKey) } : page;
}

/** The same run, without anything a host or an outside caller wrote into it. */
export function runForReadKey<T extends { inputs: Record<string, unknown>; steps: StepView[]; code?: string | null; message?: string | null; stopped?: unknown[]; typedSinceEnd?: unknown[] }>(run: T): T {
  return {
    ...run,
    ...("message" in run ? { message: failureForReadKey({ code: run.code ?? null, message: run.message ?? null }).message } : {}),
    ...("definition" in run ? { definition: definitionForReadKey(run.definition) } : {}),
    inputs: {},
    steps: run.steps.map(stepForReadKey),
    // What the steps reported is withheld, and so is the sum of it.
    ...("judgeCostUsd" in run ? { judgeCostUsd: null } : {}),
    ...("judgeApiKey" in run ? { judgeApiKey: null } : {}),
    ...("commandCostUsd" in run ? { commandCostUsd: null } : {}),
    ...("agentRunCostUsd" in run ? { agentRunCostUsd: null } : {}),
    // Which session somebody typed into, and how, came from a host.
    ...("stopped" in run ? { stopped: [] } : {}),
    ...("typedSinceEnd" in run ? { typedSinceEnd: [] } : {}),
  };
}

/** What an `agent.run` is asked, and where it works. */
const AGENT_RUN_WITHHELD: ReadonlySet<string> = new Set(["prompt", "hostId", "cwd"]);

/** A literal saved on subject.set must not be available through a definition or a later trace input. */
export function withoutStateValues<T extends { type?: unknown; config?: unknown }>(node: T): T {
  if (node.type !== "subject.set") return node;
  return { ...node, config: {} };
}

/** A call argument can supply a withheld setting under any name. Keep the block id, never its bindings. */
function redactNodes<T>(definition: T, reader: "key" | "team"): T {
  if (definition === null || typeof definition !== "object" || !("nodes" in definition) || !Array.isArray(definition.nodes)) return definition;
  const nodes = definition.nodes.map((node: { type?: unknown; config?: unknown }) => {
    if (reader === "team" && node.type === "session.pick") return withoutKeys(node, new Set(["prefer"]));
    if (node.config === null || typeof node.config !== "object") return node;
    if (node.type === "block.call") {
      const { inputs: _inputs, ...config } = node.config as Record<string, unknown>;
      return { ...node, config };
    }
    if (reader === "key" && node.type === "agent.run") {
      return { ...node, config: Object.fromEntries(Object.entries(node.config).filter(([key]) => !AGENT_RUN_WITHHELD.has(key))) };
    }
    return withoutStateValues(node);
  });
  const blocks = "blocks" in definition && Array.isArray(definition.blocks)
    ? definition.blocks.map((block: unknown) => redactNodes(block, reader))
    : undefined;
  return { ...definition, nodes, ...(blocks ? { blocks } : {}) };
}

/**
 * A definition for a read-tier key: as saved, but an `agent.run` says neither its prompt nor its place. ⚠ Whoever does
 * not get what a step printed does not get what Claude was asked to do with a host either. The settings are left out, not
 * emptied, so an export read this way is refused when it is imported instead of running without a prompt.
 */
export function definitionForReadKey<T>(definition: T): T {
  return redactNodes(definition, "key");
}

/** A trace of a saved definition for a read-tier key: it fills in the texts of an `agent.run` too, so the same ones go. */
export function traceForReadKey<T extends { visits: Array<{ nodeId: string; type: string; inputs: Array<{ field: string }>; unfilled: Array<{ field: string }> }>; unfilled: Array<{ nodeId: string; field: string }> }>(trace: T): T {
  const runs = new Set(trace.visits.filter((visit) => visit.type === "agent.run").map((visit) => visit.nodeId));
  const told = ({ field }: { field: string }): boolean => !AGENT_RUN_WITHHELD.has(field);
  return {
    ...trace,
    visits: trace.visits.map((visit) => (runs.has(visit.nodeId) ? { ...visit, inputs: visit.inputs.filter(told), unfilled: visit.unfilled.filter(told) } : visit)),
    unfilled: trace.unfilled.filter((item) => !runs.has(item.nodeId) || told(item)),
  };
}

/**
 * A workflow for a read-tier key: that it paused itself, when and by which run; not why, which a host may have written.
 * Its definition is `definitionForReadKey`'s.
 */
export function workflowForReadKey<T extends { paused: PausedView | null }>(workflow: T): T {
  return {
    ...workflow,
    ...("definition" in workflow ? { definition: definitionForReadKey(workflow.definition) } : {}),
    ...(workflow.paused ? { paused: { ...workflow.paused, reason: null } } : {}),
  };
}

function stepForReadKey(step: StepView): StepView {
  // Who may answer names people: like the output, it is not a read-tier key's.
  const { answer: _answer, ...rest } = step;
  return { ...failureForReadKey(rest), output: null, hookNote: null };
}

/**
 * A pending approval for a read-tier key: the workflow's name and the step's name, and
 * nothing rendered. The title and the message are filled from step outputs (a template may
 * name a host's output), so both are left out, and so are their translations.
 */
export function approvalForReadKey<T extends { title: string; message: string; nodeId: string; localized?: ApprovalView["localized"]; facts?: ApprovalView["facts"] }>(approval: T): T {
  // Its facts are filled from step outputs as well.
  const { localized: _dropped, facts: _facts, ...rest } = approval;
  return { ...rest, title: approval.nodeId, message: "" } as T;
}

/**
 * Keys of a workflow definition that name one of the owner's folders or hosts, or other people: an approval's
 * `approvers` are user ids of the owner's teammates, who need not be in the reader's team.
 */
const WITHHELD_DEFINITION_KEYS: ReadonlySet<string> = new Set(["cwd", "hostId", "hostIds", "approvers"]);

/**
 * A workflow's definition as a member reads it through a team share, as `shown` gives them a run: no step's
 * working folder, no host id of the owner's, no host a pick is to prefer and no approver's user id. The steps, their commands and edges stay,
 * to draw. Not the owner-only export, which is the document as saved.
 */
export function definitionForSharedReader<T>(definition: T): T {
  return redactNodes(withoutKeys(definition, WITHHELD_DEFINITION_KEYS), "team") as T;
}

/**
 * A field that says where on the owner's machines something is, by its name: a host (`hostId`, `hostIds`, `hostLabel`), a
 * session's key, or a folder or a file on a host (`cwd`, `home`, `path`, `folder`, `dir`, and any name ending in one, as
 * `issuePath`, `transcriptPath`, `trustedFolder`, `workingDir`). ⚠ BY SHAPE, NOT BY NODE: a step part added later is
 * covered without a list to remember. Only a value that can hold a place goes (text, a list, an object): a flag such as
 * `noteFolder: true` says nothing of where. Free text under any other name stays, what an agent answered above all.
 */
const OWNER_FIELD = /^(?:hostIds?|hostLabel|sessionKey|cwd|home|paths?|folders?|dirs?)$|[a-z0-9](?:Paths?|Folders?|Dirs?|HostIds?)$/;

function withoutOwnerFields(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutOwnerFields);
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).flatMap(([key, item]) => (OWNER_FIELD.test(key) && item !== null && (typeof item === "string" || typeof item === "object") ? [] : [[key, withoutOwnerFields(item)]])));
}

/**
 * A run as a member reads it through a team share (`GET /workflows/runs/:runId`): its definition as
 * `definitionForSharedReader` gives it, and no field of the owner's places (`OWNER_FIELD`) in any part of a step
 * (its host, its hook note, its output: an issue's saved folder and paths, a task's file) or of a session a person
 * typed into (`stopped`, `typedSinceEnd`). Nor is the place in the line a command reported its conversation with
 * (`withoutTranscripts`), nor which hosts a step found or passed over and whose account a pick took (`withoutOtherHosts`) or asked a model about (`withoutHostQuestions`). What the steps did and said, their states and the session's name stay,
 * to draw the run and say that somebody typed. So does why a step waits for its host (`heldFor`: `full`, `earlier`, …): one word of the
 * engine's, which names no host and counts nothing. A queued run's reason keeps its code alone (`queueReasonForSharedReader`),
 * and its lock group how many are ahead (`groupForSharedReader`).
 * Which tracker account wrote what goes as well (`withoutAccounts`).
 * An answer that holds a run (`{ run }`) is given with its run so.
 *
 * ⚠ NOR ANOTHER PERSON'S ID. An approval step's `approvers`, who decided it (`decision.byId`) and with which key
 * (`decision.via.keyId`), and who changed the run (`changes[].byId`) are user and key ids of the owner's teammates,
 * who need not be in the reader's team. Their names stay: the page says who, by name.
 */
export function runForSharedReader<T extends RunDetail | { run: RunDetail }>(value: T): T {
  if (!("steps" in value)) return { ...value, run: runForSharedReader(value.run) };
  const run = withoutHostQuestions(value);
  return {
    ...run,
    definition: definitionForSharedReader(run.definition),
    steps: run.steps.map(withoutOtherHosts).map(withoutAccounts).map((step) => withoutPeople({ ...(withoutOwnerFields({ ...step, output: step.output && withoutTranscripts(step.output, step.nodeType) }) as StepView), hostId: null })),
    stopped: value.stopped.map(withoutOwnerFields),
    typedSinceEnd: value.typedSinceEnd.map(withoutOwnerFields),
    changes: value.changes.map(({ byId: _byId, ...change }) => change),
    ...(value.queueReason ? { queueReason: queueReasonForSharedReader(value.queueReason) } : {}),
    ...(value.group ? { group: groupForSharedReader(value.group) } : {}),
  } as T;
}

/**
 * What a step says of hosts that have no part in the run: the ones a `session.look` found (`session-look.ts`), and those a `session.pick`
 * did not take (`skippedOutput`) or was to try first (`pick-prefer.ts`). Nor the account of the session it took and what that had left:
 * whose subscription the owner's machines use, and how much of it, is the owner's, as it is on the host's own page. ⚠ BY KIND: an `issue.find` says under `skipped` which issues it passed over.
 */
const OTHER_HOSTS: Readonly<Record<string, readonly string[]>> = {
  "session.look": ["hosts", "hostsMore", "count"],
  "session.pick": ["skipped", "skippedMore", "prefer", "account", "usage", "opening", "openFailed"],
};

/**
 * A step without them: their names are what other people called their own work. ⚠ THE WHOLE LIST, and the number left off it.
 * Without its hosts it would still say how many the owner has and what their sessions are doing.
 */
function withoutOtherHosts(step: StepView): StepView {
  const withheld = OTHER_HOSTS[step.nodeType];
  if (!withheld || !step.output) return step;
  return { ...step, output: Object.fromEntries(Object.entries(step.output).filter(([key]) => !withheld.includes(key))) };
}

/**
 * What an issue step says of tracker accounts: the account behind a name, and which one the owner's connection is. ⚠ A READER THROUGH A TEAM
 * GETS OF COMMENTS WHAT THEY GOT BEFORE THESE WERE THERE: the name, the time and the words `issue.get` read. `byConnection` goes too, for it
 * says beside a name whose credentials the owner uses; and a find's last comment, for a find showed no comment at all.
 */
const ISSUE_ACCOUNTS: ReadonlySet<string> = new Set(["authorId", "assigneeId", "connectionAccount", "byConnection"]);

function withoutAccounts(step: StepView): StepView {
  if (!step.nodeType.startsWith("issue.") || !step.output) return step;
  const { lastComment: _lastComment, ...found } = step.output;
  return { ...step, output: withoutKeys(step.nodeType === "issue.find" ? found : step.output, ISSUE_ACCOUNTS) as StepView["output"] };
}

/**
 * A run without what its judges were asked of hosts (`choicesFrom`, `judge-hosts.ts`): the hosts they chose among, and what the model
 * said, for its reason and the sentence of its failure name hosts in words. Nor whether it was asked: without a question there was one
 * host. Which one was chosen goes as every host does (`OWNER_FIELD`). ⚠ IN SUCH A RUN EVERY SENTENCE THAT QUOTES A CLI GOES
 * (`failureForReadKey`): a repeat group, the run and the first step of its clean-up repeat the one of the step that failed. A judge with
 * choices its author wrote stays as it is, and so does a run without another.
 */
function withoutHostQuestions(run: RunDetail): RunDetail {
  const asked = judgesOfHosts(run);
  if (asked.size === 0) return run;
  const outputOf = ({ nodeId, nodeType, output }: StepView): StepView["output"] => {
    if (asked.has(nodeId)) return withoutAnswers(output);
    return nodeType === CLEANUP_ENTRY_TYPE && output && "message" in output ? { ...output, message: failureForReadKey({ code: textOf(output.code), message: textOf(output.message) }).message } : output;
  };
  return {
    ...run,
    message: failureForReadKey({ code: run.code, message: run.message }).message,
    steps: run.steps.map((step) => ({ ...failureForReadKey(step), output: outputOf(step) })),
  };
}

const textOf = (value: unknown): string | null => (typeof value === "string" ? value : null);

/** The steps of a run, by id, whose judge is asked about hosts. */
export function judgesOfHosts(run: { definition: Pick<WorkflowDefinition, "nodes"> | null; steps: ReadonlyArray<Pick<StepView, "nodeId" | "output">> }): Set<string> {
  const asked = new Set((run.definition?.nodes ?? []).filter((node) => node.type === "agent.judge" && choosesHost(node.config)).map((node) => node.id));
  // A run nobody changed is given without its definition, and one somebody did may no longer have the judge whose step it keeps.
  for (const { nodeId, output } of run.steps) {
    const attempts: unknown[] = Array.isArray(output?.previousAttempts) ? output.previousAttempts : [];
    if ([output, ...attempts].some((one) => keptOffer(one as StepView["output"]).offered)) asked.add(nodeId);
  }
  return asked;
}

function withoutAnswers(output: StepView["output"]): StepView["output"] {
  if (!output) return output;
  const { offered: _offered, offeredMore: _more, asked: _asked, reason: _reason, verdict: _verdict, previousAttempts, failure, ...rest } = output;
  const unsaid = ({ offered: _hosts, offeredMore: _others, ...attempt }: Record<string, unknown>): Record<string, unknown> => ({ ...attempt, message: null, ...(attempt.failure === undefined ? {} : { failure: withoutAnswer(attempt.failure) }) });
  return {
    ...rest,
    ...(failure === undefined ? {} : { failure: withoutAnswer(failure) }),
    ...(Array.isArray(previousAttempts) ? { previousAttempts: previousAttempts.map(unsaid) } : {}),
  };
}

function withoutAnswer(failure: unknown): unknown {
  if (failure === null || typeof failure !== "object" || !("answer" in failure)) return failure;
  const { answer: _answer, ...rest } = failure;
  return rest;
}

/** A step without the ids of the people it names: the approvers its approval opened with, and who decided it with which key. */
function withoutPeople(step: StepView): StepView {
  const output = step.output && "approvers" in step.output ? Object.fromEntries(Object.entries(step.output).filter(([key]) => key !== "approvers")) : step.output;
  if (!step.decision) return { ...step, output };
  const { byId: _byId, via, ...decision } = step.decision;
  const keyless = via && "keyId" in via ? (({ keyId: _keyId, ...rest }) => rest)(via) : via;
  return { ...step, output, decision: { ...decision, ...(keyless ? { via: keyless } : {}) } as StepView["decision"] };
}

/**
 * Why a queued run waits, as a member reads it through a team share: the code, and not the numbers that come with it.
 * `OWNER_LIMIT`'s limit and open count are how many runs the owner has going; `WORKFLOW_LIMIT`'s go the same way, so
 * one rule covers a reason added later.
 */
export function queueReasonForSharedReader(reason: QueueReason): Pick<QueueReason, "code"> {
  return { code: reason.code };
}

/**
 * The lock group of a run as a member reads it through a team share: how many runs are ahead, and not which. They can
 * be runs of any workflow of the owner's, whose names and ids the share does not give.
 */
export function groupForSharedReader(group: RunGroupView): RunGroupView {
  return { ...group, blockedBy: [], ahead: group.blockedBy.length };
}

/**
 * A page of runs as a member reads it through a team share (`GET /workflows/runs?workflowId=`): each queued run's reason
 * by its code alone, and its lock group by how many are ahead. A run in `unsaid` (`unsaidRuns`) says how it failed by its code.
 */
export function runsForSharedReader<T extends { runs: Array<{ id: string; message: string | null; queueReason?: QueueReason; group?: RunGroupView | null }> }>(page: T, unsaid: Unsaid): T {
  return {
    ...page,
    runs: page.runs.map((run) => ({
      ...run,
      ...(unsaid.has(run.id) ? { message: null } : {}),
      ...(run.queueReason ? { queueReason: queueReasonForSharedReader(run.queueReason) } : {}),
      ...(run.group ? { group: groupForSharedReader(run.group) } : {}),
    })),
  };
}

/** Runs whose sentence a member through a team share is not given, by id, and what is said in its place where nothing else tells how the run failed. */
export type Unsaid = ReadonlyMap<string, string>;

/**
 * A workflow as a member reads it through a team share, in the list and on its page: its definition as `definitionForSharedReader`
 * gives it, and of a run that switched it off and is in `unsaid` how it failed, and not in whose words.
 */
export function workflowForSharedReader<T extends { paused: PausedView | null }>(workflow: T, unsaid: Unsaid): T {
  const { paused } = workflow;
  const reason = paused && unsaid.get(paused.runId);
  return {
    ...workflow,
    ...("definition" in workflow ? { definition: definitionForSharedReader(workflow.definition) } : {}),
    ...(reason ? { paused: { ...paused, reason } } : {}),
  };
}

function withoutKeys(value: unknown, keys: ReadonlySet<string>): unknown {
  if (Array.isArray(value)) return value.map((item) => withoutKeys(item, keys));
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).flatMap(([key, item]) => (keys.has(key) ? [] : [[key, withoutKeys(item, keys)]])));
}
