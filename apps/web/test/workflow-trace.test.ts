import { describe, expect, it, vi } from "vitest";
import { ApiError } from "@podosoft/podokit-api-client";
import { TRACE_LIMITS, textLength, traceWorkflow, WORKFLOW_SCHEMA, parseWorkflow, type TraceResult } from "@pdmux/core";
import english from "../src/lib/i18n/catalogs/app/en.json";
import korean from "../src/lib/i18n/catalogs/app/ko.json";
import { workflowError } from "../src/lib/workflows/wording";
import { endSentence, failureSentence, hasPremise, jsonObjectFrom, traceRequestFrom, folded, givenFromRows, nodeNameOf, branchChoices, visitTitle, type GivenRow, noteSentence, placeholderSentence, traceMarks, unfilledFirst, unfilledNotes, unfilledSentence, visitInputs, TRACE_FOLD_CHARS } from "../src/lib/workflows/trace-view";

vi.mock("$app/state", () => ({ page: { data: { locale: "en", messages: english } } }));

const posted: Array<{ path: string; body: unknown }> = [];
vi.mock("#lib/api.js", () => ({
  api: {
    post: async (path: string, body: unknown) => {
      posted.push({ path, body });
      return { trace: { visits: [], unfilled: [] } };
    },
  },
}));

const copy = english.workflows;
const at = { x: 0, y: 0 };

function traced(text: string): TraceResult {
  const parsed = parseWorkflow({
    schema: WORKFLOW_SCHEMA,
    name: "T",
    inputs: [{ key: "text", label: "Text", type: "text", default: text }, { key: "gone", label: "Gone", type: "text" }],
    nodes: [
      { id: "start", type: "trigger.manual", config: {}, position: at },
      { id: "w", type: "delay", config: { ms: 1000 }, position: at },
      { id: "tell", type: "notify", config: { title: "x", message: "{{ inputs.text }}{{ inputs.text }} {{ inputs.gone }}" }, position: at },
    ],
    edges: [{ id: "e0", from: "start", to: "w", when: "success" }, { id: "e1", from: "w", to: "tell", when: "success" }],
  });
  if (!parsed.ok) throw new Error(JSON.stringify(parsed.issues));
  // An input left out, and known to be: the one thing missing that fails a notification for certain.
  return traceWorkflow({ definition: parsed.definition, inputs: { text }, inputsNotGiven: [] });
}

describe("[TC-PDWEB-289] the outputs a person gives are checked before anything is asked", () => {
  const row = (nodeId: string, branch = "", outputText = ""): GivenRow => ({ key: 0, nodeId, branch, outputText });

  it("reads the rows as outputs and refuses a row that is not one, naming it, with no request made", () => {
    expect(givenFromRows([])).toEqual({ ok: true, given: [] });
    expect(givenFromRows([row("tests", "failure"), row("a", "", '{"x":1}')])).toEqual({
      ok: true,
      given: [{ nodeId: "tests", branch: "failure" }, { nodeId: "a", output: { x: 1 } }],
    });
    expect(givenFromRows([row("a", "failure", '{"x":1}')])).toEqual({ ok: true, given: [{ nodeId: "a", branch: "failure", output: { x: 1 } }] });
    for (const bad of [row(""), row("a"), row("a", "", "{"), row("a", "", "[1]"), row("a", "", "null"), row("a", "", "5")]) {
      expect(givenFromRows([row("ok", "failure"), bad]), JSON.stringify(bad)).toEqual({ ok: false, row: 1 });
    }
  });
});

