import { randomUUID } from "node:crypto";
import { hostInWorkflowScope, nodeRunProblem, nodeRunReads, nodeRunSteps, readableOutput, renderNodeFields, type TraceGiven, type WorkflowDefinition, type WorkflowNode } from "@pdmux/core";
import { In, IsNull, Not, type EntityManager, type QueryDeepPartialEntity } from "typeorm";

import { AppException } from "../common/app-exception";
import { choosesHost, offerOf } from "./judge-hosts";
import type { Workflow, WorkflowRun, WorkflowRunStatus, WorkflowStepStatus } from "./workflow.entity";
import type { StepView, WorkflowActor, WorkflowRepositories } from "./workflows.service";

/**
 * A run of one node with values put in for the steps before it (docs/WORKFLOWS.md §5.10): a person tries a judge's prompt
 * on a few issues without the steps around it.
 *
 * ⚠ IT IS A RUN LIKE ANY OTHER, WITH `onlyNodeId`. Its owner's authority, its host's slots, its time limit, its cancel, its
 * audit and its page are the engine's own. What it does not do is here and in the engine's guards on that column: no other node
 * starts, no clean-up runs, nobody is told, it takes no place of `concurrency.maxRuns` or of its owner's, and as a dry run it is
 * no try at an issue and in no outcome.
 *
 * ⚠ THE VALUES ARE FINISHED STEPS, NEVER TEXT PUT IN THE PROMPT. A value that holds `{{ … }}` would be filled in a second time.
 */

/** What `POST /workflows/:workflowId/node-runs` is asked. */
export interface NodeRunInput {
  nodeId: string;
  /** A draft, checked as a save checks it; left out, the current version. */
  definition?: Record<string, unknown>;
  /** The run to take the earlier steps' outputs, the inputs, the trigger and the issue from. */
  fromRunId?: string;
  /** Values given by hand, which win over the run's. */
  given?: TraceGiven[];
  inputs?: Record<string, unknown>;
  trigger?: Record<string, unknown>;
  subject?: { key: string; url: string | null };
  /** The host to ask on, for a judge that works on a session's host: no session is held here. */
  hostId?: string;
}

/** The statuses of a run that has not ended, as the index `IDX_workflow_runs_only_node` names them. */
const OPEN: readonly WorkflowRunStatus[] = ["pending", "queued", "running", "paused", "needs-attention"];

export const NODE_RUN_NEEDS_PERSON = "Only a person signed in to the web app may run one node by itself; an API key may not";

/** What a key is told whose past run had a payload: an outsider may have sent it, so it is not put before an AI unseen. */
export const TRIGGER_WITHHELD = "The past run's trigger payload was left out: an API key sends what the prompt needs of it as trigger";

/**
 * ⚠ A PERSON SIGNED IN, NOT A KEY OF ANY TIER. The definition it runs need not be saved, so a key could otherwise run what
 * no person has looked at. A key signed in as its person is told from that person by `viaKey` (`actorOf`), not by any role.
 * Starting such a run is open to a key with `runs:override` too (`WorkflowsService.runNode`); trying its node again, asked here, is not.
 */
export function assertNodeRunPerson(actor: WorkflowActor): void {
  if (actor.person !== true || actor.viaKey) throw new AppException("NODE_RUN_NEEDS_PERSON", NODE_RUN_NEEDS_PERSON, 403);
}

function refused(message: string): AppException {
  return new AppException("VALIDATION_ERROR", message, 400);
}

/**
 * The node to run, and the definition the run keeps: the one given with that node on a host of its own. No session is picked in
 * such a run, so a node that names one asks on the host the person chose instead.
 */
