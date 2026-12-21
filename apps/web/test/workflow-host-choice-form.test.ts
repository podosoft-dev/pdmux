import { LOOK_CLOSE_PCT, LOOK_UNCLEAR, parseWorkflow, REPEAT_TYPE, WORKFLOW_SCHEMA, type WorkflowDefinition, type WorkflowEdge, type WorkflowNode } from "@pdmux/core";
import { describe, expect, it } from "vitest";
import english from "../src/lib/i18n/catalogs/app/en.json";
import korean from "../src/lib/i18n/catalogs/app/ko.json";
import { WorkflowEditor } from "../src/lib/workflows/editor-state.svelte";
import { addNode, defaultConfig, insertBetween, replaceNode } from "../src/lib/workflows/graph";
import { askAboutAnswers, askAboutHosts, hangingLines, hostSources, lookChoices, looksWithoutProgram, pickChoices, unclearCounted, unclearWith, withHostSource } from "../src/lib/workflows/host-choice-form";
import { configWith, edgeConditionLabel, nodeFields, nodeSummary } from "../src/lib/workflows/node-form";
import { WITHHELD_FROM_TEAM } from "../src/lib/workflows/share-access";

/** The editor's part of a run that chooses its host: what may be named, what is kept, and the lines of a judge that changes over. */

const at = { x: 0, y: 0 };
const HOST = "11111111-1111-4111-8111-111111111111";
const node = (id: string, type: string, config: Record<string, unknown> = {}): WorkflowNode => ({ id, type, config, position: at });
const line = (from: string, to: string, when = "success", more: Partial<WorkflowEdge> = {}): WorkflowEdge => ({ id: `${from}-${to}-${when}`, from, to, when, ...more });
const graph = (nodes: WorkflowNode[], edges: WorkflowEdge[]): WorkflowDefinition => ({ schema: WORKFLOW_SCHEMA, name: "t", inputs: [], nodes, edges });
const answers = [{ id: "yes", label: "Go", description: "Fine" }, { id: "no", label: "Wait", description: "Not fine" }, { id: "late", description: "Too late" }];

/** start -> look -> (unclear) judge -> pick -> release, and a pick of its own beside it. */
function chosen(judge: Record<string, unknown> = { hostId: HOST, prompt: "Which one?", choicesFrom: "look" }): WorkflowDefinition {
  return graph(
    [node("start", "trigger.manual"), node("early", "session.pick", { want: "shell" }), node("look", "session.look", { pick: "pick" }), node("judge", "agent.judge", judge), node("pick", "session.pick", { want: "shell", program: "claude" }), node("release", "lease.release", { session: "pick" }), node("other", "session.pick", { want: "shell" })],
    [line("start", "early"), line("start", "other"), line("early", "look"), line("look", "judge", "unclear"), line("look", "pick", "clear"), line("look", "pick", "none"), line("judge", "pick", "decided"), line("judge", "pick", "failure"), line("pick", "release")],
  );
}

