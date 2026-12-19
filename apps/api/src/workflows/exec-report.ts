/**
 * What a command says of itself (`report: true` on a `host.exec`): lines of its standard output that begin with
 * `pdmux-report: ` and hold one JSON object, with what the AI it ran cost and where that conversation is kept on the host.
 *
 * ⚠ THE OUTPUT IS TEXT ANYBODY MAY HAVE WRITTEN. It is read only where the author asked for it, each value is held to its own
 * shape, and nothing of a value that does not fit is repeated: the problem is said in pdmux's own words. The exit code alone
 * decides how the step ended, whatever is reported.
 */

export const REPORT_PREFIX = "pdmux-report: ";
/** A line longer than this is no report. */
export const REPORT_LINE_MAX = 4_096;
/** The most one attempt may say it cost, in US dollars: above it a slip of units is likelier than a bill. */
export const REPORT_COST_MAX = 10_000;
const REPORT_PATH_MAX = 1_024;

const PROBLEMS = {
  REPORT_LINE_TOO_LONG: `A pdmux-report line is longer than ${REPORT_LINE_MAX} characters`,
  REPORT_NOT_JSON: "A pdmux-report line is not one JSON object",
  REPORT_KEY_UNKNOWN: "A pdmux-report line has a key other than costUsd and transcriptPath",
  REPORT_COST_INVALID: `A reported costUsd is not a number from 0 to ${REPORT_COST_MAX}`,
  REPORT_PATH_INVALID: `A reported transcriptPath is not an absolute path to a .jsonl file of at most ${REPORT_PATH_MAX} characters`,
} as const;
export type ReportProblemCode = keyof typeof PROBLEMS;

export interface ExecReport {
  /** What this attempt cost. */
  costUsd?: number;
  transcriptPath?: string;
  /** Why something that was reported was not taken: the first reason. */
  reportProblem?: { code: ReportProblemCode; message: string };
}

/** Control characters, the line and paragraph separators, and half an emoji: none of them belongs to a path, and the last two cannot be stored or shown. */
const UNSAFE = /[\p{Cc}\p{Zl}\p{Zp}\p{Cs}]/u;

function isTranscriptPath(value: unknown): value is string {
  return typeof value === "string" && value.length <= REPORT_PATH_MAX && value.startsWith("/") && value.endsWith(".jsonl") && !UNSAFE.test(value) && !value.split("/").includes("..");
}

function objectOf(text: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

export const WITHHELD = "[the rest is withheld]";
const COST_ALONE = /^\s*\{\s*"costUsd"\s*:\s*-?\d[\d.eE+-]*\s*\}\s*$/;
/** ⚠ A NUMBER WITH ITS END: of one that a cut shortened, what is left is another number. */
const COST = /"costUsd"\s*:\s*(-?\d+(?:\.\d+)?(?:[eE][-+]?\d+)?)\s*[,}]/;
/** How a report line whose start is lost ends: an object is closed after a text or a cost, or a conversation's file ends in it. */
const REPORT_END = /"\s*\}\s*$|"costUsd"\s*:\s*[-+.\deE]+\s*\}\s*$|\.jsonl"/;
/** The agent's own line between the two ends of an output that is too long (`sys/exec.go`). */
export const AGENT_CUT = /^… \d+ bytes cut …$/m;

/** What a report line says after `REPORT_PREFIX`, with its cost and nothing else. */
function costOnly(said: string): string {
  if (COST_ALONE.test(said)) return said;
  const report = objectOf(said);
  const cost = report ? report.costUsd : Number(COST.exec(said)?.[1] ?? Number.NaN);
  return `${typeof cost === "number" && Number.isFinite(cost) ? `{"costUsd": ${cost}} ` : ""}${WITHHELD}`;
}

/**
 * A text for a reader who may not have where a conversation is kept: of every line in it that begins as a report does, the cost
 * stays and nothing else, also where pdmux did not take the line for a report. Every other line stays as it is.
 *
 * `cut` says that the text is the end of a longer one: its first line may then be the rest of such a line, and so may the one
 * after the agent's own cut. It is taken for that where it ends as a report does.
 */
export function withoutReportedPlaces(text: string, cut = false): string {
  if (!cut && !text.includes(REPORT_PREFIX)) return text;
  let startLost = cut;
  return text
    .split("\n")
    .map((line) => {
      const rest = startLost;
      startLost = AGENT_CUT.test(line);
      if (line.startsWith(REPORT_PREFIX)) return `${REPORT_PREFIX}${costOnly(line.slice(REPORT_PREFIX.length))}`;
      return rest && REPORT_END.test(line) ? costOnly(line) : line;
    })
    .join("\n");
}

/**
 * What the whole standard output of a command reports, as the keys its step's output has. The last good value of each stands: a
 * script may say a running total as often as it likes. ⚠ THE WHOLE OUTPUT, not the end the step keeps.
 */
export function execReportOutput(stdout: string): ExecReport {
  let costUsd: number | null = null;
  let transcriptPath: string | null = null;
  let problem: ReportProblemCode | null = null;
  const refused = (code: ReportProblemCode): void => {
    problem ??= code;
  };
  for (const line of stdout.split("\n")) {
    if (!line.startsWith(REPORT_PREFIX)) continue;
    if (line.length > REPORT_LINE_MAX) {
      refused("REPORT_LINE_TOO_LONG");
      continue;
    }
    const said = objectOf(line.slice(REPORT_PREFIX.length));
    if (!said) {
      refused("REPORT_NOT_JSON");
      continue;
    }
    for (const [key, value] of Object.entries(said)) {
      if (key === "costUsd") {
        if (typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= REPORT_COST_MAX) costUsd = value;
        else refused("REPORT_COST_INVALID");
      } else if (key === "transcriptPath") {
        if (isTranscriptPath(value)) transcriptPath = value;
        else refused("REPORT_PATH_INVALID");
      } else refused("REPORT_KEY_UNKNOWN");
    }
  }
  return {
    ...(costUsd !== null ? { costUsd } : {}),
    ...(transcriptPath !== null ? { transcriptPath } : {}),
    ...(problem !== null ? { reportProblem: { code: problem, message: PROBLEMS[problem] } } : {}),
  };
}
