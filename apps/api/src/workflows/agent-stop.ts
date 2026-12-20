import { TASK_TYPE, type WorkflowNode } from "@pdmux/core";
import type { MuxActivity } from "@pdmux/protocol";
import type { HostClock } from "../hosts/host-clock";
import { agentAtLeast, AGENT_TOO_OLD, agentTooOldMessage } from "./agent-floor";
import { stands } from "./pause-stand";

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
 *
 * ⚠ IT SAYS WHAT ITS OWN KEY CAUSED. Measured 2026-12-17 with Claude Code 2.1.351, 91 tries of the
 * key as a permission question opened: 4 times the key refused a question drawn a tenth of a second
 * before it, and the step went on to the exit command as if nothing had been asked; 52 times the CLI
 * put the run's prompt back in its input box, and the step called it a person's text. An agent that
 * saw its CLI's hook report the question answers `QUESTION_REFUSED`, and the step stops there
 * (`STOP_QUESTION_REFUSED`). Text in the input box after the key is the run's last prompt to the
 * session (`STOP_PROMPT_RETURNED`) when the agent said the box holds exactly the last text it typed
 * there (`draftIsLastSent`, an agent from `draftIsLastSent` on) and nobody typed through a viewer
 * since the key; with an older agent, when no person's input came since that prompt (`typedSince`).
 * A run that only started the CLI or answered its question sent no prompt to put back. Either way
 * nothing is typed and nothing is cleared: what is next is a person's.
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
  /**
   * What the agent said of the input box after the key (`draftIsLastSent`): it holds exactly the last
   * text the agent typed there, or not; null when it said nothing.
   */
  boxSent: boolean | null;
  /**
   * The draft the agent compared, as its answer's look saw it: when the session entered `draft` (`since`, seconds)
   * and when the screen last wrote (`lastOutputAt`, seconds, where the session engine reports it). A later report
   * that shows another of either is another box (`sameBox`); null when the answer said nothing of them.
   */
  boxSince: number | null;
  boxOutputAt: number | null;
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
  /** The host's clock, which the times in `activity` are by; every other time here is the server's. */
  clock: HostClock;
}

/**
 * The steps whose text a CLI stopped before it answered can put back in its input box: the run's
 * prompts. A start, an answer's keys and an exit command leave nothing the CLI would put back.
 */
export const PROMPT_SENDS: readonly string[] = ["agent.prompt", TASK_TYPE];

/** The tool a refused question was about, as the agent ends its `QUESTION_REFUSED` message (`dispatch.go` refusedAsk). */
const REFUSED_TOOL = /\(([A-Za-z0-9_.:-]{1,64})\)$/;

/**
 * Whether a person may have typed in the session since the run's request that ended at `sentDoneAt`: seconds against
 * milliseconds, so a person's input in that second counts. ⚠ NO `humanInputAt` IS NOT "NOBODY TYPED": the agent sees a
 * tmux session's typing only through a pdmux viewer and only since it started (`TmuxTypedAt`), and an older agent sends
 * none. Calling such text the run's own prompt could have a person clear their own words, so it stays somebody's.
 */
function typedSince(activity: MuxActivity, sentDoneAt: number, clock: HostClock): boolean {
  return activity.humanInputAt === undefined || (activity.humanInputAt + 1) * 1000 > clock.toHost(sentDoneAt);
}

/**
 * Whether the draft after the step's own key is the run's last prompt, put back by the CLI. An agent
 * from `draftIsLastSent` on compared the box with the last text it typed there, character by character:
 * that decides, unless a person typed through a viewer since the key (`after`, seconds against
 * milliseconds as in `typedSince`). With an older agent, none said, or a report that shows another
 * box than the one compared (`sameBox`), the time rule alone.
 */
function promptReturned(state: StopState, activity: MuxActivity, lastPromptDoneAt: number, { agentVersion, clock }: Pick<StopReading, "agentVersion" | "clock">): boolean {
  if (state.boxSent !== null && agentAtLeast(agentVersion, "draftIsLastSent") && sameBox(state, activity)) {
    const typedAfterKey = activity.humanInputAt !== undefined && (activity.humanInputAt + 1) * 1000 > clock.toHost(state.after ?? 0);
    return state.boxSent && !typedAfterKey;
  }
  return !typedSince(activity, lastPromptDoneAt, clock);
}

