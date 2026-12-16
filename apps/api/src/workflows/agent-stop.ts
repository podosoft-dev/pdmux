import type { WorkflowNode } from "@pdmux/core";
import type { MuxActivity } from "@pdmux/protocol";
import { agentAtLeast, AGENT_TOO_OLD, agentTooOldMessage } from "./agent-floor";

/**
 * `agent.stop`: ends the AI CLI in a session with its own exit command and succeeds once the host
 * reports the session back at its shell. A prompt with `/exit` in it says only that the text went
 * in; the CLI may ask something first, or not end at all.
 *
 * ⚠ ONE ROW, ITS OWN SMALL STATE (`phase` on the step's output), WRITTEN BEFORE EACH REQUEST
 * LEAVES. A server that restarts finds the request's id on the step and reads what became of it:
 * the exit command is never typed twice. A phase saved with no request id sent nothing.
 *
 * ⚠ IT TYPES ONLY INTO AN IDLE CLI. Never into a question, before its exit command or after it: an
 * answer could throw away a work folder or stop a job nobody meant to stop, so it is a person's
 * (`STOP_ASKING`, `STOP_ASKED`). The stop key (`interrupt`) is pressed once, on a turn under way:
 * `busyOnly` has the agent refuse it on a question that opened since the last report.
 *
 * ⚠ ONLY A REPORT RECEIVED AFTER THE LAST REQUEST COUNTS. The last one before it may still say
 * `shell`, from before the CLI started.
 */

/** A node's own `timeoutMs` goes first. */
export const STOP_TIMEOUT_MS = 60_000;
/** What the agent is given to see the CLI's turn stop after the key; a CLI takes about a second. */
const STOP_INTERRUPT_MS = 15_000;

type StopPhase = "look" | "interrupting" | "sending" | "leaving";

interface StopState {
  phase: StopPhase;
  /** The CLI's program id, once a report named it. */
  program: string | null;
  /** The stop key was pressed. */
  interrupted: boolean;
  /** When the exit command was sent. */
  sentAt: string | null;
  /** Only a report received at or after this counts (ms, the server's clock). */
  after: number | null;
}

/** Structural copies of the engine's own types, so this file does not import the engine (as `ask-desk.ts`). */
type Retry = "auto" | "policy" | "never";
export type StopResult =
  | { kind: "done"; status: "succeeded" | "failed" | "skipped"; branch?: string; output?: Record<string, unknown>; code?: string; message?: string; retry?: Retry }
  | { kind: "wait"; wakeKind: string; wakeKey?: string | null; hostId?: string | null; deadlineAt?: Date | null; output?: Record<string, unknown> }
  | { kind: "blocked"; wakeKey: string; hostId: string }
  | { kind: "attention"; code: string; message: string; output?: Record<string, unknown> };

export interface StopStep {
  dispatchId: string | null;
  output: Record<string, unknown> | null;
  startedAt: Date | null;
}

/** The session as the host last reported it. */
export interface StopReading {
  online: boolean;
  agentVersion: string | null | undefined;
  /** When the server received the report, or null when it has none of its own (ms). */
  receivedAt: number | null;
  /** Whether the host still lists the session. */
  listed: boolean;
  activity: MuxActivity | undefined;
}

/** What it asks the agent for. */
interface StopRequest {
  text?: string;
  submit: boolean;
  timeoutMs?: number;
  busyOnly?: boolean;
}

/** What it needs of the engine. */
export interface StopPort<Step extends StopStep> {
  now(): number;
  read(): Promise<StopReading>;
  /** When the run's latest request to this session ended (ms), or null when it sent none. */
  lastSendDoneAt(): Promise<number | null>;
  /** The command that ends a program, or null when nobody wrote one. */
  exitText(program: string): Promise<string | null>;
  /** Writes the step's output and lets go of its request id; false when another loop changed the step. */
  save(step: Step, output: Record<string, unknown>): Promise<boolean>;
  send(step: Step, action: "send" | "interrupt", request: StopRequest): Promise<StopResult>;
  /** The step's request: a wait while it is under way, else how it ended. */
  awaitRequest(step: Step, action: "send" | "interrupt"): Promise<StopResult>;
  /** The session as the agent saw it when the step's request ended. */
  seenAtEnd(step: Step): Promise<MuxActivity | null>;
  /** Takes the step's request back if it still waits in the queue, so nothing is typed later. */
  takeBack(step: Step): Promise<void>;
}