describe("[TC-PDWEB-290] a long text is folded on whole characters", () => {
  it("never halves an emoji, counts characters not UTF-16 units, and leaves a short text whole", () => {
    expect(folded("short")).toEqual({ shown: "short", total: 5, cut: false });
    const long = `${"a".repeat(TRACE_FOLD_CHARS - 1)}😀 and more`;
    const view = folded(long);
    expect(view.cut).toBe(true);
    expect(view.total).toBe(textLength(long));
    expect(Array.from(view.shown)).toHaveLength(TRACE_FOLD_CHARS);
    expect(view.shown.endsWith("😀")).toBe(true);
    expect(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(view.shown)).toBe(false);
    const emojis = "😀".repeat(TRACE_FOLD_CHARS + 5);
    expect(Array.from(folded(emojis).shown)).toHaveLength(TRACE_FOLD_CHARS);
  });

  it("folds the text of a visit that the trace itself cut, and says how many characters there are", () => {
    const result = traced("😀".repeat(TRACE_LIMITS.fieldChars / 2 + 1));
    const message = visitInputs(result.visits.find((visit) => visit.nodeId === "tell")!, english.workflows).find((input) => input.field === "message")!;
    expect(message.truncated).toBe(true);
    expect(message.cut).toBe(true);
    expect(Array.from(message.value)).toHaveLength(TRACE_LIMITS.fieldChars);
    expect(message.value.startsWith("😀😀")).toBe(true);
    expect(message.value.endsWith("😀")).toBe(true);
    expect(Array.from(message.shown)).toHaveLength(TRACE_FOLD_CHARS);
  });
});

describe("[TC-PDWEB-291] what could not be filled in comes first, and the path marks the canvas", () => {
  it("lists unfilled templates in the order a run meets them and marks each visited node once", () => {
    const result = traced("hello");
    expect(unfilledFirst(result).map((item) => [item.nodeId, item.field])).toEqual([["tell", "message"]]);
    expect(unfilledFirst({ unfilled: [{ ...result.unfilled[0]!, visit: 5 }, { ...result.unfilled[0]!, visit: 2 }] }).map((item) => item.visit)).toEqual([2, 5]);
    const marks = traceMarks(result, copy);
    expect([...marks.keys()]).toEqual(["start", "w", "tell"]);
    expect(marks.get("start")).toEqual({ status: "succeeded", elapsed: "Worked out" });
    expect(marks.get("tell")?.status).toBe("failed");
  });

  it("[TC-PDWEB-477] does not call a value that fails the step for certain no failure, so the list and the failure card agree", () => {
    const node = (id: string, type: string, config: object) => ({ id, type, position: { x: 0, y: 0 }, config });
    const parsed = parseWorkflow({
      schema: WORKFLOW_SCHEMA, name: "Clean", inputs: [{ key: "folder", label: "Folder", type: "text" }],
      nodes: [node("start", "trigger.manual", {}), node("clean", "host.exec", { hostId: "11111111-1111-4111-8111-111111111111", command: "rm", args: ["-rf", "work/{{ inputs.folder }}"] })],
      edges: [{ id: "e0", from: "start", to: "clean", when: "success" }],
    });
    if (!parsed.ok) throw new Error(JSON.stringify(parsed));
    const result = traceWorkflow({ definition: parsed.definition, inputs: {}, inputsNotGiven: [] });
    expect(result.end).toMatchObject({ kind: "failed", nodeId: "clean" });
    const failing = result.unfilled.filter((item) => item.fails);
    expect(failing.map((item) => item.nodeId)).toEqual(["clean"]);
    for (const { trace, words } of [{ trace: english.workflows.trace, words: english.workflows }, { trace: korean.workflows.trace, words: korean.workflows }]) {
      expect(unfilledNotes(failing, words)).toEqual({ fails: trace.unfilledFails, help: null });
      // With one the trace was only not given, each kind has its own sentence; with none that fails, the note is as it was.
      expect(unfilledNotes([...failing, { fails: false }], words)).toEqual({ fails: trace.unfilledFails, help: trace.unfilledRest });
      expect(unfilledNotes([{ fails: false }, { fails: false, marked: true }], words)).toEqual({ fails: null, help: trace.unfilledNote });
      // A text for a person goes out with a dash, which its own line says.
      expect(unfilledNotes([{ fails: false, marked: true }], words)).toEqual({ fails: null, help: null });
    }
  });

  it("says where the trace ended in words", () => {
    const failed = traced("hello");
    expect(endSentence(failed, copy)).toContain("failing at tell");
    expect(endSentence({ end: { kind: "visit-cap", nodeId: null, code: null, message: "" }, visits: failed.visits }, copy)).toContain("3 steps");
  });
});

