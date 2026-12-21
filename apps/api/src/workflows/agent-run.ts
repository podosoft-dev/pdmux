import { cutText, cutTextEnd, textLength } from "@pdmux/core";
import { EXEC_STDIN_MAX, type AgentJobState } from "@pdmux/protocol";

import { CLI_OUTPUT_FLAGS, JUDGE_DEFAULT_COMMAND, readCliResult } from "./judge";
import { signInOutput } from "./judge-login";
import { readCliStdout } from "./cli-output";
import type { AgentRunNotSent } from "./dry-run";
import { conversationTotal } from "./exec-report";

/**
 * `agent.run`: Claude without a screen, from its prompt to its end. Everything here is pure: the argument list, the limits and
 * the way a job's end is read. What sends, waits and stops is `agent-run-jobs.ts`.
 *
 * ⚠ TWO LIMITS, AND THEY DO NOT RACE. The host's supervisor ends the job at its `timeoutMs`; the server's own deadline comes
 * `AGENT_RUN_GRACE_MS` after that, counted from when the start was first recorded and never moved. A start that is sent again
 * gets only what is left of the time (`jobTimeLeft`), so the host's limit is always the first of the two. The server's is for a
 * host that says nothing.
 */

/** From the job's own limit to the server's: ending its processes takes up to 25 s there (AGENT_GO.md). */
export const AGENT_RUN_GRACE_MS = 60_000;
/** How long a step waits for its job to be gone after a `jobStop`; the agent answers within 25 s. */
export const AGENT_RUN_STOP_WAIT_MS = 45_000;
/** How long after the step's deadline a job is still remembered, to be stopped when its host comes back: as long as an agent keeps one that ended. */
export const AGENT_RUN_REMEMBERED_MS = 24 * 60 * 60_000;
/** Jobs of `agent.run` at once on one host. A place of their own: a job holds it for hours, and a command must not wait for it. */
export const HOST_JOB_CAPACITY = 2;
/** What stands before a host's own words in a failure's sentence: they can name a folder, so who gets no output gets no such sentence. */
export const HOST_SAID = " on the host: ";
/** The most characters of Claude's answer a step keeps. */
export const AGENT_RUN_ANSWER_MAX = 16_384;
const AGENT_RUN_STDERR_MAX = 2_048;
const AGENT_RUN_MESSAGE_MAX = 300;

type Output = Record<string, unknown>;

/** What of a node's settings reaches the host, the prompt left out. */
export interface AgentRunCommand {
  command: string;
  args: string[];
  timeoutMs: number;
}

/** The conversation a step goes on in (`resume`), as its job is told of it: the folder it began in, as that step was given it. */
export interface ResumedConversation {
  conversationId: string;
  cwd: string | null;
}

/**
 * The conversation that `row`, the step named by a `resume`, left on its host; null when it left none, or not on a known host.
 * ⚠ ONLY OF A STEP THAT RAN: one a person put a value in for has no host, and what it says could name anybody's conversation.
 */
export function leftConversation(row: { nodeType: string; hostId: string | null; output: Output | null } | null): (ResumedConversation & { hostId: string }) | null {
  const { conversationId, cwd } = row?.output ?? {};
  // An older server did not write down where the step worked, and without a folder the CLI would go on in the home folder.
  if (!row?.hostId || !hadConversation(row) || cwd === undefined || !isText(conversationId)) return null;
  return { hostId: row.hostId, conversationId, cwd: isText(cwd) ? cwd : null };
}

/** Whether the step had one on a host, also where an older server did not write down the folder: then nobody can go on in it. */
export function hadConversation(row: { nodeType: string; hostId: string | null; output: Output | null }): boolean {
  const id = row.output?.conversationId;
  return row.nodeType === "agent.run" && Boolean(row.hostId) && isText(id) && UUID.test(id);
}

/**
 * The command of a node. ⚠ THE PROMPT IS NOT HERE: it goes on standard input, where `ps` cannot see it.
 * `--permission-prompts none`: what would ask is denied, as nobody is there to answer. The conversation is kept on the host
 * (no `--no-session-persistence`, unlike a judge): a person goes on from it by its id, and so does a later step (`resumed`).
 *
 * ⚠ THE MODE IS THIS STEP'S OWN: the CLI takes the one it is started with, whatever the conversation had before (2.1.353).
 * ⚠ NO `--fork-session`, ALSO WHEN THE STEP IS TRIED AGAIN. The attempt before may have worked for hours, and its turns say what it
 * did in the folder; a fork of the older state would begin that work anew, and count what the conversation had cost once more.
 */
export function agentRunCommand(config: Output, resumed: string | null = null): AgentRunCommand {
  const mode = config.permissionMode;
  const text = (key: string, flag: string): string[] => (typeof config[key] === "string" ? [flag, config[key]] : []);
  const permission = mode === "bypass" ? ["--dangerously-skip-permissions"] : typeof mode === "string" && mode !== "cli" ? ["--permission-mode", mode] : [];
  return {
    command: typeof config.command === "string" ? config.command : JUDGE_DEFAULT_COMMAND,
    args: ["-p", ...(resumed ? ["--resume", resumed] : []), ...CLI_OUTPUT_FLAGS, "--permission-prompts", "none", ...permission, ...text("model", "--model"), ...text("effort", "--effort")],
    timeoutMs: Number(config.timeLimitMinutes) * 60_000,
  };
}

