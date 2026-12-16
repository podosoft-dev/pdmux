import { TRACE_LIMITS, traceWorkflow, tracePatternKey, type PatternAnswer, type TraceRequest, type TraceResult } from "@pdmux/core";

import type { PatternVerdict } from "./pattern-evaluator";

/** The bounds of one trace that works patterns out. */
export const TRACE_PATTERN_LIMITS = {
  /** Patterns one trace asks for, the same one on the same text once. */
  patterns: 20,
  /** Milliseconds all of them have together, waiting for a free evaluator included. */
  timeMs: 3_000,
} as const;

/** Asks the bounded evaluator (`WorkflowEngine.tracePattern`). */
export type AskPattern = (pattern: string, subject: string) => Promise<PatternVerdict>;

/**
 * A trace that works out its `matches` conditions: it walks, asks for the patterns the walk came to, and walks again with the
 * answers, until it wants no more. The walk itself stays pure and runs no pattern.
 *
 * ⚠ WHAT IT COSTS IS BOUNDED TWICE. The patterns by `TRACE_PATTERN_LIMITS`, and nothing is asked after the first one that took
 * too long: what is left stays undecided. All the walks together by the time one walk has (`TRACE_LIMITS.timeMs`), so a large
 * workflow does not hold the server's thread once per pattern.
 *
 * ⚠ NO ANSWER IS NOT AN ANSWER: a pattern that took too long, or a server too busy to look, takes neither branch.
 */
export async function traceWithPatterns(request: TraceRequest, ask: AskPattern, now: () => number = Date.now): Promise<TraceResult> {
  const answers = new Map<string, PatternAnswer>();
  const until = now() + TRACE_PATTERN_LIMITS.timeMs;
  let walkMs: number = TRACE_LIMITS.timeMs;
  const walk = (): TraceResult => {
    const began = now();
    const result = traceWorkflow({ ...request, timeMs: Math.max(1, walkMs), patternAnswers: answers });
    walkMs -= now() - began;
    return result;
  };
  let result = walk();
  let stopped = false;
  while (!stopped && result.patternsWanted.length > 0) {
    const before = answers.size;
    for (const { pattern, subject } of result.patternsWanted) {
      const key = tracePatternKey(pattern, subject);
      if (answers.has(key)) continue;
      const left = until - now();
      if (answers.size >= TRACE_PATTERN_LIMITS.patterns || left <= 0) {
        stopped = true;
        break;
      }
      const verdict = await within(left, ask(pattern, subject));
      answers.set(key, verdict.ok ? verdict.value : verdict.code);
      if (!verdict.ok && verdict.code !== "BAD_PATTERN") {
        stopped = true;
        break;
      }
    }
    if (answers.size === before || walkMs <= 0) break;
    const next = walk();
    // Out of walking time part way: the walk before it is whole, and says which patterns it still wanted.
    if (next.end.code === "TRACE_TIME_CAP" && result.end.code !== "TRACE_TIME_CAP") break;
    result = next;
  }
  // What a trace is held to, and not what this walk had left of it.
  return { ...result, limits: { ...result.limits, timeMs: TRACE_LIMITS.timeMs } };
}

/** The evaluator has its own deadlines, longer than a trace has: past `ms` the server counts as busy, and the late answer is dropped. */
async function within(ms: number, answer: Promise<PatternVerdict>): Promise<PatternVerdict> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<PatternVerdict>((resolve) => {
    timer = setTimeout(() => resolve({ ok: false, code: "PATTERN_BUSY", message: "The server was too busy to work the pattern out" }), ms);
  });
  try {
    return await Promise.race([answer, late]);
  } finally {
    clearTimeout(timer);
  }
}