export interface StopContext<Step extends StopStep> {
  node: WorkflowNode;
  step: Step;
  session: { hostId: string; sessionKey: string };
  deadline: Date;
}

function stopState(output: Record<string, unknown> | null): StopState {
  const phase = output?.phase;
  return {
    phase: phase === "interrupting" || phase === "sending" || phase === "leaving" ? phase : "look",
    program: typeof output?.program === "string" ? output.program : null,
    interrupted: output?.interrupted === true,
    sentAt: typeof output?.sentAt === "string" ? output.sentAt : null,
    after: typeof output?.after === "number" ? output.after : null,
  };
}

/** What the step came to. `sentAt` and `sessionKey` are what a later `agent.wait` counts its last send by (`lastSend`). */
function stopOutput(state: StopState, sessionKey: string): Record<string, unknown> {
  return { program: state.program, interrupted: state.interrupted, sessionKey, sentAt: state.sentAt };
}

/** The same while it runs, with what its next look reads back. */
function stopStateOutput(state: StopState, sessionKey: string): Record<string, unknown> {
  return { ...stopOutput(state, sessionKey), phase: state.phase, after: state.after };
}

/** One look at an `agent.stop`: what it came to, or what it waits for. */
export async function stopAgent<Step extends StopStep>(port: StopPort<Step>, context: StopContext<Step>): Promise<StopResult> {
  const { node, step, session, deadline } = context;
  let state = stopState(step.output);
  const shown = (): Record<string, unknown> => stopOutput(state, session.sessionKey);
  const kept = (): Record<string, unknown> => stopStateOutput(state, session.sessionKey);
  const expired = (): boolean => deadline.getTime() <= port.now();
  const fail = (code: string, message: string, retry: Retry = "never"): StopResult => ({ kind: "done", status: "failed", code, message, retry, output: shown() });
  const succeed = (alreadyStopped: boolean): StopResult => ({
    kind: "done",
    status: "succeeded",
    output: { ...shown(), alreadyStopped, waitedMs: Math.max(0, port.now() - (step.startedAt?.getTime() ?? port.now())) },
  });
  const unconfirmed = (): StopResult => fail("STOP_UNCONFIRMED", state.sentAt === null ? "The session could not be ended within the time limit; the exit command was not sent" : "The exit command was sent, and the session was not back at its shell within the time limit");
  const asked = (): StopResult => fail("STOP_ASKED", "The program asks something after its exit command; nothing was answered");
  /** A request this step sent and did not see through: the step's one time limit and its state go with the wait. */
  const waiting = (result: StopResult): StopResult => {
    if (result.kind === "wait") return { ...result, deadlineAt: deadline, output: kept() };
    if (result.kind === "done") {
      // ⚠ ONCE THE KEY WAS PRESSED, NOTHING STARTS THIS STEP OVER BY ITSELF: a retry forgets the press and would press again.
      return { ...result, output: shown(), ...(state.interrupted ? { retry: "never" as const } : {}) };
    }
    return result.kind === "attention" ? { ...result, output: shown() } : result;
  };
  const request = async (phase: "interrupting" | "sending", body: StopRequest): Promise<StopResult> => {
    state = { ...state, phase };
    if (!(await port.save(step, kept()))) return fail("STEP_CONFLICT", "Another loop changed this step");
    return waiting(await port.send({ ...step, dispatchId: null }, phase === "sending" ? "send" : "interrupt", body));
  };

  if (state.phase === "interrupting" || state.phase === "sending") {
    const action = state.phase === "sending" ? "send" : "interrupt";
    if (!step.dispatchId) {
      state = { ...state, phase: "look" };
    } else {
      let ended = await port.awaitRequest(step, action);
      if (ended.kind === "wait" && expired()) {
        await port.takeBack(step);
        ended = await port.awaitRequest(step, action);
        if (ended.kind !== "done" || ended.status !== "succeeded") {
          // Handed to the agent and not answered yet: it may still be typed or pressed, and the record says so.
          if (ended.kind === "wait") state = action === "send" ? { ...state, sentAt: new Date(port.now()).toISOString() } : { ...state, interrupted: true };
          return ended.kind === "attention" ? waiting(ended) : unconfirmed();
        }
      }
      if (ended.kind === "done" && ended.status === "failed" && (ended.code === "NOT_READY" || ended.code === "NOT_AI_CLI")) {
        // The agent looked again before it wrote and the session had changed: nothing was typed or pressed.
        state = { ...state, phase: "look", after: port.now() };
      } else if (ended.kind !== "done" || ended.status !== "succeeded") {
        if (action === "interrupt" && (ended.kind === "attention" || (ended.kind === "done" && ended.code === "INTERRUPT_NO_EFFECT"))) state = { ...state, interrupted: true };
        return waiting(ended);
      } else if (action === "interrupt") {
        state = { ...state, phase: "look", interrupted: true, after: port.now() };
      } else {
        state = { ...state, phase: "leaving", sentAt: typeof ended.output?.sentAt === "string" ? ended.output.sentAt : new Date(port.now()).toISOString(), after: port.now() };
        // The agent looked once more after its Enter: a CLI that had ended by then needs no other report.
        const seen = (await port.seenAtEnd(step))?.state;
        if (seen === "shell") return succeed(false);
        if (seen === "waiting") return asked();
      }
    }
  }

  const reading = await port.read();
  if (!reading.listed && reading.online) return fail("SESSION_GONE", "The session is no longer on the host");
  const since = Math.max(state.after ?? 0, (await port.lastSendDoneAt()) ?? 0);
  const fresh = reading.online && reading.receivedAt !== null && reading.receivedAt >= since;
  const activity = fresh ? reading.activity : undefined;
  const wait = (): StopResult => waiting({ kind: "wait", wakeKind: "session", wakeKey: session.hostId, hostId: session.hostId });

  if (state.phase === "leaving") {
    if (activity?.state === "shell") return succeed(false);
    if (activity?.state === "waiting") return asked();
    return expired() ? unconfirmed() : wait();
  }

  if (!reading.online && !state.interrupted) return fail("HOST_OFFLINE", "The host's agent is not connected", "auto");
  if (!activity) return expired() ? unconfirmed() : wait();
  if (activity.state === "shell") return succeed(!state.interrupted);
  if (activity.state === "program") return fail("STOP_NOT_AI", `${activity.program ?? "Another program"} is in front, not an AI CLI`);
  const program = activity.profile ?? activity.program ?? null;
  state = { ...state, program };
  const text = program === null ? null : await port.exitText(program);
  if (text === null) return fail("STOP_NO_COMMAND", `Nobody wrote how to end ${program ?? "this program"}; add its exit command to the program's definition`);
  if (activity.state === "draft") return fail("STOP_DRAFT", "Somebody's text is in the input box; it was left as it is");
  if (activity.state === "waiting") return fail("STOP_ASKING", "The program is asking something; nothing was typed");
  if (expired()) return activity.state === "busy" ? fail("STOP_BUSY", "The program was still working at the time limit; the exit command was not sent") : unconfirmed();
  if (activity.state === "busy" && node.config.interrupt === true && !state.interrupted) {
    if (!agentAtLeast(reading.agentVersion, "dispatchKeys")) return fail(AGENT_TOO_OLD, agentTooOldMessage("dispatchKeys"));
    return request("interrupting", { submit: false, busyOnly: true, timeoutMs: STOP_INTERRUPT_MS });
  }
  return activity.state === "idle" ? request("sending", { text, submit: true }) : wait();
}