/** What a dry run says it would have started. */
export function agentRunWouldSend(host: string, config: Output, command: AgentRunCommand, cwd: string | undefined, prompt: string): AgentRunNotSent {
  const text = (key: string): string | null => (typeof config[key] === "string" ? config[key] : null);
  return {
    kind: "agent-run", host, command: command.command, cwd: cwd ?? null, model: text("model"), effort: text("effort"), permissionMode: text("permissionMode"),
    timeLimitMinutes: command.timeoutMs / 60_000, promptLength: textLength(prompt), ...(typeof config.resume === "string" ? { resume: config.resume } : {}),
  };
}

/** Whether the filled-in prompt fits into what a job may be given. */
export const promptFits = (prompt: string): boolean => prompt.length <= EXEC_STDIN_MAX;

/** What a start that is sent now may take: never past the host's limit of the first one. Null when no time is left worth starting in. */
export function jobTimeLeft(timeoutMs: number, deadlineAt: number, now: number): number | null {
  const left = Math.min(timeoutMs, deadlineAt - AGENT_RUN_GRACE_MS - now);
  return left >= 1_000 ? Math.floor(left) : null;
}

/**
 * How long a step may still wait for its host, kept on its output. ⚠ THE CLOCK STANDS STILL (`stands`, since `at`) while the step
 * stands in line for a place, and while its run or the organization's automation is paused: none of that is the host's doing.
 * `at` is the last look that found it waiting. A pause is noticed by the next look, so the time since the last one is not counted.
 */
export interface HostWait {
  until: string;
  at: string;
  stands?: true;
}

const hostWaitOf = (output: Output | null | undefined): HostWait | null => {
  const wait = output?.hostWait;
  return typeof wait === "object" && wait !== null && "until" in wait && "at" in wait ? (wait as HostWait) : null;
};

/** The output of a step that waits for its host because of `heldFor`, and until when it may: from its first such look on. */
export function waitsForHost(output: Output | null | undefined, heldFor: string, limitMs: number, now: number): { output: Output; until: Date } {
  const wait = hostWaitOf(output);
  const until = wait ? Date.parse(wait.until) + (wait.stands ? now - Date.parse(wait.at) : 0) : now + limitMs;
  return { until: new Date(until), output: { ...output, heldFor, hostWait: { until: new Date(until).toISOString(), at: new Date(now).toISOString() } } };
}

/** The same output with its clock standing still; null when there is none, or it does already. */
export function waitStands(output: Output | null | undefined): Output | null {
  const wait = hostWaitOf(output);
  return wait && !wait.stands ? { ...output, hostWait: { ...wait, stands: true } } : null;
}

/** The output of a step whose host is there and that stands in line for a place now. Null when it waited for no host before. */
export function standsInLine(output: Output | null | undefined, now: number): Output | null {
  const wait = hostWaitOf(output);
  if (!wait || wait.stands) return null;
  const { heldFor: _, ...rest } = output ?? {};
  return { ...rest, hostWait: { until: wait.until, at: new Date(now).toISOString(), stands: true } };
}

/** What a detached command waits for in line while every place for jobs on its host is taken (`AgentRunJobs.inLine`). */
export const HELD_BY_FULL = "full";

/** What a step waits for that would start beside a Claude of its workflow which is not seen gone (`AgentRunJobs.earlier`). */
export const HELD_BY_EARLIER = "earlier";

/** The output of such a step. ⚠ ITS OWN LIMITS STAND STILL: the wait is not its doing, nor its host's. */
export const waitsForEarlier = (output: Output | null | undefined, now: number): Output => ({ ...(standsInLine(output, now) ?? output), heldFor: HELD_BY_EARLIER });

/**
 * What a job's end says, its cost as the total of its conversation, which is what the CLI's number is (Claude Code 2.1.277 and later).
 * Without a conversation it is this job's own.
 */
export function totalOfJob(said: Output): Output {
  const { costUsd, ...rest } = said;
  return conversationTotal({ conversationId: said.conversationId, totalCostUsd: costUsd }) ? { ...rest, totalCostUsd: costUsd } : said;
}

/** How a job's end reads: kept on the step, and the step is settled by it. */
export interface AgentRunEnd {
  state: Exclude<AgentJobState["state"], "running">;
  exitCode: number | null;
  timedOut: boolean;
  code: string | null;
  message: string;
  /** What the step's output gets: the answer, the conversation, what it cost. */
  said: Output;
  /** Why it is a failure, when Claude ended by itself and did not end well. */
  problem: { code: string; message: string } | null;
}

const isText = (value: unknown): value is string => typeof value === "string" && value !== "";

