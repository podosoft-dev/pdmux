import { cutText } from "@pdmux/core";

import { inEmptyFolder } from "./ask-decide";
import { parseJson } from "./cli-output";
import { AGENT_CUT } from "./exec-report";
import { JUDGE_FAILED_MESSAGE_MAX, JUDGE_REASON_MAX, judgeStdin, type CliOutcome, type JudgeChoice, type JudgeCode, type JudgeFailure, type Verdict } from "./judge";

/**
 * `agent.judge` with the Codex CLI: one run of `codex exec`, whose last message is read as the answer.
 *
 * Measured with codex-cli 0.179.0 and 0.180.0 for Linux on 2026-12-24, without an account and against a stand-in for the model's server,
 * which answered with a call of every tool name the CLI knows. ⚠ SO THE CLI, ITS ARGUMENTS, ITS EVENTS AND WHAT IT LETS A MODEL DO ARE
 * SEEN, AND AN ANSWER OF A REAL MODEL IS NOT.
 */
export const CODEX = "codex";
/** The oldest minor version (0.x) that was looked at. An older one judges nothing. */
export const CODEX_JUDGE_MINOR = 179;

/**
 * What a model could use, switched off by name. ⚠ A CLI THAT DOES NOT KNOW ONE OF THESE NAMES, OR ONE OF THE SETTINGS BELOW, REFUSES TO
 * START: nothing is judged then (`JUDGE_UNSAFE`).
 */
const OFF = [
  "shell_tool", "unified_exec", "shell_snapshot", "view_image", "image_generation", "hooks", "apps", "plugins", "tool_suggest", "skill_mcp_dependency_install",
  "goals", "memories", "multi_agent", "multi_agent_v2", "sleep_tool", "browser_use", "computer_use",
] as const;

/**
 * ⚠ A JUDGE SEES THE TEXT IT IS GIVEN AND NOTHING ELSE. Anybody who can write an issue writes what it reads, and its `reason` is shown and
 * may be posted: a judge that can read a file is a way out for every file of the account. `--sandbox read-only` is not enough, as it
 * reads everything. Three things hold, each without the others:
 * - no tool that runs a command, reads a file, searches the web or asks another server is offered (`OFF`);
 * - what is left (a patch, which the CLI always offers) works under a permission profile that names no file and no network: a file that
 *   is there is answered like one that is not, so that not even a guess at its content is confirmed;
 * - an answer after any call of a tool is not used (`readCodexVerdict`), which is what holds for a tool a later version may bring.
 *
 * `--ephemeral` keeps no record of the question. The prompt is not here: it goes on standard input (`-`), where `ps` cannot see it.
 */
export function codexJudgeArgs(model: string | null, effort: string | null): string[] {
  return [
    "exec", "--json", "--ephemeral", "--skip-git-repo-check", "--ignore-user-config", "--ignore-rules", "--no-subagents", ...OFF.map((name) => `--disable=${name}`),
    ...[
      'approval_policy="never"', 'web_search="disabled"', 'default_permissions="judge"', "permissions.judge.filesystem={}", "permissions.judge.network.enabled=false",
      "project_doc_max_bytes=0", "skills.include_instructions=false", "skills.bundled.enabled=false", "include_environment_context=false",
      ...(effort === null ? [] : [`model_reasoning_effort=${JSON.stringify(effort)}`]),
    ].map((setting) => `--config=${setting}`),
    ...(model === null ? [] : ["-m", model]), "-",
  ];
}

/** Why a host's Codex was not asked: said by `CODEX_GUARD` in the place of the CLI's events. */
const REFUSED: Readonly<Record<string, string>> = {
  version: `Its Codex is older than 0.${CODEX_JUDGE_MINOR}.0, or does not say its version. Update it there`,
  instructions: "Its account has an AGENTS.md for every Codex session, which no option leaves out. Judge on another host or with another AI",
  managed: "Codex has settings for the whole machine there (/etc/codex), which no option leaves out. Judge on another host or with another AI",
};
const UNSAFE = "Codex on this host cannot be kept from the account's files, so it was not asked.";

/**
 * Runs its arguments, a `codex exec`, unless what no option switches off is there. ⚠ THE ACCOUNT'S OWN `AGENTS.md` GOES TO THE MODEL WHATEVER
 * THE OPTIONS SAY, and settings in /etc/codex can start MCP servers.
 */
export const CODEX_GUARD = [
  'no() { printf \'{"type":"pdmux.refused","why":"%s"}\\n\' "$1"; exit 78; }',
  'command -v "$1" >/dev/null 2>&1 || no missing',
  'v=$("$1" --version 2>/dev/null </dev/null); v=${v##* }',
  'case $v in 0.*) m=${v#0.}; m=${m%%.*};; *) m=;; esac',
  `case $m in ""|*[!0-9]*) no version;; esac; [ "$m" -ge ${CODEX_JUDGE_MINOR} ] || no version`,
  'h=${CODEX_HOME:-$HOME/.codex}; for f in "$h/AGENTS.md" "$h/AGENTS.override.md"; do [ ! -s "$f" ] || no instructions; done',
  "for f in config managed_config requirements; do [ ! -e /etc/codex/$f.toml ] || no managed; done",
  'exec "$@"',
].join("\n");

/** The exec that asks Codex: in a new empty folder (`JUDGE_FOLDER_SCRIPT`), stopped before `timeoutMs`, behind `CODEX_GUARD`. */
export function codexJudgeExec(model: string | null, effort: string | null, timeoutMs: number): { command: string; args: string[] } {
  return inEmptyFolder(["sh", "-c", CODEX_GUARD, "codex-judge", CODEX, ...codexJudgeArgs(model, effort)], timeoutMs);
}

