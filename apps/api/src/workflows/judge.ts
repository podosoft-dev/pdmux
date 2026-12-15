import { cutText } from "@pdmux/core";
import { EXEC_STDIN_MAX, type ExecResult } from "@pdmux/protocol";

/**
 * `agent.judge`: one headless run of the Claude Code CLI whose structured answer picks the
 * branch. Everything here is pure, so the argument list, the standard input and the way an
 * answer is read can be tested without a host.
 */

export const JUDGE_DEFAULT_COMMAND = "claude";
export const JUDGE_DEFAULT_TIMEOUT_SEC = 120;
const JUDGE_FAILED_MESSAGE_MAX = 300;

export interface JudgeChoice {
  id: string;
  description: string;
}

/** The JSON Schema the CLI is asked to answer in: one of the node's ids and a short reason. */
export function judgeSchema(ids: readonly string[]): string {
  return JSON.stringify({
    type: "object",
    properties: { choice: { enum: [...ids] }, reason: { type: "string", maxLength: 600 } },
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

/**
 * The arguments, nothing else. The flags and the result fields read below were checked against
 * a real run of Claude Code 2.1.345 on 2026-12-13 (fixtures/judge-result.json), not only
 * against `claude --help`, which lists: `-p/--print`, `--output-format json` ("single
 * result"), `--json-schema <schema>` ("JSON Schema for structured output"),
 * `--permission-prompts none` ("anything that would prompt is denied automatically") and
 * `--model`. The prompt is not here: it goes on standard input, where `ps` cannot see it.
 */
export function judgeArgs(ids: readonly string[], model: string | undefined): string[] {
  return ["-p", "--output-format", "json", "--json-schema", judgeSchema(ids), "--permission-prompts", "none", JUDGE_NO_RECORD, ...(model ? ["--model", model] : [])];
}

/** The prompt, a blank line, and the fixed instruction listing the answers. `null` when it exceeds what an exec may carry. */
export function judgeStdin(prompt: string, choices: readonly JudgeChoice[]): string | null {
  const listed = choices.map((choice) => `- ${choice.id}: ${choice.description}`).join("\n");
  const text = `${prompt}\n\nAnswer with exactly one of the following choices, and give a short reason.\n${listed}\n`;
  return text.length > EXEC_STDIN_MAX ? null : text;
}

export type Verdict =
  | { ok: true; choice: string; reason: string; costUsd: number | null; durationMs: number | null }
  | { ok: false; code: "JUDGE_FAILED" | "JUDGE_NO_ANSWER"; message: string };

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** Reads the CLI's answer from the whole standard output of the exec. */
export function readVerdict(result: Pick<ExecResult, "exitCode" | "stdout">, ids: readonly string[]): Verdict {
  const body = record(parseJson(result.stdout.trim()));
  const text = typeof body?.result === "string" ? body.result : "";
  if (body?.is_error === true || result.exitCode !== 0) {
    const said = cutText(text, JUDGE_FAILED_MESSAGE_MAX);
    return { ok: false, code: "JUDGE_FAILED", message: said || `The command exited with ${String(result.exitCode)}` };
  }
  if (!body) return { ok: false, code: "JUDGE_NO_ANSWER", message: "The command did not answer in JSON" };
  const answer = record(body.structured_output) ?? record(parseJson(text));
  const choice = answer?.choice;
  if (typeof choice !== "string" || !ids.includes(choice)) {
    return { ok: false, code: "JUDGE_NO_ANSWER", message: "The answer did not name one of the choices" };
  }
  return {
    ok: true,
    choice,
    reason: typeof answer?.reason === "string" ? answer.reason : "",
    costUsd: typeof body.total_cost_usd === "number" ? body.total_cost_usd : null,
    durationMs: typeof body.duration_ms === "number" ? body.duration_ms : null,
  };
}