describe("[TC-PDWEB-292] the trace request is a read of the draft", () => {
  it("posts the draft and the outputs to the trace route and nothing else", async () => {
    const { workflowsApi } = await import("../src/lib/workflows/api");
    const definition = traced("x").visits.length ? ({ schema: WORKFLOW_SCHEMA, name: "T", inputs: [], nodes: [], edges: [] } as never) : (null as never);
    posted.length = 0;
    await workflowsApi.trace("w 1", { definition, fromRunId: "r1", outputs: [{ nodeId: "a", branch: "failure" }] });
    expect(posted).toEqual([{ path: "/workflows/w%201/trace", body: { definition, fromRunId: "r1", outputs: [{ nodeId: "a", branch: "failure" }] } }]);
  });
});

describe("[TC-PDWEB-293] the trace's words exist in both languages and say nothing was sent", () => {
  const keys = (value: unknown, prefix = ""): string[] =>
    typeof value === "object" && value !== null ? Object.entries(value).flatMap(([key, inner]) => keys(inner, `${prefix}${key}.`)) : [prefix];

  it("has the same keys in English and Korean, and the same {placeholders}", () => {
    expect(keys(korean.workflows.trace).sort()).toEqual(keys(english.workflows.trace).sort());
    const holes = (text: string): string[] => [...text.matchAll(/\{(\w+)\}/g)].map((match) => match[1]!).sort();
    const walk = (a: unknown, b: unknown, path: string): void => {
      if (typeof a === "string") expect(holes(b as string), path).toEqual(holes(a));
      else if (typeof a === "object" && a !== null) for (const key of Object.keys(a)) walk((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key], `${path}.${key}`);
    };
    walk(english.workflows.trace, korean.workflows.trace, "trace");
  });

  it("opens with a plain statement that nothing was sent, and keeps the easy-Korean word rules", () => {
    expect(english.workflows.trace.banner.startsWith("Nothing was sent.")).toBe(true);
    expect(korean.workflows.trace.banner).not.toBe(english.workflows.trace.banner);
    const all = JSON.stringify(korean.workflows.trace);
    for (const banned of ["\ubc18\uc601", "\ub300\uc870", "\ub864\ubc31", "\ud3f4\ubc31", "\ud504\ub85c\ubc14\uc774\ub354", "\ub04c\uc5b4\uc624\uae30 \uc694\uccad", "\uba38\uc9c0", "\uc6cc\ud06c\ud50c\ub85c\uc6b0", "\uc2a4\ud0b5", "\ud640\ub4dc"]) expect(all.includes(banned), banned).toBe(false);
    expect(/[\uac00-\ud7a3]\u00b7[\uac00-\ud7a3]/.test(all)).toBe(false);
  });
});