export function onlyNode(definition: WorkflowDefinition, nodeId: string, hostId: string | undefined): { node: WorkflowNode; hostId: string; definition: WorkflowDefinition } {
  const found = definition.nodes.find((node) => node.id === nodeId);
  if (!found) throw new AppException("NODE_NOT_FOUND", `There is no node ${nodeId}`, 404);
  const problem = nodeRunProblem(found);
  if (problem === "type") throw refused(`${nodeId} (${found.type}) cannot be run by itself: only an AI decision (agent.judge) can`);
  if (problem === "command") throw refused(`${nodeId} runs a command of its own, so it cannot be run by itself`);
  const own = typeof found.config.hostId === "string" ? found.config.hostId : undefined;
  if (own !== undefined && hostId !== undefined && hostId !== own) throw refused(`${nodeId} names its own host; leave hostId out`);
  const on = own ?? hostId;
  if (on === undefined) throw refused(`${nodeId} works on the host of a session, and none is picked here: give the hostId to ask on`);
  const { session: _session, ...config } = found.config;
  const node: WorkflowNode = { ...found, config: { ...config, hostId: on } };
  return { node, hostId: on, definition: { ...definition, nodes: definition.nodes.map((other) => (other.id === nodeId ? node : other)) } };
}

/** A step before the node, as the run keeps it. `from`: the run its value came from; null when a person gave it. */
export interface PutIn {
  nodeId: string;
  nodeType: string;
  status: WorkflowStepStatus;
  branch: string | null;
  output: Record<string, unknown>;
  from: string | null;
}

/**
 * An output as a value to read. ⚠ NEVER A HOLD ON A SESSION: the engine gives back the lease a pick's output names when a run
 * ends, and this one is the other run's, which may still be working in that session.
 */
function valueOf(nodeType: string, output: Record<string, unknown> | null | undefined): Record<string, unknown> {
  const { leaseId: _lease, ...rest } = readableOutput(nodeType, output);
  return rest;
}

const READ: readonly string[] = ["succeeded", "failed", "skipped"];

/** The steps to put in: of the past run those the node reads, the latest pass of each; over them, what the person gave. */
export function putIn(definition: WorkflowDefinition, node: WorkflowNode, past: { runId: string; steps: readonly StepView[] } | null, given: readonly TraceGiven[]): PutIn[] {
  const steps = new Map<string, PutIn>();
  const reads = nodeRunSteps(node);
  for (const step of [...(past?.steps ?? [])].sort((a, b) => a.pass - b.pass)) {
    if (!past || step.nodeId === node.id || !reads.includes(step.nodeId) || !READ.includes(step.status)) continue;
    steps.set(step.nodeId, { nodeId: step.nodeId, nodeType: step.nodeType, status: step.status as WorkflowStepStatus, branch: step.branch, output: valueOf(step.nodeType, step.output), from: past.runId });
  }
  for (const item of given) {
    const type = definition.nodes.find((candidate) => candidate.id === item.nodeId)?.type;
    if (type === undefined) throw refused(`outputs: there is no node ${item.nodeId}`);
    if (item.nodeId === node.id) throw refused(`outputs: ${item.nodeId} is the node that runs, so it is not given an output`);
    if (item.output === undefined || item.branch !== undefined || item.pass !== undefined) throw refused("outputs: a value here is { nodeId, output }");
    steps.set(item.nodeId, { nodeId: item.nodeId, nodeType: type, status: "succeeded", branch: null, output: valueOf(type, item.output), from: null });
  }
  return [...steps.values()];
}

export interface NodeRunValues {
  inputs: WorkflowRun["inputs"];
  trigger: Record<string, unknown> | null;
  subject: { key: string; url: string | null } | null;
  steps: PutIn[];
}

/** The paths the node would take from the past run: what it reads of its steps, inputs and issue that the caller did not give. */
export function readsOfPast(node: WorkflowNode, input: Pick<NodeRunInput, "given" | "inputs" | "subject">): string[][] {
  return nodeRunReads(node).filter(([root, name = ""]) => {
    if (root === "nodes") return !input.given?.some((item) => item.nodeId === name);
    if (root === "inputs") return !Object.hasOwn(input.inputs ?? {}, name);
    return root === "subject" && !input.subject;
  });
}

/**
 * Refuses a run whose node would ask with a hole in its text, and names every hole, so nothing is sent and all are filled at once.
 * `withheld`: the past run had a trigger payload, which a key is not given.
 */