describe("[TC-PDWEB-549] which step a look and a judge may name", () => {
  it("a look may name the picks after it; one before it and one no line leads to stand last, each with its reason", () => {
    expect(pickChoices(chosen(), "look")).toEqual([{ id: "pick", refusal: null }, { id: "early", refusal: "before" }, { id: "other", refusal: "apart" }]);
    // The same rule as the save's: what may be chosen parses, what may not is refused.
    const named = (pick: string) => parseWorkflow(replaceNode(chosen(), "look", node("look", "session.look", { pick })));
    expect(named("pick").ok).toBe(true);
    for (const pick of ["early", "other"]) expect(named(pick)).toMatchObject({ ok: false, issues: [{ code: "LOOK_PICK_INVALID" }] });
  });

  it("a judge may name the looks before it, and not one after it or beside it", () => {
    const base = chosen();
    const wide = { ...base, nodes: [...base.nodes, node("later", "session.look", { pick: "last" }), node("last", "session.pick", { want: "shell" }), node("beside", "session.look", { pick: "last" })], edges: [...base.edges, line("release", "later"), line("later", "last", "clear"), line("start", "beside"), line("beside", "last", "clear")] };
    expect(lookChoices(wide, "judge")).toEqual([{ id: "look", refusal: null }, { id: "later", refusal: "after" }, { id: "beside", refusal: "apart" }]);
    const from = (choicesFrom: string) => parseWorkflow(replaceNode(wide, "judge", node("judge", "agent.judge", { hostId: HOST, prompt: "Which one?", choicesFrom })));
    expect(from("look").ok).toBe(true);
    for (const look of ["later", "beside"]) expect(from(look)).toMatchObject({ ok: false, issues: [{ code: "JUDGE_CHOICES_FROM_INVALID" }] });
  });

  it("a look that is put in before a pick looks for that one, and one with no pick after it names none", () => {
    const base = graph([node("start", "trigger.manual"), node("ask", "host.exec", { hostId: HOST, command: "true" }), node("pick", "session.pick", { want: "shell" }), node("second", "session.pick", { want: "shell" })], [line("start", "ask"), line("ask", "pick"), line("pick", "second")]);
    const inserted = insertBetween(base, "start-ask-success", "session.look")!;
    expect(inserted.definition.nodes.find((one) => one.id === inserted.id)?.config).toEqual({ pick: "pick" });
    // Its own line goes on by the first of its branches.
    expect(inserted.definition.edges.find((edge) => edge.from === inserted.id)).toMatchObject({ to: "ask", when: "clear" });
    const last = addNode(base, "session.look", { position: at, after: "second" });
    expect(last.definition.nodes.find((one) => one.id === last.id)?.config).toEqual({});
  });
});

describe("[TC-PDWEB-549] what counts as not clear", () => {
  it("nothing written is every reason, an empty list none, and both are kept as they are", () => {
    expect(unclearCounted({})).toEqual([...LOOK_UNCLEAR]);
    expect(unclearCounted({ unclearWhen: [] })).toEqual([]);
    expect(unclearCounted({ unclearWhen: ["busy", "unknown"] })).toEqual(["unknown", "busy"]);
    // One after another switched off: the last one leaves an empty list, not nothing.
    let config: Record<string, unknown> = { pick: "pick" };
    for (const reason of LOOK_UNCLEAR) config = configWith("session.look", config, "unclearWhen", unclearWith(config, reason, false));
    expect(config).toEqual({ pick: "pick", unclearWhen: [] });
    const saved = parseWorkflow(replaceNode(chosen(), "look", node("look", "session.look", config)));
    expect(saved.ok && saved.definition.nodes.find((one) => one.id === "look")?.config).toEqual({ pick: "pick", unclearWhen: [] });
    // And all of them again is nothing written.
    for (const reason of LOOK_UNCLEAR) config = configWith("session.look", config, "unclearWhen", unclearWith(config, reason, true));
    expect(config).toEqual({ pick: "pick" });
  });

  it("how near is close is asked only while close counts, after what counts", () => {
    const names = (config: Record<string, unknown>) => nodeFields("session.look", config).map((spec) => [spec.name, spec.widget]);
    expect(names({})).toEqual([["pick", "pick"], ["unclearWhen", "unclearWhen"], ["closePct", "number"]]);
    expect(names({ unclearWhen: ["busy"] })).toEqual([["pick", "pick"], ["unclearWhen", "unclearWhen"]]);
    expect(configWith("session.look", { pick: "pick", closePct: 5 }, "unclearWhen", ["busy"])).toEqual({ pick: "pick", unclearWhen: ["busy"] });
    for (const catalog of [english, korean]) expect(catalog.workflows.typeFieldRules["session.look"].closePct).toContain(String(LOOK_CLOSE_PCT.default));
  });

  it("a pick that names no program makes every look unclear, as long as an unknown value counts", () => {
    expect(looksWithoutProgram(chosen(), { pick: "other" })).toBe(true);
    expect(looksWithoutProgram(chosen(), { pick: "pick" })).toBe(false);
    expect(looksWithoutProgram(chosen(), { pick: "other", unclearWhen: ["busy"] })).toBe(false);
    expect(looksWithoutProgram(chosen(), {})).toBe(false);
  });
});

