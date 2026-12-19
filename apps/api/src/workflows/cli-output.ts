import { AGENT_CUT } from "./exec-report";
import { apiKeySourceOf, type ApiKeySource } from "./judge-login";

/**
 * What one headless run of the Claude Code CLI printed, read in each shape it has.
 *
 * pdmux asks for `--output-format stream-json --verbose`: an event a line, `system`/`init` first and `result` last. How the CLI
 * was signed in is on the first alone (measured with Claude Code 2.1.352 on 2026-12-18, fixtures/judge-stream.jsonl). A node may
 * name its own command, which may still print what `--output-format json` gives: the result alone, or the events as one array.
 *
 * ⚠ LINE BY LINE, AND A LINE THAT IS NO JSON IS PASSED OVER. The agent keeps the start and the end of an output that is too long,
 * with a line of its own between them, so the line it cut into is broken and the first is whole. So is the last, the result, unless
 * it alone is longer than the end that is kept (31,968 bytes): then no result is read, and a result printed before the cut is not
 * taken for it.
 *
 * ⚠ ONE WORD OF THE FIRST EVENT IS KEPT. The rest of it names the account's folders, plugins, skills and servers, and goes nowhere.
 */
export interface CliOutput {
  /** The CLI's result; null when it printed none. */
  body: Record<string, unknown> | null;
  apiKeySource: ApiKeySource | null;
}

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

export function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

const isInit = (event: Record<string, unknown>): boolean => event.type === "system" && event.subtype === "init";

const eventLines = (text: string): unknown[] => text.split("\n").map((line) => (line.trimStart().startsWith("{") ? parseJson(line) : undefined));
const eventsIn = (parts: readonly unknown[]): Array<Record<string, unknown>> => parts.map(record).filter((event) => event !== null);

function eventsOf(stdout: string): { alone: Record<string, unknown> } | { events: Array<Record<string, unknown>> } {
  const whole = parseJson(stdout.trim());
  const alone = record(whole);
  // A stream that ended after its first line is one object too, and no result.
  if (alone && alone.type !== "system") return { alone };
  return { events: eventsIn(alone ? [alone] : Array.isArray(whole) ? whole : eventLines(stdout)) };
}

/** Reads the whole standard output of the CLI's exec. */
export function readCliStdout(stdout: string): CliOutput {
  const read = eventsOf(stdout);
  if ("alone" in read) return { body: read.alone, apiKeySource: null };
  // ⚠ NEVER A LINE OF AN EVENT: JSON writes a line break as two characters.
  const cut = AGENT_CUT.exec(stdout);
  const last = cut ? eventsIn(eventLines(stdout.slice(cut.index + cut[0].length))) : read.events;
  return {
    body: last.filter((event) => event.type === "result").at(-1) ?? null,
    apiKeySource: apiKeySourceOf(read.events.find(isInit)?.apiKeySource),
  };
}
