import { describe, expect, it } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * [TC-PDFLOW-463] A ratchet on the codes the engine writes onto a step or a run: each is said to a person by a
 * catalogue sentence (`workflows.runView.codes`, `runView.cleanup.codes`, or `errors` for a refusal), or it is a
 * known debt in `NO_SENTENCE` below. The list only shrinks: a code the engine starts writing that is in neither
 * fails, and so does a list entry that has gained a sentence or is no longer written.
 *
 * ⚠ THE READ IS SIMPLE AND MISSES THINGS. It scans the non-spec `.ts` files of this folder for an upper-snake
 * literal given as the code to `fail(`, `failed(`, `closeStep(`, `finishRun(` and the like, as the first
 * literal after a status (`"failed", "CODE"`), as `code: "CODE"`, and as either side of a ternary, after `??`
 * or after `.code ? … :`. It does not see a code built in a template, held in a constant or variable (the
 * agent-too-old code), returned from a function, or thrown from another folder (the dispatch gate's refusals, the
 * claims service, the issue save, the session check's agent answers); those are found by hand and listed in
 * `FOUND_BY_REVIEW`. It can also include a code that is only an HTTP refusal. A miss means a debt this test
 * cannot name, not a clean bill.
 */
const WORD = "[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+";
const CALL = new RegExp(`(?:\\b(?:failed|fail|failure|retryable|closeStep|finishRun|stepFail)\\([^"\\n]{0,60}?|code:\\s*|code\\s*=\\s*)"(${WORD})"`, "g");
const TERNARY = new RegExp(`\\?\\s*"(${WORD})"\\s*:\\s*"(${WORD})"`, "g");
const NULLISH = new RegExp(`\\?\\?\\s*"(${WORD})"`, "g");
const CODE_TEST = new RegExp(`\\bcode\\b[^;\\n]{0,40}\\?\\s*"(${WORD})"`, "g");
const DOT_CODE = new RegExp(`\\.code\\s*:\\s*"(${WORD})"`, "g");
const STATUS = new RegExp(`\\((?:\\w+,\\s*)?"(?:failed|cancelled|succeeded|skipped|needs-attention)",\\s*(?:\\w+,\\s*)?"(${WORD})"`, "g");

function engineCodes(): Set<string> {
  const codes = new Set<string>();
  for (const name of readdirSync(__dirname)) {
    if (!name.endsWith(".ts") || name.includes(".spec.")) continue;
    const text = readFileSync(join(__dirname, name), "utf8");
    for (const pattern of [CALL, STATUS, TERNARY, NULLISH, CODE_TEST, DOT_CODE]) {
      for (const match of text.matchAll(pattern)) for (const code of match.slice(1)) if (code) codes.add(code);
    }
  }
  return codes;
}

/** The codes the catalogue says in words, in either language. */
function sentenced(): Set<string> {
  const said = new Set<string>();
  for (const language of ["en", "ko"]) {
    const catalogue = JSON.parse(readFileSync(join(__dirname, `../../../web/src/lib/i18n/catalogs/app/${language}.json`), "utf8")) as {
      workflows: { runView: { codes: Record<string, string>; cleanup: { codes: Record<string, string> } }; errors: Record<string, string> };
    };
    const { runView, errors } = catalogue.workflows;
    const both = [...Object.keys(runView.codes), ...Object.keys(runView.cleanup.codes), ...Object.keys(errors)];
    for (const code of both) said.add(`${language}:${code}`);
  }
  // In a language only when it is in both: a sentence in one language alone is still a gap.
  return new Set([...said].map((entry) => entry.slice(3)).filter((code) => said.has(`en:${code}`) && said.has(`ko:${code}`)));
}

/** Known debts: written by the engine since before 0.22.0, no sentence yet. Remove an entry when it gets one. */
const NO_SENTENCE: readonly string[] = [
  "AGENT_EXITED",
  "AGENT_TURN_FAILED",
  "AGENT_TURN_INTERRUPTED",
  "APPROVAL_TIMEOUT",
  "AUTOMATION_DISABLED",
  "BYPASS_NOT_ALLOWED",
  "CONNECTION_NOT_FOUND",
  "CONNECTION_NOT_TRACKER",
  "DISPATCH_FAILED",
  "DISPATCH_NOT_SENT",
  "DISPATCH_UNCONFIRMED",
  "EXEC_FAILED",
  "EXEC_NOT_SENT",
  "EXEC_TIMEOUT",
  "EXEC_UNCONFIRMED",
  "EXIT_NONZERO",
  "HOST_BUSY",
  "HOST_OUT_OF_SCOPE",
  "HTTP_FAILED",
  "HTTP_METHOD_NOT_ALLOWED",
  "HTTP_REDIRECT_NOT_FOLLOWED",
  "HTTP_STATUS",
  "HTTP_UNAVAILABLE",
  "HTTP_UNCONFIRMED",
  "INPUT_DEFAULT_REQUIRED",
  "ISSUE_TRACKER_FAILED",
  "ISSUE_UNCONFIRMED",
  "JUDGE_FAILED",
  "JUDGE_NO_ANSWER",
  "JUDGE_PROMPT_TOO_LONG",
  "NODE_MISSING",
  "NOTIFIER_UNAVAILABLE",
  "NO_SESSION",
  "QUEUE_EXPIRED",
  "SESSION_GONE",
  "SKIPPED_BY_PERSON",
  "STEP_CONFLICT",
  "STEP_ERROR",
  "STEP_FAILED",
  "TIER_INSUFFICIENT",
  "UNKNOWN_NODE_TYPE",
  "WAIT_TIMEOUT",
];

/**
 * Found by review, not by the read: written onto a step from another folder, in `v0.22.0` too, no sentence yet.
 * The read cannot see these, so the test does not ask whether the engine still writes them; it asks only that
 * none has gained a sentence (then remove it here).
 */
// `TEXT_TOO_LONG` is the engine's, returned by `@pdmux/core`'s `dispatchTextProblem` (a trace says it too).
const FOUND_BY_REVIEW: readonly string[] = ["HOST_OFFLINE", "AGENT_BUSY", "SESSION_BUSY", "EXEC_BUSY", "AUTOMATION_PAUSED", "TEXT_TOO_LONG"];

/**
 * Not a step's or a run's code: a trace's note (`workflows.service.ts`), never written onto a run, that the read takes for one
 * (`code: "…"`). The trace panel says it (`workflows.trace.noteText`); the test asks that it does, in both languages.
 */
const TRACE_NOTES: readonly string[] = ["TRIGGER_WITHHELD"];

/** The trace notes the catalogue says in words, in both languages. */
function traceNotesSaid(): Set<string> {
  const [en, ko] = ["en", "ko"].map((language) => (JSON.parse(readFileSync(join(__dirname, `../../../web/src/lib/i18n/catalogs/app/${language}.json`), "utf8")) as {
    workflows: { trace: { noteText: Record<string, string> } };
  }).workflows.trace.noteText);
  return new Set(Object.keys(en!).filter((code) => Object.hasOwn(ko!, code)));
}

describe("[TC-PDFLOW-463] every code the engine writes has a sentence, or is a known debt that only shrinks", () => {
  it("a code with no sentence is in the list, and a listed code has none and is still written", () => {
    const written = engineCodes();
    const said = sentenced();
    const missing = [...written].filter((code) => !said.has(code) && !TRACE_NOTES.includes(code)).sort();
    const debts = new Set(NO_SENTENCE);
    expect(missing.filter((code) => !debts.has(code)), "written by the engine, no sentence in en and ko, not in the list").toEqual([]);
    expect([...NO_SENTENCE, ...FOUND_BY_REVIEW].filter((code) => said.has(code)), "listed, but a sentence exists now: remove it from the list").toEqual([]);
    expect(NO_SENTENCE.filter((code) => !written.has(code)), "listed, but the engine no longer writes it: remove it from the list").toEqual([]);
    expect(TRACE_NOTES.filter((code) => !traceNotesSaid().has(code) || !written.has(code)), "a trace note the panel does not say, or no longer read: fix the list").toEqual([]);
  });
});