describe("[TC-PDWEB-549] the words of the branches", () => {
  for (const [lang, catalog] of [["en", english], ["ko", korean]] as const) {
    it(`a look's branches do not read like a claim's, also where a repeat group passes them on (${lang})`, () => {
      const copy = catalog.workflows as unknown as Parameters<typeof edgeConditionLabel>[2];
      const look = node("look", "session.look", { pick: "pick" });
      const own = copy.typeConditions["session.look"];
      for (const when of ["clear", "unclear", "none"] as const) {
        expect(edgeConditionLabel(look, when, copy, lang)).toBe(own[when]);
        const group = node("again", REPEAT_TYPE, { max: 3 });
        const inside = graph([group, { ...look, group: "again" }], []);
        expect(edgeConditionLabel(group, when, copy, lang, inside)).toBe(own[when]);
      }
      // A claim keeps the shared words, inside a group too.
      const claim = { ...node("claim", "claim.check", {}), group: "again" };
      expect(edgeConditionLabel(claim, "clear", copy, lang)).toBe(copy.conditions.clear);
      expect(edgeConditionLabel(node("again", REPEAT_TYPE, { max: 3 }), "clear", copy, lang, graph([claim], []))).toBe(copy.conditions.clear);
      expect(new Set([own.clear, copy.conditions.clear, own.none, copy.conditions.none]).size).toBe(4);
      expect(nodeSummary(look, copy, lang)).toBe("pick");
    });
  }
});