describe("[TC-PDWEB-296] the Korean screen shows no English sentence of the server's", () => {
  const korea = korean.workflows;
  const hangul = new RegExp(`[${String.fromCharCode(0xac00)}-${String.fromCharCode(0xd7a3)}]`);
  /** Three English words in a row: what a sentence is, and what no id, code or path is. */
  const english3 = /\b[A-Za-z]{2,}(?: [A-Za-z]{2,}){2,}\b/;

  function build(extra: Array<Record<string, unknown>>, edges: Array<Record<string, unknown>>) {
    const parsed = parseWorkflow({
      schema: WORKFLOW_SCHEMA,
      name: "N",
      nodes: [{ id: "start", type: "trigger.manual", config: {}, position: at }, ...extra],
      edges: [{ id: "e0", from: "start", to: extra[0]?.id, when: "success" }, ...edges],
    });
    if (!parsed.ok) throw new Error(JSON.stringify(parsed.issues));
    return parsed.definition;
  }

  it("words every note kind from its code, in Korean, and not from the English message", () => {
    const definition = build(
      [
        { id: "look", type: "condition", config: { left: "x", op: "matches", right: "x" }, position: at },
        { id: "yes", type: "notify", config: { title: "t" }, position: at },
        { id: "late", type: "notify", config: { title: "t" }, position: at },
      ],
      [
        { id: "e1", from: "look", to: "yes", when: "true" },
        { id: "e2", from: "look", to: "late", when: "false" },
      ],
    );
    const result = traceWorkflow({
      definition,
      given: [{ nodeId: "nope", branch: "x" }, { nodeId: "start", branch: "success" }, { nodeId: "late", branch: "failure" }, { nodeId: "yes", branch: "failure" }, { nodeId: "look", branch: "true" }],
    });
    const codes = new Set(result.notes.map((note) => note.code));
    expect(codes).toEqual(new Set(["UNKNOWN_NODE", "GIVEN_NOT_USED", "PATTERN_NOT_RUN", "NOT_REACHED"]));
    for (const note of result.notes) {
      const sentence = noteSentence(note, korea);
      expect(sentence, note.code).toMatch(hangul);
      expect(sentence, note.code).not.toContain(note.message);
      expect(sentence.replace(note.nodeId, ""), note.code).not.toMatch(english3);
      expect(noteSentence(note, copy), note.code).toContain(note.nodeId);
    }
  });

  it("words what could not be filled and why a step fails, for every code, in Korean", () => {
    const result = traced("a");
    const [item] = result.unfilled;
    expect(item?.message).toMatch(/^Nothing at /);
    for (const code of ["TEMPLATE_MISSING", "TEMPLATE_SYNTAX", "TEXT_TOO_LONG"] as const) {
      const sentence = unfilledSentence({ code }, korea);
      expect(sentence, code).toMatch(hangul);
      expect(sentence, code).not.toMatch(english3);
    }
    const failing = result.visits.find((visit) => visit.code !== null);
    expect(failing?.code).toBe("TEMPLATE_MISSING");
    expect(failing?.message).toMatch(/Nothing at /);
    for (const code of Object.keys(korea.trace.fails)) {
      const sentence = failureSentence({ code: code === "other" ? "HOST_BUSY" : code }, korea);
      expect(sentence, code).toMatch(hangul);
      expect(sentence, code).not.toMatch(english3);
    }
    expect(failureSentence({ code: "HOST_BUSY" }, korea)).toContain("HOST_BUSY");
    expect(failureSentence({ code: "TEXT_TOO_LONG" }, korea)).toContain("4084");
  });

  it("words what a trace does not read, in Korean", () => {
    const definition = build([{ id: "tell", type: "notify", config: { title: "t" }, position: at }], []);
    const input = traceWorkflow({ definition }).visits.flatMap((visit) => visit.inputs).find((item) => item.kind === "placeholder");
    expect(input?.code).toBe("TARGETS_NOT_READ");
    const sentence = placeholderSentence(input!, korea);
    expect(sentence).toMatch(hangul);
    expect(sentence).not.toContain(input!.value);
    expect(placeholderSentence({ code: "HEADERS_NOT_READ", of: "build", value: "" }, korea)).toContain("build");
  });

  it("[TC-PDWEB-556] words where a judge's choices come from in both languages, with the look by its name", () => {
    const judged = build([
      { id: "look", type: "session.look", name: "Look at the hosts", config: { pick: "pick" }, position: at }, { id: "judge", type: "agent.judge", config: { hostId: "11111111-1111-4111-8111-111111111111", prompt: "Which?", choicesFrom: "look" }, position: at },
      { id: "pick", type: "session.pick", config: { want: "shell" }, position: at },
    ], [{ id: "e1", from: "look", to: "judge", when: "unclear" }, { id: "e2", from: "judge", to: "pick", when: "decided" }]);
    const input = traceWorkflow({ definition: judged, given: [{ nodeId: "look", branch: "unclear" }] }).visits.flatMap((visit) => visit.inputs).find((item) => item.field === "choices")!;
    for (const words of [copy, korea]) {
      const sentence = placeholderSentence(input, words, (id) => nodeNameOf(judged, id, words));
      expect(sentence).toBe(words.trace.placeholderText.HOSTS_FROM_LOOK.replace("{name}", "Look at the hosts"));
      expect(sentence).not.toContain("finds: a trace");
    }
    expect(placeholderSentence(input, korea, (id) => nodeNameOf(judged, id, korea))).toMatch(hangul);
  });

  it("has a Korean and an English sentence for every code a core note, input or failure can carry", () => {
    for (const group of ["unfilledWhy", "fails", "noteText", "placeholderText"] as const) {
      expect(Object.keys(korea.trace[group]).sort(), group).toEqual(Object.keys(copy.trace[group]).sort());
    }
  });
});