/** The CLI takes the shape of an answer from a file alone, which a command cannot put there: it is asked for in words. */
const ANSWER_NOTE = 'Decide from the text above alone and use no tool. Your last message must be one JSON object and nothing else: {"choice": "<the id of one choice>", "reason": "<one or two sentences>"}';

export function codexJudgeStdin(prompt: string, choices: readonly JudgeChoice[], note?: string): string | null {
  return judgeStdin(prompt, choices, note ? `${note}\n${ANSWER_NOTE}` : ANSWER_NOTE);
}

type Event = Record<string, unknown>;
const record = (value: unknown): Event | null => (typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Event) : null);
const text = (value: unknown): string => (typeof value === "string" ? value : "");

/** The events of a run, one a line. ⚠ OF AN OUTPUT THE HOST CUT, those after the cut: a message before it may not have been the last. */
function eventsOf(stdout: string): Event[] {
  const cut = AGENT_CUT.exec(stdout);
  const whole = cut ? stdout.slice(cut.index + cut[0].length) : stdout;
  return whole.split("\n").map((line) => (line.trimStart().startsWith("{") ? record(parseJson(line)) : null)).filter((event) => event !== null);
}

/** The JSON object that is the whole message, or the whole of one fenced block. ⚠ NOTHING IS LOOKED FOR INSIDE A SENTENCE. */
function objectOf(message: string): Event | null {
  const bare = message.trim();
  return record(parseJson(/^```(?:json)?\s*\n([\s\S]*?)\n?```$/.exec(bare)?.[1] ?? bare));
}

/** What an item of a turn may be in an answer that is used; anything else is a call of a tool, whatever came of it. */
const SAYS: ReadonlySet<string> = new Set(["agent_message", "reasoning", "error"]);
/** In 0.179.0 and 0.180.0: a feature, a setting and an option that the CLI does not know. */
const UNKNOWN_OPTION = /Unknown feature flag|unknown configuration field|unexpected argument/i;
/** The exit code after `JUDGE_FOLDER_SCRIPT` stopped the CLI: 128 and SIGTERM. */
const STOPPED = 143;

export function readCodexVerdict(result: CliOutcome, ids: readonly string[]): Verdict {
  const events = eventsOf(result.stdout);
  const failedTurn = events.filter(({ type }) => type === "turn.failed").at(-1);
  const refusal = events.find(({ type }) => type === "pdmux.refused");
  const completed = events.some(({ type }) => type === "turn.completed");
  const message = events.flatMap(({ type, item }) => (type === "item.completed" && record(item)?.type === "agent_message" ? [text(record(item)?.text)] : [])).at(-1);
  const given = message === undefined ? null : objectOf(message);
  const answer = typeof given?.choice === "string" && ids.includes(given.choice) ? { choice: given.choice, reason: cutText(text(given.reason), JUDGE_REASON_MAX) } : null;
  const used = events.map(({ item }) => record(item)).find((item) => item !== null && !SAYS.has(text(item.type)));
  const failed = failedTurn !== undefined || result.exitCode !== 0;
  // ⚠ NOT KNOWN, NOT NOTHING: the CLI counts tokens and names no price.
  const spent = { costUsd: null, durationMs: null };
  // ⚠ WHAT THE HOST CUT AWAY MAY HAVE BEEN A CALL OF A TOOL.
  const truncated = result.truncated === true;
  if (answer && completed && !failed && !used && !truncated) return { ok: true, ...answer, ...spent };
  const failure: JudgeFailure = {
    exitCode: result.exitCode, isError: failedTurn ? true : completed ? false : null,
    subtype: null, terminalReason: null, stopReason: null, apiErrorStatus: null, numTurns: null, hadStructuredOutput: false,
    ...(truncated ? { truncated: true } : {}), ...(answer && !used && !truncated ? { answer } : {}),
  };
  const ended = (code: JudgeCode, message: string): Verdict => ({ ok: false, code, message, ...spent, failure });
  if (refusal) return refusal.why === "missing" ? ended("COMMAND_NOT_FOUND", "codex was not found on the host") : ended("JUDGE_UNSAFE", `${UNSAFE} ${REFUSED[text(refusal.why)] ?? ""}`.trim());
  if (events.length === 0 && result.exitCode !== 0 && UNKNOWN_OPTION.test(result.stderr ?? "")) return ended("JUDGE_UNSAFE", `${UNSAFE} It does not know an option that a judge needs. Update Codex there, or pdmux`);
  if (!completed && !failedTurn && result.exitCode === STOPPED) return ended("EXEC_TIMEOUT", "The command ran past its time limit");
  if (used) return ended("JUDGE_UNSAFE", `The model called a tool (${cutText(text(used.tool) || text(used.type), 64)}), so its answer was not used`);
  if (failed) {
    // An `error` event may be one of several tries, and the turn says how it ended. Without a turn it is on standard error.
    const said = [text(record(failedTurn?.error)?.message), text(events.filter(({ type }) => type === "error").at(-1)?.message), result.stderr ?? ""].map((one) => one.trim()).find((one) => one !== "");
    return ended("JUDGE_FAILED", said ? cutText(said, JUDGE_FAILED_MESSAGE_MAX) : `The command exited with ${String(result.exitCode)}`);
  }
  const why = truncated ? "The host cut the command's output, so its answer could not be read" : completed ? "The answer did not name one of the choices" : "The command did not answer in JSON";
  return ended("JUDGE_NO_ANSWER", why);
}