/**
 * Whether a later report still shows the draft the agent compared at its answer: the session has not
 * left `draft` since (the same `since`) and the screen has written nothing since that look (the same
 * `lastOutputAt`). The comparison was of that look, and the decision is made on a later report.
 * ⚠ A LOCAL tmux CLIENT'S TYPING IS NOT A VIEWER'S: it moves no `humanInputAt`, so only a change of
 * either value can say the box is not the one compared, and a report that cannot say falls to the
 * time rule. Where the session engine reports no output time (tmux), only `since` tells.
 */
function sameBox(state: StopState, activity: MuxActivity): boolean {
  return state.boxSince !== null && activity.since === state.boxSince && (activity.lastOutputAt ?? null) === state.boxOutputAt;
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
  /**
   * When the run's latest prompt to this session ended (ms): a step of `PROMPT_SENDS`, never a
   * start, an answer's keys or an exit command. Null when it sent none.
   */
  lastPromptDoneAt(): Promise<number | null>;
  /** The command that ends a program, or null when nobody wrote one. */
  exitText(program: string): Promise<string | null>;
  /** Whether nothing may be sent for the run now: it, or the organization's automation, is paused. */
  holds(): Promise<boolean>;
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
    boxSent: typeof output?.boxSent === "boolean" ? output.boxSent : null,
    boxSince: typeof output?.boxSince === "number" ? output.boxSince : null,
    boxOutputAt: typeof output?.boxOutputAt === "number" ? output.boxOutputAt : null,
  };
}

/** Whether a stop's next look may press or type: it waits for a report of the session (`look`), or its request never left. */
export function stopSendsNext({ output, dispatchId }: Pick<StopStep, "output" | "dispatchId">): boolean {
  const { phase } = stopState(output);
  return phase === "look" || (phase !== "leaving" && dispatchId === null);
}

/** What the step came to. `sentAt` and `sessionKey` are what a later `agent.wait` counts its last send by (`lastSend`). */
function stopOutput(state: StopState, sessionKey: string): Record<string, unknown> {
  return { program: state.program, interrupted: state.interrupted, sessionKey, sentAt: state.sentAt };
}