describe("[TC-PDWEB-549] a judge that changes over to the hosts of a look, and back", () => {
  /** A judge with answers of its own; `lines` are the ones that leave it. */
  const asked = (lines: WorkflowEdge[]): WorkflowDefinition => {
    const base = chosen({ hostId: HOST, choices: answers, votes: 3, undecided: "no", prompt: "Ready?" });
    return { ...base, edges: [...base.edges.filter((edge) => edge.from !== "judge"), ...lines] };
  };
  const leaving = (definition: WorkflowDefinition) => definition.edges.filter((edge) => edge.from === "judge").map((edge) => [edge.to, edge.when, ...(edge.main ? ["main"] : [])]);
  const config = (definition: WorkflowDefinition) => definition.nodes.find((one) => one.id === "judge")!.config;
  const fresh = defaultConfig("agent.judge");

  it("drops what it was asked, and the lines to one step become the one line of its only branch", () => {
    const before = asked([line("judge", "pick", "yes"), line("judge", "pick", "no", { main: true }), line("judge", "pick", "late"), line("judge", "pick", "failure")]);
    const { definition, aside } = askAboutHosts(before, "judge", "look")!;
    expect(config(definition)).toEqual({ hostId: HOST, prompt: "Ready?", choicesFrom: "look" });
    expect(leaving(definition)).toEqual([["pick", "decided", "main"], ["pick", "failure"]]);
    expect(parseWorkflow(definition).ok).toBe(true);
    expect(hangingLines(definition, definition.nodes.find((one) => one.id === "judge")!, aside, "en")).toEqual([]);
    // Back again: the workflow is the one that was open, down to the order, so there is nothing to save.
    expect(JSON.stringify(askAboutAnswers(definition, "judge", aside, fresh))).toBe(JSON.stringify(before));
  });

  it("a line that leads elsewhere stays and is named by the answer it hung on; the save refuses it", () => {
    const before = asked([line("judge", "release", "no"), line("judge", "pick", "yes"), line("judge", "other", "late")]);
    const { definition, aside } = askAboutHosts(before, "judge", "look")!;
    // The first answer's line, whichever order the lines were drawn in.
    expect(leaving(definition)).toEqual([["release", "no"], ["pick", "decided"], ["other", "late"]]);
    const judge = definition.nodes.find((one) => one.id === "judge")!;
    expect(hangingLines(definition, judge, aside, "en")).toEqual([{ id: "judge-release-no", to: "release", when: "Wait" }, { id: "judge-other-late", to: "other", when: "late" }]);
    const parsed = parseWorkflow(definition);
    expect(parsed.ok ? [] : parsed.issues.map((issue) => [issue.code, issue.edgeId, issue.nodeId])).toEqual([["EDGE_BAD_CONDITION", "judge-release-no", "judge"], ["EDGE_BAD_CONDITION", "judge-other-late", "judge"]]);
    expect(JSON.stringify(askAboutAnswers(definition, "judge", aside, fresh))).toBe(JSON.stringify(before));
  });

  it("[TC-PDWEB-569] carries every destination of one answer and names the lines of other answers", () => {
    const before = asked([line("judge", "pick", "yes"), line("judge", "release", "yes", { main: true }), line("judge", "other", "no"), line("judge", "pick", "no")]);
    const { definition, aside } = askAboutHosts(before, "judge", "look")!;
    expect(leaving(definition)).toEqual([["pick", "decided"], ["release", "decided", "main"], ["other", "no"]]);
    const judge = definition.nodes.find((one) => one.id === "judge")!;
    expect(hangingLines(definition, judge, aside, "en")).toEqual([{ id: "judge-other-no", to: "other", when: "Wait" }]);
    expect(askAboutAnswers(definition, "judge", aside, fresh)).toEqual(before);
  });

  it("changing back leaves alone what a person did to the lines meanwhile", () => {
    const before = asked([line("judge", "pick", "yes"), line("judge", "pick", "no"), line("judge", "release", "late")]);
    const { definition, aside } = askAboutHosts(before, "judge", "look")!;
    const meanwhile = { ...definition, edges: definition.edges.filter((edge) => edge.id !== "judge-release-late").map((edge) => (edge.id === "judge-pick-yes" ? { ...edge, to: "other" } : edge)) };
    expect(leaving(askAboutAnswers(meanwhile, "judge", aside, fresh))).toEqual([["other", "yes"], ["pick", "no"]]);
    // A step that has been deleted gets no line back.
    const gone = { ...definition, nodes: definition.nodes.filter((one) => one.id !== "pick"), edges: definition.edges.filter((edge) => edge.to !== "pick" && edge.from !== "pick") };
    expect(leaving(askAboutAnswers(gone, "judge", aside, fresh))).toEqual([["release", "late"]]);
  });

  it("a judge that was saved with a look gets a new judge's answers, and its line goes by the first of them", () => {
    const back = askAboutAnswers(chosen(), "judge", null, fresh);
    expect(config(back)).toEqual({ hostId: HOST, prompt: "Which one?", choices: fresh.choices });
    expect(leaving(back)).toEqual([["pick", "yes"], ["pick", "failure"]]);
  });

  it("an answer that was called like the only branch keeps its line", () => {
    const before = asked([line("judge", "pick", "decided"), line("judge", "pick", "no")]);
    const named = replaceNode(before, "judge", node("judge", "agent.judge", { hostId: HOST, prompt: "Ready?", choices: [{ id: "no", description: "No" }, { id: "decided", description: "Yes" }] }));
    const { definition, aside } = askAboutHosts(named, "judge", "look")!;
    expect(leaving(definition)).toEqual([["pick", "decided"]]);
    expect(JSON.stringify(askAboutAnswers(definition, "judge", aside, fresh))).toBe(JSON.stringify(named));
  });

  it("where only the step can be sent, its lines stay as they are", () => {
    const before = asked([line("judge", "pick", "yes"), line("judge", "pick", "no")]);
    const changed = askAboutHosts(before, "judge", "look", false)!;
    expect(changed.definition.edges).toEqual(before.edges);
    expect(askAboutAnswers(changed.definition, "judge", changed.aside, fresh, false).edges).toEqual(before.edges);
  });

  it("what was put aside is forgotten with a save", () => {
    const editor = new WorkflowEditor(asked([line("judge", "pick", "yes")]));
    const { definition, aside } = askAboutHosts(editor.draft, "judge", "look")!;
    editor.answersAside.set("judge", aside);
    editor.apply(definition);
    expect(editor.dirty).toBe(true);
    editor.commit(editor.draft);
    expect(editor.answersAside.size).toBe(0);
  });

  it("the form asks first what it chooses between, and hides the answers, the votes and the split of a judge about hosts", () => {
    const names = (value: Record<string, unknown>) => nodeFields("agent.judge", value).map((spec) => spec.name);
    expect(names({ choices: answers, votes: 3 }).slice(0, 7)).toEqual(["session", "hostId", "prompt", "choicesFrom", "choices", "votes", "undecided"]);
    expect(names({ choicesFrom: "look" })).not.toEqual(expect.arrayContaining(["choices"]));
    for (const hidden of ["choices", "votes", "undecided"]) expect(names({ choicesFrom: "look" })).not.toContain(hidden);
    // Written beside each other by an import, the save refuses them: what is to go stays in sight.
    expect(names({ choicesFrom: "look", votes: 3 })).toContain("votes");
    // A change of something else leaves them there to be read; a look chosen here takes them away.
    const brought = { choicesFrom: "look", choices: answers, votes: 3, undecided: "no" };
    expect(configWith("agent.judge", brought, "prompt", "Which?")).toEqual({ ...brought, prompt: "Which?" });
    expect(names(configWith("agent.judge", brought, "choices", []))).not.toContain("choices");
    expect(configWith("agent.judge", brought, "choicesFrom", "look2")).toEqual({ choicesFrom: "look2" });
  });
});