/** The conversation's id: of the result, else of the first event, which is there also when the run was cut short. */
function conversationOf(stdout: string, body: Output | null): string | null {
  const id = body?.session_id ?? /^\{[^\n]*"session_id":"([0-9a-fA-F-]{36})"/m.exec(stdout)?.[1];
  return isText(id) && /^[0-9a-fA-F-]{36}$/.test(id) ? id : null;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** The longest folder name the CLI uses as it is: of a longer one it keeps the start and adds something of its own. */
const PROJECT_FOLDER_MAX = 200;

/**
 * Where the CLI keeps the conversation, from the first event of its stream, which names the folder it works in. ⚠ A RULE, NOT
 * SOMETHING THE CLI SAID: it keeps `<home>/.claude/projects/<folder>/<conversation>.jsonl`, the folder's name being the working
 * folder with everything but letters and digits replaced (2.1.352). Null where the rule is not known to hold. The server does not
 * know the home, so the place begins with `~`; who reads it (`step-conversation.ts`) holds it to what such a file is.
 */
export function transcriptPlace(stdout: string, conversationId: string | null): string | null {
  if (!conversationId || !UUID.test(conversationId)) return null;
  for (const line of stdout.split("\n")) {
    if (!line.includes('"init"')) continue;
    const event = parsedEvent(line);
    if (event?.type !== "system" || event.subtype !== "init") continue;
    if (event.session_id !== conversationId || !isText(event.cwd) || !event.cwd.startsWith("/")) return null;
    const folder = event.cwd.replace(/[^A-Za-z0-9]/g, "-");
    return folder.length > PROJECT_FOLDER_MAX ? null : `~/.claude/projects/${folder}/${conversationId}.jsonl`;
  }
  return null;
}

function parsedEvent(line: string): Output | null {
  try {
    const event: unknown = JSON.parse(line);
    return typeof event === "object" && event !== null && !Array.isArray(event) ? (event as Output) : null;
  } catch {
    return null;
  }
}

/**
 * Reads the end of a job. Its streams are the start and the end of a long output: how Claude was signed in is on its first
 * line and everything else on its last. ⚠ A RESULT LINE THAT WAS CUT IS NOT READ, and said to be that: what is left of it
 * could be anything, and a result printed before the cut is not the end.
 */
export function readAgentRunEnd(job: Pick<AgentJobState, "state" | "exitCode" | "timedOut" | "stdout" | "stderr" | "truncated" | "code" | "message">): AgentRunEnd | null {
  if (job.state === "running") return null;
  const exitCode = job.exitCode ?? null;
  const ended = { state: job.state, exitCode, timedOut: job.timedOut, code: job.code ?? null, message: cutText(job.message, 512) };
  if (job.state === "unknown") return { ...ended, said: {}, problem: null };
  const read = readCliResult({ exitCode: exitCode ?? -1, stdout: job.stdout, stderr: job.stderr, truncated: job.truncated });
  const body = readCliStdout(job.stdout).body;
  const result = body?.type === "result" ? body : null;
  const conversationId = conversationOf(job.stdout, result);
  const transcriptPath = transcriptPlace(job.stdout, conversationId);
  const turns = result?.num_turns;
  const failed = read.failed || !result;
  const stderr = cutTextEnd(job.stderr.trim(), AGENT_RUN_STDERR_MAX);
  // ⚠ OF A LOST JOB TOO: nobody knows how it ended, and what it had printed still says which conversation it was and what it cost.
  const lost = job.state === "lost";
  const said: Output = {
    ...(lost ? {} : { exitCode }),
    ...(result ? { answer: cutText(read.text, AGENT_RUN_ANSWER_MAX), answerCut: cutText(read.text, AGENT_RUN_ANSWER_MAX) !== read.text } : {}),
    ...(conversationId ? { conversationId } : {}),
    ...(transcriptPath ? { transcriptPath } : {}),
    ...(Number.isSafeInteger(turns) ? { turns } : {}),
    ...(result && read.costUsd !== null ? { costUsd: read.costUsd } : {}),
    ...(result && read.durationMs !== null ? { durationMs: read.durationMs } : {}),
    ...signInOutput(read),
    ...(failed && stderr ? { stderr } : {}),
  };
  return { ...ended, said, problem: failed && !lost ? problemOf(job, result, read.text, stderr) : null };
}

function problemOf(job: Pick<AgentJobState, "exitCode" | "truncated">, result: Output | null, text: string, stderr: string): { code: string; message: string } {
  const exited = job.exitCode === 0 || job.exitCode === null ? "" : `The command exited with ${job.exitCode}`;
  if (!result) {
    if (job.truncated) return { code: "AGENT_RUN_NO_RESULT", message: "Claude ended, but its last line, the result, was too long for the host to keep whole, so its answer could not be read" };
    return { code: "AGENT_RUN_NO_RESULT", message: `${exited || "The command ended"} and printed no result of Claude${stderr ? `: ${cutText(stderr, AGENT_RUN_MESSAGE_MAX)}` : ""}` };
  }
  const errors = Array.isArray(result.errors) ? result.errors.filter(isText).join("; ") : "";
  const why = [text.trim(), errors, stderr].find((part) => part !== "");
  return { code: "AGENT_RUN_FAILED", message: why ? cutText(why, AGENT_RUN_MESSAGE_MAX) : exited || "Claude reported an error and did not say which" };
}
