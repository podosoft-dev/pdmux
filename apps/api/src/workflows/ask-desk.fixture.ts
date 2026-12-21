import { viewClock } from "../hosts/host-clock";
import type { WorkflowDefinition, WorkflowNode } from "@pdmux/core";
import type { MuxActivity, MuxAsk } from "@pdmux/protocol";
import type { AskDecision } from "./ask-decide";
import { withQuestions, type DeskPort, type DeskResult, type DeskStep } from "./ask-desk";

type Run = { id: string; dryRun: boolean };
type Session = { hostId: string };
type Request = Parameters<DeskPort<Run, DeskStep, Session>["send"]>[4];
type Desk = { decisions: AskDecision[]; held: { id: string; why: string; since?: number } | null; outside?: number; costUsd: number };

/**
 * A task step whose CLI ran two commands of one message while one of them asked (measured with Claude
 * Code 2.1.347, 2026-12-15: the dialog stays open while the other command starts and ends). The judge
 * answers when told (`verdict`), the turns come from `queue`, the agent's answers from `delivered`,
 * and the clock moves when told (`later`). `sent` is every answer with the desk as it was saved when it
 * left, `stdins` what each judge read; `restart` reads the step back from its JSON, as a new server does.
 */
export function harness(options: { personMinutes?: number; resultFile?: string; clockBehindMs?: number } = {}) {
  const calls: string[] = [];
  const sent: Array<{ request: Request; desk: Desk }> = [];
  const stdins: string[] = [];
  const audited: Array<Record<string, unknown>> = [];
  const held: string[] = [];
  let now = 1_000_000;
  const step: DeskStep = { id: "s1", dispatchId: null, output: {} };
  let turns: DeskResult[] = [];
  let delivered: DeskResult[] = [];
  let looks: MuxActivity[] = [];
  const port: DeskPort<Run, DeskStep, Session> = {
    now: () => now,
    holds: async () => false,
    agentCanMatch: async () => true,
    save: async (_s, output) => { step.output = output; step.dispatchId = null; return true; },
    purpose: async () => "Add a multiply function",
    rules: async (_r, text) => ({ ok: true, text }),
    letJudgeGo: async () => { step.dispatchId = null; return step; },
    launchJudge: async (_r, _s, _h, _command, _args, stdin) => { calls.push("judge"); stdins.push(stdin); step.dispatchId = "exec-1"; return { kind: "wait", wakeKind: "exec", wakeKey: "exec-1" }; },
    send: async (_r, _s, _session, _action, request) => { calls.push("send"); sent.push({ request, desk: structuredClone(step.output?.desk) as Desk }); step.dispatchId = "d-1"; return { kind: "wait", wakeKind: "dispatch", wakeKey: "d-1" }; },
    awaitDispatch: async () => delivered.shift() ?? { kind: "done", status: "succeeded", output: { sentAt: new Date(now).toISOString() } },
    allowed: (_r, _s, _h, entry) => { calls.push("audit"); audited.push(entry); },
    hasBranch: (_d, _n, branch) => branch === "waiting",
    heldForPerson: (_r, _s, h) => held.push(h.id),
    resultFile: () => options.resultFile ?? null,
  };
  const node = { id: "task", type: "agent.task", config: { session: "pick", text: "x", questions: { by: "ai", ...(options.personMinutes !== undefined ? { personMinutes: options.personMinutes } : {}) } }, position: { x: 0, y: 0 } } as unknown as WorkflowNode;
  const definition = { nodes: [node], edges: [] } as unknown as WorkflowDefinition;
  const go = () => withQuestions(port, { run: { id: "r", dryRun: false }, definition, node, step, session: { hostId: "h" }, deadline: new Date(now + 3_600_000) }, async (gate) => {
    const look = looks.shift();
    if (look) gate?.seen?.(look, viewClock(options));
    return turns.shift() ?? { kind: "wait", wakeKind: "session" };
  });
  const verdict = (act: Record<string, unknown> = { kind: "allow" }) => {
    step.output = { ...step.output, deskResult: { commandId: step.dispatchId, verdict: { ok: true, act, reason: "reads the issue", costUsd: 0.01, durationMs: 1 } } };
  };
  const desk = () => step.output?.desk as Desk;
  const restart = () => { step.output = JSON.parse(JSON.stringify(step.output)) as Record<string, unknown>; };
  const decisions = () => desk().decisions;
  return { calls, sent, stdins, audited, held, restart, go, verdict, decisions, desk, now: () => now, later: (ms: number) => (now += ms), queue: (...r: DeskResult[]) => (turns = r), deliver: (...r: DeskResult[]) => (delivered = r), look: (...a: MuxActivity[]) => (looks = a) };
}

export const ask: MuxAsk = { kind: "permission", tool: "Bash", text: "cd ~/issues/7\nls -la\ncat issue.md", questions: [], id: "occ-1" };
export const asked: DeskResult = { kind: "done", status: "succeeded", branch: "waiting", output: { ask } };
export const idle: DeskResult = { kind: "done", status: "succeeded", branch: "idle", output: {} };
export const refused: DeskResult = { kind: "done", status: "failed", code: "NOT_WAITING", message: "The session is busy; an answer goes only to an AI CLI that is asking something" };