export function assertFilled(workflow: Pick<Workflow, "id">, node: WorkflowNode, values: NodeRunValues, withheld = false): void {
  const { problems } = renderNodeFields(node, {
    run: { id: "", workflowId: workflow.id, dryRun: true, continuedFromRunId: null },
    inputs: values.inputs,
    trigger: values.trigger ?? {},
    nodes: Object.fromEntries(values.steps.map((step) => [step.nodeId, { output: step.output }])),
    ...(values.subject ? { subject: values.subject } : {}),
  });
  const look = choosesHost(node.config) ? String(node.config.choicesFrom) : null;
  const noHosts = look !== null && offerOf(values.steps.find((step) => step.nodeId === look)?.output).hosts.length === 0;
  if (problems.length === 0 && !noHosts) return;
  const expressions = [...new Set([...problems.map((problem) => problem.expression), ...(noHosts ? [`nodes.${look}.output.hosts`] : [])])];
  throw new AppException("NODE_RUN_VALUES_MISSING", `Nothing was sent: no value for ${expressions.slice(0, 10).join(", ")}${withheld ? `. ${TRIGGER_WITHHELD}` : ""}`, 400, { expressions: expressions.slice(0, 50) });
}

/** Refuses a host outside the workflow's, by id and by tag. The host is read in the workflow's organization, so another's is not found. */
export async function assertNodeRunHost(
  hosts: { getView(organizationId: string, hostId: string): Promise<{ id: string; tags: string[] }> }, organizationId: string, hostId: string, definition: WorkflowDefinition,
): Promise<void> {
  const host = await hosts.getView(organizationId, hostId);
  if (!hostInWorkflowScope({ id: hostId, tags: host.tags }, definition.hostScope)) throw new AppException("HOST_OUT_OF_SCOPE", "This host is outside the workflow's host scope", 409);
}

/** Why a run of one node cannot open now: the workflow has one open already. Null when it has none. */
async function busy(runs: WorkflowRepositories["runs"], workflowId: string): Promise<AppException | null> {
  const open = await runs.findOne({ where: { workflowId, onlyNodeId: Not(IsNull()), status: In([...OPEN]) }, select: { id: true } });
  return open ? new AppException("NODE_RUN_BUSY", "One node of this workflow is being run by itself already; wait for it, or cancel it", 409, { runId: open.id }) : null;
}

/** What the database's refusal of a second open run says to a person; any other error as it is. */
export async function busyOr(runs: WorkflowRepositories["runs"], run: Pick<WorkflowRun, "workflowId" | "onlyNodeId">, error: unknown): Promise<unknown> {
  return run.onlyNodeId ? ((await busy(runs, run.workflowId)) ?? error) : error;
}

/**
 * Records the run and the steps put in. ⚠ Each step put in is marked as not this run's own (`carriedFromRunId`).
 *
 * All or none on PostgreSQL. On SQLite the two writes are apart: there a run whose steps did not get written starts with its
 * values missing, fails at its one step and sends nothing.
 */
export async function recordNodeRun(repos: WorkflowRepositories, row: Partial<WorkflowRun> & { id: string; organizationId: string; workflowId: string; onlyNodeId: string }, steps: readonly PutIn[], at: Date): Promise<WorkflowRun> {
  const { manager } = repos.runs;
  const write = async (within: EntityManager): Promise<void> => {
    await within.getRepository(repos.runs.target).insert(row as QueryDeepPartialEntity<WorkflowRun>);
    if (steps.length === 0) return;
    await within.getRepository(repos.steps.target).insert(steps.map((step) => ({
      id: randomUUID(), runId: row.id, organizationId: row.organizationId, nodeId: step.nodeId, nodeType: step.nodeType, status: step.status, attempt: 0, wakes: 0,
      branch: step.branch, output: step.output as QueryDeepPartialEntity<Record<string, unknown>>, carriedFromRunId: step.from ?? row.id, pass: 0, startedAt: at, finishedAt: at, createdAt: at, updatedAt: at,
    })));
  };
  try {
    await (manager.connection.options.type === "postgres" ? manager.transaction(write) : write(manager));
  } catch (error: unknown) {
    throw await busyOr(repos.runs, row, error);
  }
  return repos.runs.findOneOrFail({ where: { id: row.id } });
}