describe("[TC-PDWEB-312] a person reads the step's name where the trace says a step", () => {
  const definition = parseWorkflow({
    schema: WORKFLOW_SCHEMA,
    name: "N",
    nodes: [
      { id: "start", type: "trigger.manual", config: {}, position: at },
      { id: "w", type: "delay", config: { ms: 1000 }, position: at },
      { id: "n11", type: "notify", name: "Tell the team", config: { title: "x", message: "{{ nodes.w.output.nope }}" }, position: at },
      { id: "n12", type: "notify", config: { title: "x" }, position: at },
    ],
    edges: [{ id: "e0", from: "start", to: "w", when: "success" }, { id: "e1", from: "w", to: "n11", when: "success" }, { id: "e2", from: "n11", to: "n12", when: "success" }],
  });
  if (!definition.ok) throw new Error("bad");
  const result = traceWorkflow({ definition: definition.definition });
  const nameOf = (id: string | null): string => nodeNameOf(definition.definition, id, copy);

  it("names the step as the canvas does in the end sentence, a note and a visit, and the id nowhere", () => {
    expect(nameOf("n11")).toBe("Tell the team");
    expect(nameOf("n12")).toBe("Notify");
    expect(nameOf("gone")).toBe("gone");
    const failed = { ...result, end: { kind: "failed" as const, nodeId: "n11", code: null, message: "" } };
    expect(endSentence(failed, copy, nameOf)).toBe("The trace ends with the run failing at Tell the team.");
    expect(endSentence(failed, copy, nameOf)).not.toContain("n11");
    expect(endSentence({ ...failed, end: { ...failed.end, kind: "cannot-tell" as const } }, copy, nameOf)).toContain("Tell the team");
    expect(endSentence({ ...failed, end: { ...failed.end, kind: "too-large" as const } }, copy, nameOf)).toContain("Tell the team");
    expect(noteSentence({ code: "PATTERN_NOT_RUN", nodeId: "n11" }, copy, nameOf)).toContain("Tell the team");
    expect(visitTitle({ name: null, nodeId: "n12", type: "notify" }, copy)).toBe("Notify");
    expect(visitTitle({ name: "Tell the team", nodeId: "n11", type: "notify" }, copy)).toBe("Tell the team");
  });

  it("words the two new endings and the withheld trigger in Korean without an English sentence", () => {
    const korea = korean.workflows;
    const hangul = new RegExp(`[${String.fromCharCode(0xac00)}-${String.fromCharCode(0xd7a3)}]`);
    const base = { visits: result.visits };
    for (const kind of ["too-large", "cannot-tell"] as const) {
      const sentence = endSentence({ ...base, end: { kind, nodeId: "n11", code: null, message: "Some English words in a row" } }, korea, nameOf);
      expect(sentence, kind).toMatch(hangul);
      expect(sentence, kind).not.toContain("English");
    }
    expect(noteSentence({ code: "TRIGGER_WITHHELD", nodeId: "n11" }, korea, nameOf)).toMatch(hangul);
    expect(korea.trace.noteText.PATTERN_NOT_RUN).not.toContain("\uAC70\uC9D3");
    expect(english.workflows.trace.noteText.PATTERN_NOT_RUN).not.toContain("false if there is none");
  });
});

