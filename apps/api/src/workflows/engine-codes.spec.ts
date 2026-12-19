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

/** Written by the engine with no sentence: a problem of a definition, told when it is saved, never a step's or a run's. */
// `SETTING_TOO_LONG`, `EXEC_PENDING_TIMEOUT`: until the run page says them, a person reads the step's own message, which names the
// setting and its length, or the exit code and the minutes.
const NO_SENTENCE: readonly string[] = ["INPUT_DEFAULT_REQUIRED", "SETTING_TOO_LONG", "EXEC_PENDING_TIMEOUT"];

/**
 * Found by review, not by the read: written onto a step from another folder. The read cannot see these, so the
 * test does not ask whether the engine still writes them; it asks that each has its sentence.
 */
// `TEXT_TOO_LONG` is the engine's, returned by `@pdmux/core`'s `dispatchTextProblem` (a trace says it too).
const FOUND_BY_REVIEW: readonly string[] = ["HOST_OFFLINE", "AGENT_BUSY", "SESSION_BUSY", "EXEC_BUSY", "AUTOMATION_PAUSED", "TEXT_TOO_LONG"];

/**
 * Written onto a step from another folder too, and still without a sentence: the same debt as `NO_SENTENCE`, with the file that
 * writes it, since the read of this folder does not see it. Until then a person reads the step's message, which names the setting.
 */
const NO_SENTENCE_ELSEWHERE: Readonly<Record<string, string>> = { EXEC_INVALID: "../agents/agent-exec.service.ts" };

/**
 * Not a step's or a run's code: a trace's note (`workflows.service.ts`), never written onto a run, that the read takes for one
 * (`code: "…"`). The trace panel says it (`workflows.trace.noteText`); the test asks that it does, in both languages.
 */
const TRACE_NOTES: readonly string[] = ["INPUTS_FROM_TRIGGER", "TRIGGER_WITHHELD"];

/**
 * Not a step's or a run's code either: why a queued run has not started (`queueReasons` in `workflow-engine.ts`), never
 * written onto a run, that the read takes for one (`code: "…"`). The run page says each with its own sentence
 * (`workflows.queueReason`, `run-queue-reason.ts`); the test asks that it does, in both languages.
 */
const QUEUE_REASONS: Readonly<Record<string, string>> = { OWNER_LIMIT: "ownerLimit", WORKFLOW_LIMIT: "workflowLimit", WORKFLOWS_OFF: "workflowsOff" };

/** The queue reasons the catalogue says in words, in both languages. */
function queueReasonsSaid(): Set<string> {
  const [en, ko] = ["en", "ko"].map((language) => (JSON.parse(readFileSync(join(__dirname, `../../../web/src/lib/i18n/catalogs/app/${language}.json`), "utf8")) as {
    workflows: { queueReason: Record<string, string> };
  }).workflows.queueReason);
  return new Set(Object.entries(QUEUE_REASONS).filter(([, key]) => Object.hasOwn(en!, key) && Object.hasOwn(ko!, key)).map(([code]) => code));
}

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
    const missing = [...written].filter((code) => !said.has(code) && !TRACE_NOTES.includes(code) && !Object.hasOwn(QUEUE_REASONS, code)).sort();
    const debts = new Set(NO_SENTENCE);
    expect(missing.filter((code) => !debts.has(code)), "written by the engine, no sentence in en and ko, not in the list").toEqual([]);
    expect(NO_SENTENCE.filter((code) => said.has(code)), "listed, but a sentence exists now: remove it from the list").toEqual([]);
    expect(FOUND_BY_REVIEW.filter((code) => !said.has(code)), "written from another folder, no sentence in en and ko").toEqual([]);
    expect(NO_SENTENCE.filter((code) => !written.has(code)), "listed, but the engine no longer writes it: remove it from the list").toEqual([]);
    expect(Object.keys(NO_SENTENCE_ELSEWHERE).filter((code) => said.has(code)), "listed, but a sentence exists now: remove it from the list").toEqual([]);
    expect(Object.entries(NO_SENTENCE_ELSEWHERE).filter(([code, file]) => !readFileSync(join(__dirname, file), "utf8").includes(`"${code}"`)), "listed, but no longer written there: remove it from the list").toEqual([]);
    expect(TRACE_NOTES.filter((code) => !traceNotesSaid().has(code) || !written.has(code)), "a trace note the panel does not say, or no longer read: fix the list").toEqual([]);
    expect(Object.keys(QUEUE_REASONS).filter((code) => !queueReasonsSaid().has(code) || !written.has(code)), "a queue reason the run page does not say, or no longer written: fix the list").toEqual([]);
  });
});