describe("[TC-PDWEB-549] hosts to try first", () => {
  it("offers what the steps before the pick say about a host, and nothing of the steps after it", () => {
    const base = chosen();
    const wide = { ...base, nodes: [...base.nodes, node("score", "host.exec", { hostId: HOST, command: "sh" }), node("after", "host.exec", { hostId: HOST, command: "sh" })], edges: [...base.edges, line("early", "score"), line("score", "look"), line("release", "after")] };
    expect(hostSources(wide, "pick")).toEqual([
      { id: "judge", kind: "chosen", value: "{{ nodes.judge.output.hostId }}" },
      { id: "score", kind: "printed", value: "{{ nodes.score.output.stdout }}" },
    ]);
    // A judge with answers of its own says nothing about a host.
    expect(hostSources(chosen({ hostId: HOST, prompt: "Ready?", choices: answers }), "pick")).toEqual([]);
    for (const source of hostSources(wide, "pick")) expect(parseWorkflow(replaceNode(wide, "pick", node("pick", "session.pick", { want: "shell", program: "claude", prefer: source.value }))).ok, source.id).toBe(true);
  });

  it("adds one on a line of its own, once", () => {
    const source = { id: "judge", kind: "chosen", value: "{{ nodes.judge.output.hostId }}" } as const;
    expect(withHostSource(undefined, source)).toBe(source.value);
    expect(withHostSource("builder-1 \n", source)).toBe(`builder-1\n${source.value}`);
    expect(withHostSource(`${source.value}, builder-1`, source)).toBe(`${source.value}, builder-1`);
  });

  it("is withheld from a team's reader, like the hosts of a step", () => {
    expect(WITHHELD_FROM_TEAM).toContain("prefer");
  });
});
