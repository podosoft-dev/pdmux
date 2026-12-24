import { cutText } from "@pdmux/core";
import { EXEC_STDIN_MAX, type ExecResult } from "@pdmux/protocol";
import { parseJson, readCliStdout } from "./cli-output";
import { signInOutput, type ApiKeySource } from "./judge-login";

/**
 * `agent.judge`: one headless run of the Claude Code CLI whose structured answer picks the
 * branch. Everything here is pure, so the argument list, the standard input and the way an
 * answer is read can be tested without a host.
 */

export const JUDGE_DEFAULT_COMMAND = "claude";
export const JUDGE_DEFAULT_TIMEOUT_SEC = 120;
export const JUDGE_FAILED_MESSAGE_MAX = 300;
/** A reason's most characters: what the schema asks the model for, and what is kept of it whatever it wrote. */
export const JUDGE_REASON_MAX = 600;

export interface JudgeChoice {
  id: string;
  description: string;
}

/** The JSON Schema the CLI is asked to answer in: one of the node's ids and a short reason. */
export function judgeSchema(ids: readonly string[]): string {
  return JSON.stringify({
    type: "object",
    properties: { choice: { enum: [...ids] }, reason: { type: "string", maxLength: JUDGE_REASON_MAX } },
    required: ["choice", "reason"],
    additionalProperties: false,
  });
}

/**
 * A judge's question is asked once and never resumed. Without this flag the CLI keeps a transcript of
 * it, one folder a question, under the account's `~/.claude/projects`. Claude Code 2.1.259, the first
 * that knows `--permission-prompts`, has it too, so it asks for no newer CLI.
 */
export const JUDGE_NO_RECORD = "--no-session-persistence";

/** An event a line: the first says how the CLI was signed in, and the last is the result (`cli-output.ts`). */
export const CLI_OUTPUT_FLAGS = ["--output-format", "stream-json", "--verbose"] as const;

/**
 * The arguments, nothing else. The flags and the result fields read below were checked against
 * a real run of Claude Code 2.1.345 on 2026-12-13 (fixtures/judge-result.json) and of 2.1.352 on
 * 2026-12-18 (fixtures/judge-stream.jsonl), not only
 * against `claude --help`, which lists: `-p/--print`, `--output-format stream-json` (an event a
 * line; with `-p` it needs `--verbose`), `--json-schema <schema>` ("JSON Schema for structured output"),
 * `--permission-prompts none` ("anything that would prompt is denied automatically") and
 * `--model`. `effort` is that of an AI chosen by name (`ai`). The prompt is not here: it goes on standard input, where `ps` cannot see it.
 */
export function judgeArgs(ids: readonly string[], model: string | undefined, effort?: string): string[] {
  return ["-p", ...CLI_OUTPUT_FLAGS, "--json-schema", judgeSchema(ids), "--permission-prompts", "none", JUDGE_NO_RECORD, ...(model ? ["--model", model] : []), ...(effort ? ["--effort", effort] : [])];
}

/**
 * The prompt, a blank line, and the fixed instruction listing the answers, with a `note` about them where they need one. `null`
 * when it exceeds what an exec may carry.
 */
export function judgeStdin(prompt: string, choices: readonly JudgeChoice[], note?: string): string | null {
  const listed = choices.map((choice) => `- ${choice.id}: ${choice.description}`).join("\n");
  const text = `${prompt}\n\nAnswer with exactly one of the following choices, and give a short reason.\n${note ? `${note}\n` : ""}${listed}\n`;
  return text.length > EXEC_STDIN_MAX ? null : text;
}

/**
 * Why a run of the CLI gave no decision: what it said about itself, in words and numbers of known shapes.
 *
 * ⚠ `answer` IS SHOWN AND NEVER USED. Claude Code can end in an error after it answered (the last model request failed, or
 * was refused) and its documentation says not to use `structured_output` then: an answer given before a change of model may
 * have been withdrawn. A model wrote it, after reading what may be an issue's text, so no template, condition, notice or
 * audit row reads it either (`readableOutput` in `@pdmux/core`).
 */
export interface JudgeFailure {
  exitCode: number | null;
  /** The CLI's own `is_error`; null when it did not answer in JSON. */
  isError: boolean | null;
  subtype: string | null;
  terminalReason: string | null;
  stopReason: string | null;
  apiErrorStatus: number | null;
  numTurns: number | null;
  hadStructuredOutput: boolean;
  /** The host cut the command's output, and no result could be read from what was left. */
  truncated?: true;
  /** The answer that was not used, when it names one of the choices. */
  answer?: { choice: string; reason: string };
}

/** `JUDGE_UNSAFE`: the CLI cannot be kept from the host's files, or used a tool all the same (`codex-judge.ts`, `readSealedVerdict`). */
export type JudgeCode = "JUDGE_FAILED" | "JUDGE_NO_ANSWER" | "JUDGE_UNSAFE" | "COMMAND_NOT_FOUND" | "EXEC_TIMEOUT";

export type Verdict =
  | { ok: true; choice: string; reason: string; costUsd: number | null; durationMs: number | null; apiKeySource?: ApiKeySource }
  | { ok: false; code: JudgeCode; message: string; costUsd: number | null; durationMs: number | null; apiKeySource?: ApiKeySource; failure: JudgeFailure };

/** What a read needs of a command's result. */
export type CliOutcome = Pick<ExecResult, "exitCode" | "stdout"> & Partial<Pick<ExecResult, "stderr" | "truncated">>;