describe("[TC-PDWEB-313] the ways a step can end are the ones the canvas names", () => {
  const parsedFlow = parseWorkflow({
    schema: WORKFLOW_SCHEMA,
    name: "N",
    nodes: [
      { id: "start", type: "trigger.manual", config: {}, position: at },
      { id: "look", type: "condition", config: { left: "a", op: "eq", right: "a" }, position: at },
      { id: "yes", type: "notify", config: { title: "x" }, position: at },
      { id: "no", type: "notify", config: { title: "y" }, position: at },
    ],
    edges: [
      { id: "e1", from: "start", to: "look", when: "success" },
      { id: "e2", from: "look", to: "yes", when: "true" },
      { id: "e3", from: "look", to: "no", when: "false" },
    ],
  });
  if (!parsedFlow.ok) throw new Error("bad");

  it("lists each branch that leaves the step and a failure, with their labels, once", () => {
    const choices = branchChoices(parsedFlow.definition, "look", copy, "en");
    expect(choices.map((choice) => choice.value)).toEqual(["true", "false", "failure"]);
    expect(choices.every((choice) => choice.label !== "")).toBe(true);
    expect(branchChoices(parsedFlow.definition, "yes", copy, "en").map((choice) => choice.value)).toEqual(["failure"]);
    expect(branchChoices(parsedFlow.definition, "start", copy, "en").map((choice) => choice.value)).toEqual(["success", "failure"]);
  });
});

describe("[TC-PDWEB-314] the Korean hint names a version with the catalogue's word", () => {
  it("says version, not a figurative word, and the outputs hint no longer asks for ids", () => {
    const flat = (value: unknown): string => JSON.stringify(value);
    expect(korean.workflows.trace.pickHint).toContain("\uBC84\uC804");
    expect(/(^|[^\uAC00-\uD7A3])\uD310([^\uAC00-\uD7A3]|$)/.test(korean.workflows.trace.pickHint)).toBe(false);
    for (const lang of [english, korean]) {
      expect(flat(lang.workflows.trace.pickHint)).not.toMatch(/\bid\b|\uC544\uC774\uB514/);
      expect(flat(lang.workflows.trace.outputsHint)).not.toContain("nodeId");
    }
  });
});

describe("[TC-PDWEB-322] the trigger and the inputs are given by hand, checked, and bounded before anything is sent", () => {
  const definition = parseWorkflow({ schema: WORKFLOW_SCHEMA, name: "T", nodes: [{ id: "start", type: "trigger.manual", config: {}, position: at }], edges: [] });
  if (!definition.ok) throw new Error("fixture");
  const parts = (change: Partial<Parameters<typeof traceRequestFrom>[0]>) => ({ definition: definition.definition, runId: "none", rows: [], triggerText: "", inputsText: "", ...change });

  it("sends the trigger and the inputs as typed, and leaves them out when empty", () => {
    expect(traceRequestFrom(parts({}))).toMatchObject({ ok: true, request: { outputs: [] } });
    const sent = traceRequestFrom(parts({ triggerText: '{"body":{"ref":"main"}}', inputsText: '{"target":"web"}', runId: "run-1" }));
    expect(sent).toMatchObject({ ok: true, request: { trigger: { body: { ref: "main" } }, inputs: { target: "web" }, fromRunId: "run-1" } });
    expect(traceRequestFrom(parts({})).ok && "trigger" in (traceRequestFrom(parts({})) as { request: object }).request).toBe(false);
  });

  it("names which field is bad, and refuses what the server would refuse, with the same walk", () => {
    expect(traceRequestFrom(parts({ triggerText: "[1]" }))).toEqual({ ok: false, why: "trigger" });
    expect(traceRequestFrom(parts({ inputsText: "{not json" }))).toEqual({ ok: false, why: "inputs" });
    expect(traceRequestFrom(parts({ rows: [{ key: 0, nodeId: "", branch: "", outputText: "" }] }))).toEqual({ ok: false, why: "outputs" });
    expect(jsonObjectFrom("  ")).toEqual({ ok: true, value: undefined });
    expect(traceRequestFrom(parts({ inputsText: `{"a":${"[".repeat(40)}${"]".repeat(40)}}` }))).toEqual({ ok: false, why: "size" });
    expect(traceRequestFrom(parts({ inputsText: JSON.stringify({ a: "x".repeat(300_000) }) }))).toEqual({ ok: false, why: "size" });
  });

  it("words each of them in both languages", () => {
    for (const language of [english.workflows, korean.workflows]) {
      for (const key of ["triggerLabel", "triggerHint", "triggerBad", "inputsLabel", "inputsHint", "inputsBad", "sizeBad", "premise"] as const) expect(language.trace[key], key).not.toBe("");
    }
  });
});