/** The same while it runs, with what its next look reads back. */
function stopStateOutput(state: StopState, sessionKey: string): Record<string, unknown> {
  return { ...stopOutput(state, sessionKey), phase: state.phase, after: state.after, boxSent: state.boxSent, boxSince: state.boxSince, boxOutputAt: state.boxOutputAt };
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
  /** It waits for the session's next report, and has not typed its exit command: in a pause it stands (`pause-stand.ts`). */
  const look = async (): Promise<StopResult> => {
    state = { ...state, phase: "look" };
    const output = kept();
    return { kind: "wait", wakeKind: "session", wakeKey: session.hostId, hostId: session.hostId, deadlineAt: deadline, output: (await port.holds()) ? { ...output, ...stands(output, port.now()) } : output };
  };
  const request = async (phase: "interrupting" | "sending", body: StopRequest): Promise<StopResult> => {
    // ⚠ WHAT COMES AFTER THE STOP KEY IS HELD AS WELL: its answer was heard in the pause. The step looks anew after it.
    if (await port.holds()) return look();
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
        // ⚠ AN ANSWER THAT CAME AFTER THE TIME LIMIT STILL SAYS WHAT THE KEY DID: a refused question is that, not an unknown end.
        const refused = action === "interrupt" && ended.kind === "done" && ended.code === "QUESTION_REFUSED";
        if (!refused && (ended.kind !== "done" || ended.status !== "succeeded")) {
          // Handed to the agent and not answered yet: it may still be typed or pressed, and the record says so.
          if (ended.kind === "wait") state = action === "send" ? { ...state, sentAt: new Date(port.now()).toISOString() } : { ...state, interrupted: true };
          return ended.kind === "attention" ? waiting(ended) : unconfirmed();
        }
      }
      if (action === "interrupt" && ended.kind === "done" && ended.code === "QUESTION_REFUSED") {
        // The key went in and took the question with it; the turn is over, so the exit command would go in now. A person decides.
        state = { ...state, interrupted: true };
        const tool = REFUSED_TOOL.exec(ended.message ?? "")?.[1];
        return {
          kind: "done",
          status: "failed",
          code: "STOP_QUESTION_REFUSED",
          message: `The stop key refused a question the program opened${tool ? ` about ${tool}` : ""} as it was pressed; the exit command was not sent`,
          retry: "never",
          output: { ...shown(), ...(tool ? { refusedTool: tool } : {}) },
        };
      }
      if (ended.kind === "done" && ended.status === "failed" && (ended.code === "NOT_READY" || ended.code === "NOT_AI_CLI")) {
        // The agent looked again before it wrote and the session had changed: nothing was typed or pressed.
        state = { ...state, phase: "look", after: port.now() };
      } else if (ended.kind !== "done" || ended.status !== "succeeded") {
        if (action === "interrupt" && (ended.kind === "attention" || (ended.kind === "done" && ended.code === "INTERRUPT_NO_EFFECT"))) state = { ...state, interrupted: true };
        return waiting(ended);
      } else if (action === "interrupt") {
        // What the agent saw at its end: a draft it can say is exactly the text it last typed there, or not.
        const seen = await port.seenAtEnd(step);
        const box = seen?.state === "draft" && typeof seen.draftIsLastSent === "boolean" ? seen : null;
        state = {
          ...state,
          phase: "look",
          interrupted: true,
          after: port.now(),
          boxSent: box?.draftIsLastSent ?? null,
          boxSince: box?.since ?? null,
          boxOutputAt: box?.lastOutputAt ?? null,
        };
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
  const lastSent = await port.lastSendDoneAt();
  const since = Math.max(state.after ?? 0, lastSent ?? 0);
  const fresh = reading.online && reading.receivedAt !== null && reading.receivedAt >= since;
  const activity = fresh ? reading.activity : undefined;

  if (state.phase === "leaving") {
    if (activity?.state === "shell") return succeed(false);
    if (activity?.state === "waiting") return asked();
    return expired() ? unconfirmed() : waiting({ kind: "wait", wakeKind: "session", wakeKey: session.hostId, hostId: session.hostId });
  }

  if (!reading.online && !state.interrupted) return fail("HOST_OFFLINE", "The host's agent is not connected", "auto");
  if (!activity) return expired() ? unconfirmed() : look();
  if (activity.state === "shell") return succeed(!state.interrupted);
  if (activity.state === "program") return fail("STOP_NOT_AI", `${activity.program ?? "Another program"} is in front, not an AI CLI`);
  const program = activity.profile ?? activity.program ?? null;
  state = { ...state, program };
  const text = program === null ? null : await port.exitText(program);
  if (text === null) return fail("STOP_NO_COMMAND", `Nobody wrote how to end ${program ?? "this program"}; add its exit command to the program's definition`);
  if (activity.state === "draft") {
    const lastPrompt = state.interrupted ? await port.lastPromptDoneAt() : null;
    if (lastPrompt !== null && promptReturned(state, activity, lastPrompt, reading)) {
      return fail("STOP_PROMPT_RETURNED", "The stop key reached the program before it answered, and it put this run's prompt back in the input box; nothing was typed");
    }
    return fail("STOP_DRAFT", "Somebody's text is in the input box; it was left as it is");
  }
  if (activity.state === "waiting") return fail("STOP_ASKING", "The program is asking something; nothing was typed");
  if (expired()) return activity.state === "busy" ? fail("STOP_BUSY", "The program was still working at the time limit; the exit command was not sent") : unconfirmed();
  if (activity.state === "busy" && node.config.interrupt === true && !state.interrupted) {
    if (!agentAtLeast(reading.agentVersion, "dispatchKeys")) return fail(AGENT_TOO_OLD, agentTooOldMessage("dispatchKeys"));
    return request("interrupting", { submit: false, busyOnly: true, timeoutMs: STOP_INTERRUPT_MS });
  }
  return activity.state === "idle" ? request("sending", { text, submit: true }) : look();
}