/** One run of `claude -p`, read once for everyone who asks it something: a judge, and the answers to a CLI's questions (`ask-decide.ts`). */
export interface CliResult {
  /** The CLI's result object (`readCliStdout`); null when it printed none. */
  body: Record<string, unknown> | null;
  /** The CLI said it ended in an error, or its command exited non-zero. An answer beside that is not to be used. */
  failed: boolean;
  /** Its `result` text. */
  text: string;
  /** What it answered, not yet held to a question: the structured output, else its text read as JSON. */
  answer: Record<string, unknown> | null;
  costUsd: number | null;
  durationMs: number | null;
  /** How the CLI says it was signed in; null when it did not say, or said something unknown. */
  apiKeySource: ApiKeySource | null;
}

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

/** Reads the CLI's result from the whole standard output of the exec. */
export function readCliResult(result: CliOutcome): CliResult {
  const { body, apiKeySource } = readCliStdout(result.stdout);
  const text = typeof body?.result === "string" ? body.result : "";
  return {
    body,
    failed: body?.is_error === true || result.exitCode !== 0,
    text,
    answer: record(body?.structured_output) ?? record(parseJson(text)),
    costUsd: typeof body?.total_cost_usd === "number" ? body.total_cost_usd : null,
    durationMs: typeof body?.duration_ms === "number" ? body.duration_ms : null,
    apiKeySource,
  };
}

/** One of the CLI's own words (`api_error`, `refusal`). Anything else in its place is not kept: it would be free text. */
function word(value: unknown): string | null {
  return typeof value === "string" && /^[a-z][a-z0-9_]{0,63}$/.test(value) ? value : null;
}

function whole(value: unknown, min: number, max: number): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max ? value : null;
}

/** Why the judging failed, for a person: the CLI's text, its list of errors, its standard error, or how it ended. */
function failedMessage(result: CliOutcome, read: CliResult, kept: boolean): string {
  // ⚠ NOT THE ANSWER. Where the CLI answered, its `result` is that answer again, as JSON.
  if (kept) return "The CLI ended in an error after it answered; the answer is kept on the step and was not used";
  if (record(read.body?.structured_output) || typeof read.answer?.choice === "string") return "The CLI ended in an error, and what it answered names none of the choices";
  const errors = Array.isArray(read.body?.errors) ? read.body.errors.filter((one): one is string => typeof one === "string") : [];
  for (const said of [read.text, errors.join("; "), result.stderr ?? ""]) {
    const cut = cutText(said.trim(), JUDGE_FAILED_MESSAGE_MAX);
    if (cut) return cut;
  }
  return result.exitCode === 0 ? "The CLI reported an error and did not say which" : `The command exited with ${String(result.exitCode)}`;
}

/**
 * What keeps Claude Code to the text it is given: no tool, no MCP server, and none of the account's or the folder's settings, instructions,
 * skills and hooks. Checked with 2.1.357 on 2026-12-24 against a stand-in for the model's server: it offered nothing but the answer itself
 * and refused every tool by name. ⚠ FOR A JUDGE THAT CHOOSES ITS AI BY NAME (`ai`). One that names its `model` or `command` reads the files of
 * its folder, as `docs/WORKFLOWS.md` §3.4 has it judge a saved issue.
 */
export const JUDGE_SEALED = ["--tools", "", "--strict-mcp-config", "--safe-mode"] as const;

/** `readVerdict` of a CLI that was started with `JUDGE_SEALED`: one that does not know those options was asked nothing. */
export function readSealedVerdict(result: CliOutcome, ids: readonly string[]): Verdict {
  const verdict = readVerdict(result, ids);
  if (verdict.ok || result.exitCode === 0 || !/unknown option/i.test(result.stderr ?? "")) return verdict;
  return { ...verdict, code: "JUDGE_UNSAFE", message: "Claude Code on this host cannot be kept from the account's files, so it was not asked: it does not know an option that a judge needs. Update it there" };
}

/** Reads the CLI's answer: the choice it made, or why there is none to follow. */
export function readVerdict(result: CliOutcome, ids: readonly string[]): Verdict {
  const read = readCliResult(result);
  const { body, costUsd, durationMs } = read;
  const signIn = signInOutput(read);
  const choice = read.answer?.choice;
  const reason = read.answer?.reason;
  const answer = typeof choice === "string" && ids.includes(choice) ? { choice, reason: typeof reason === "string" ? cutText(reason, JUDGE_REASON_MAX) : "" } : null;
  if (answer && !read.failed) return { ok: true, ...answer, costUsd, durationMs, ...signIn };
  const failure: JudgeFailure = {
    exitCode: whole(result.exitCode, Number.MIN_SAFE_INTEGER, Number.MAX_SAFE_INTEGER),
    isError: typeof body?.is_error === "boolean" ? body.is_error : null,
    subtype: word(body?.subtype),
    terminalReason: word(body?.terminal_reason),
    stopReason: word(body?.stop_reason),
    apiErrorStatus: whole(body?.api_error_status, 100, 599),
    numTurns: whole(body?.num_turns, 0, Number.MAX_SAFE_INTEGER),
    hadStructuredOutput: record(body?.structured_output) !== null,
    ...(result.truncated === true && !body ? { truncated: true } : {}),
    ...(answer ? { answer } : {}),
  };
  if (read.failed) return { ok: false, code: "JUDGE_FAILED", message: failedMessage(result, read, answer !== null), costUsd, durationMs, ...signIn, failure };
  const message = body ? "The answer did not name one of the choices" : result.truncated === true ? "The host cut the command's output, so its answer could not be read" : "The command did not answer in JSON";
  return { ok: false, code: "JUDGE_NO_ANSWER", message, costUsd, durationMs, ...signIn, failure };
}