describe("[TC-PDWEB-323] a trace that assumed a step says so once, and never ends with a bare success", () => {
  const flow = (edges: Array<Record<string, unknown>>) => {
    const parsed = parseWorkflow({
      schema: WORKFLOW_SCHEMA,
      name: "A",
      nodes: [
        { id: "start", type: "trigger.manual", config: {}, position: at },
        { id: "ask", type: "approval", config: { title: "Go?", options: [{ id: "go", label: "Go" }, { id: "stop", label: "Stop" }] }, position: at },
        { id: "after", type: "notify", config: { title: "t" }, position: at },
      ],
      edges: [{ id: "e0", from: "start", to: "ask", when: "success" }, ...edges],
    });
    if (!parsed.ok) throw new Error(JSON.stringify(parsed.issues));
    return parsed.definition;
  };

  it("says 'cannot tell' at an approval nobody answered, in both languages, naming the step", () => {
    const result = traceWorkflow({ definition: flow([{ id: "e1", from: "ask", to: "after", when: "go" }]) });
    expect(result.end).toMatchObject({ kind: "cannot-tell", nodeId: "ask" });
    expect(endSentence(result, copy, () => "Go?")).toContain("Go?");
    expect(endSentence(result, copy, () => "Go?")).toContain("chooses which way");
    expect(endSentence(result, korean.workflows, () => "Go?")).toBe(korean.workflows.trace.end["cannot-tell"].replace("{node}", "Go?"));
    expect(hasPremise(result)).toBe(true);
  });

  it("says 'if every step ends the ordinary way' where a step was assumed, and a plain success where none was", () => {
    const assumed = traceWorkflow({ definition: flow([{ id: "e1", from: "ask", to: "after", when: "success" }]) });
    expect(assumed.end.kind).toBe("succeeded");
    expect(endSentence(assumed, copy)).toBe(copy.trace.end["succeeded-if"]);
    expect(endSentence(assumed, korean.workflows)).toBe(korean.workflows.trace.end["succeeded-if"]);
    const plain = traceWorkflow({ definition: flow([{ id: "e1", from: "ask", to: "after", when: "success" }]), given: [{ nodeId: "ask", branch: "go" }, { nodeId: "after", output: { sent: true } }] });
    expect(hasPremise(plain)).toBe(false);
    expect(endSentence(plain, copy)).toBe(copy.trace.end.succeeded);
  });
});

describe("[TC-PDWEB-324] the Korean names the feature one way, the title's", () => {
  it("uses the title in every sentence of the trace block and never the other word", () => {
    const title = korean.workflows.trace.title;
    expect(title).toBe(korean.workflows.trace.open);
    const strings: string[] = [];
    const walk = (value: unknown): void => {
      if (typeof value === "string") strings.push(value);
      else if (value && typeof value === "object") Object.values(value).forEach(walk);
    };
    walk(korean.workflows.trace);
    const other = String.fromCharCode(0xcd94, 0xc801);
    expect(strings.filter((text) => text.includes(other))).toEqual([]);
    expect(strings.some((text) => text.includes(title))).toBe(true);
  });
});

describe("[TC-PDWEB-329] a request the server refused for its size says so in a sentence, with no code beside it", () => {
  it("says the size limits in both languages for a 413 and shows no code", () => {
    const refused = new ApiError("PAYLOAD_TOO_LARGE", "A trace's request is at most 262144 bytes", 413);
    for (const language of [english, korean]) {
      const sentence = workflowError(refused, language.workflows);
      expect(sentence).toBe(language.workflows.trace.sizeBad);
      expect(sentence).not.toBe(language.workflows.errors.generic);
      expect(sentence).not.toContain("PAYLOAD_TOO_LARGE");
      expect(sentence).not.toContain("413");
    }
  });
});
