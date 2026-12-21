/** What a run's page says of the host it chose: what a look saw, what a judge answered, and who decided. */
import { LOOK_UNCLEAR, type WorkflowDefinition, type WorkflowNode } from "@pdmux/core";
import { describe, expect, it } from "vitest";
import english from "../src/lib/i18n/catalogs/app/en.json";
import korean from "../src/lib/i18n/catalogs/app/ko.json";
import { earlierAttempts, judgeFailure } from "../src/lib/workflows/judge-attempts";
import { hostAnswers, judgeHostSaid, judgeHostView } from "../src/lib/workflows/judge-host";
import { lookView } from "../src/lib/workflows/look-view";
import { hostChooser, pickPrefer } from "../src/lib/workflows/pick-chooser";

type Raw = Record<string, unknown>;
const en = english as never;
const copy = english.workflows.runView;
const at = "2026-12-16T00:01:30.000Z";
const row = (nodeId: string, nodeType: string, output: Raw | null, over: Raw = {}) => ({ nodeId, nodeType, status: "succeeded", branch: null, code: null, pass: 0, output, createdAt: at, firstStartedAt: null, startedAt: at, ...over }) as never;
const host = (hostLabel: string, over: Raw = {}): Raw => ({ hostId: `id-${hostLabel}`, hostLabel, tags: [], freeSessions: 1, account: null, usage: null, load1: null, cores: null, cpuPct: null, memPct: null, blocked: null, ...over });
const usage = (over: Raw = {}): Raw => ({ remainingPct: 50, window: "session", measuredAt: "2026-12-16T00:01:00.000Z", stale: false, ...over });
const node = (id: string, type: string, config: Raw, over: Raw = {}): WorkflowNode => ({ id, type, config, position: { x: 0, y: 0 }, ...over });

const look = (branch: string | null, output: Raw | null, { config = {}, pick = { program: "claude" }, words = en }: { config?: Raw; pick?: Raw; words?: never } = {}) =>
  lookView(row("look", "session.look", output, { branch }), node("look", "session.look", { pick: "pick", ...config }), { nodes: [node("pick", "session.pick", pick)] }, words, "en");
const two = [host("a", { usage: usage() }), host("b")];

describe("[TC-PDWEB-549] what a look says of itself", () => {
  it("[TC-PDWEB-549] says that it was clear, and tells one host, nothing counted and a first host that is ahead apart", () => {
    expect(look("clear", { hosts: two, count: 2, unclear: [] })!.lead).toBe(copy.look.clear);
    expect(look("clear", { hosts: [host("a")], count: 1, unclear: [] })!.lead).toBe(copy.look.only);
    expect(look("clear", { hosts: two, count: 2, unclear: [] }, { config: { unclearWhen: [] } })!.lead).toBe(copy.look.notAsked);
    expect(look("none", { hosts: [], count: 0, unclear: [] })).toMatchObject({ lead: copy.look.none, title: null, hosts: [], reasons: [] });
  });

  it("[TC-PDWEB-549] has words for every reason there is, and for one it does not know", () => {
    const why = (reason: string, first: Raw, over = {}) => look("unclear", { hosts: [first, host("b")], count: 2, unclear: [reason] }, over)!.reasons;
    expect(why("unknown", host("a"))).toEqual([copy.look.reasons.unknown]);
    expect(why("unknown", host("a", { usage: usage({ stale: true }) }))).toEqual(["What the first host's account has left had been measured more than 2 hours before."]);
    expect(why("unknown", host("a"), { pick: {} })).toEqual([copy.look.reasons.noProgram]);
    expect(why("close", host("a"))).toEqual(["The next account has about as much left: the two are within 10 percentage points."]);
    expect(why("close", host("a"), { config: { closePct: 0 } })[0]).toContain("within 0 percentage");
    expect(why("asleep", host("a"))).toEqual([copy.pick.unknownReason]);
    for (const reason of LOOK_UNCLEAR) expect(why(reason, host("a")), reason).not.toEqual([copy.pick.unknownReason]);
    expect(look("unclear", { hosts: two, count: 2, unclear: [...LOOK_UNCLEAR] })!.lead).toBe(copy.look.unclearWhy);
    expect(look("unclear", { hosts: two, count: 2, unclear: [...LOOK_UNCLEAR] }, { words: korean as never })!.lead).toBe(korean.workflows.runView.look.unclearWhy);
  });

  it("[TC-PDWEB-549] leaves out every number a host does not report, and never writes 0 for it", () => {
    const [first] = look("clear", { hosts: [host("a")], count: 1, unclear: [] })!.hosts;
    expect(first).toEqual({ name: "a", blocked: null, facts: [{ key: "sessions", label: copy.look.sessions, value: "1" }, { key: "left", label: copy.pick.left, value: copy.pick.notMeasured }] });
    const [full] = look("clear", { hosts: [host("a", { load1: 0, cores: 4, cpuPct: 0, memPct: 99.5, tags: ["x", 3, "y"], blocked: "asleep", usage: usage({ stale: true }) })], count: 1 })!.hosts;
    expect(full!.facts.map((fact) => [fact.key, fact.value])).toEqual([["sessions", "1"], ["left", "50% of its 5h limit"], ["load", "0.0 on 4 cores"], ["cpu", "0%"], ["memory", "100%"], ["tags", "x, y"]]);
    expect(full!.facts[1]!.note).toBe("measured 00:01:00, more than 2 hours before this look");
    expect(full!.blocked).toBe(copy.look.blockedOther);
  });

  it("[TC-PDWEB-549] counts the hosts that are not listed too, and says what it says only once", () => {
    const view = look("unclear", { hosts: two, count: 9, hostsMore: 7, unclear: ["close"] })!;
    expect(view.title).toContain("9");
    expect(view.more).toBe("and 7 more");
    expect([...view.said].sort()).toEqual(["count", "hosts", "hostsMore", "unclear"]);
  });

  it("[TC-PDWEB-549] claims nothing about hosts it is not given, and nothing at all of another step or before it looked", () => {
    const withheld = look("unclear", { unclear: ["close"], count: 9, hostsMore: 7 })!;
    expect(withheld).toMatchObject({ title: null, hosts: [], more: null });
    expect([...withheld.said].sort()).toEqual(["count", "hostsMore", "unclear"]);
    expect(look(null, {})).toMatchObject({ lead: null, title: null });
    expect(look("clear", null)).toBeNull();
    expect(lookView(row("x", "session.pick", { hosts: two }), null, null, en, "en")).toBeNull();
  });
});

const offered = [{ hostId: "id-a", hostLabel: "a 🚢" }, { hostId: "id-b", hostLabel: "b" }];
const judged = (over: Raw = {}): Raw => ({ hostId: "id-a", hostLabel: "a 🚢", reason: "Most left", asked: true, offered, costUsd: 0.04, ...over });

describe("[TC-PDWEB-549] what a judge of hosts says of itself", () => {
  it("[TC-PDWEB-549] names the host, the reason and what it could choose from; with one host, that nobody was asked", () => {
    expect(judgeHostView(row("j", "agent.judge", judged({ offeredMore: 3 })), en)).toEqual({ host: "a 🚢", reason: "Most left", alone: false, offered: ["a 🚢", "b"], more: "and 3 more" });
    expect(judgeHostView(row("j", "agent.judge", judged({ asked: false, reason: "" })), en)).toMatchObject({ alone: true, reason: "" });
  });

  it("[TC-PDWEB-549] a judge with answers of its own, and a reader who is not given the hosts, see nothing of it", () => {
    expect(judgeHostView(row("j", "agent.judge", { choice: "ready", reason: "Fine" }), en)).toBeNull();
    expect(judgeHostSaid(row("j", "agent.judge", { choice: "ready", reason: "Fine" })).has("reason")).toBe(false);
    expect(judgeHostView(row("j", "agent.judge", { asked: true, costUsd: 0.04 }), en)).toBeNull();
    expect([...judgeHostSaid(row("j", "agent.judge", judged()))].sort()).toEqual(["asked", "hostLabel", "offered", "offeredMore", "reason"]);
  });

  it("[TC-PDWEB-549] an answer that was not used is called by the host it names, each try by its own hosts", () => {
    const names = hostAnswers({ offered }, en)!;
    const failure = (choice: string) => ({ answer: { choice, reason: "Why" } });
    expect(judgeFailure(failure("id-b"), "JUDGE_NO_ANSWER", null, copy.judge as never, names)!.answer).toEqual({ choice: "b", reason: "Why", named: true });
    expect(names("id-of-another")).toBe(copy.judgeHost.notOffered);
    expect(hostAnswers({ choice: "ready" }, en)).toBeNull();
    const tries = earlierAttempts({ previousAttempts: [{ at, code: "JUDGE_NO_ANSWER", failure: failure("id-z"), offered: [{ hostId: "id-z", hostLabel: "z" }] }, { at, code: "JUDGE_NO_ANSWER", failure: failure("ready") }] }, copy.judge as never, {}, "", "en", undefined, (output) => hostAnswers(output, en));
    expect(tries.map((one) => one.failure!.answer!.choice)).toEqual(["z", "ready"]);
  });
});

const prefer = (used: string[], ignored: Raw[] = [], over: Raw = {}): Raw => ({ used: used.map((label) => ({ hostId: `id-${label}`, hostLabel: label })), ignored, ...over });
/** Who chose, of a run whose steps before the pick are `sources`. */
function chooser(wish: string | undefined, output: Raw | null, sources: Array<{ node: WorkflowNode; step?: Raw }>, over: Raw = {}): string | null {
  const pick = node("pick", "session.pick", wish === undefined ? {} : { prefer: wish });
  const definition = { nodes: [...sources.map((one) => one.node), pick] } as unknown as WorkflowDefinition;
  const steps = sources.flatMap((one) => (one.step ? [row(one.node.id, one.node.type, (one.step.output ?? null) as Raw | null, one.step)] : []));
  return hostChooser(row("pick", "session.pick", output, over), pick, { definition, steps }, en);
}
const took = (label: string, over: Raw = {}): Raw => ({ hostId: `id-${label}`, hostLabel: label, ...over });
const script = node("score", "host.exec", {}, { name: "Score" });
const judge = node("ask", "agent.judge", { choicesFrom: "look" }, { name: "Ask" });
const SCORE = "{{ nodes.score.output.stdout }}";
const ASK = "{{ nodes.ask.output.hostId }}";

describe("[TC-PDWEB-549] who chose the host a pick took", () => {
  it("[TC-PDWEB-549] a script, an AI, the author, or the order alone", () => {
    expect(chooser(SCORE, took("a", { prefer: prefer(["a"]) }), [{ node: script, step: { output: { stdout: "id-a" } } }])).toBe("the script in “Score”");
    expect(chooser(ASK, took("a", { prefer: prefer(["a"]) }), [{ node: judge, step: { output: judged() } }])).toBe("the AI in “Ask”");
    expect(chooser(ASK, took("a", { prefer: prefer(["a"]) }), [{ node: judge, step: { output: judged({ asked: false }) } }])).toBe(copy.prefer.only);
    expect(chooser("a, b", took("b", { prefer: prefer(["a", "b"]) }), [])).toBe(copy.prefer.author);
    expect(chooser(SCORE, took("a"), [{ node: script }])).toBe(copy.prefer.order);
    expect(chooser(SCORE, took("c", { prefer: prefer([], [{ name: "a", reason: "not-candidate" }]) }), [{ node: script, step: { output: { stdout: "a" } } }])).toBe(copy.prefer.order);
  });

  it("[TC-PDWEB-549] the order is named with the step that failed, and several steps with the one whose host it was", () => {
    expect(chooser(ASK, took("a"), [{ node: judge, step: { status: "failed" } }])).toBe("the order set in this step, since “Ask” failed");
    const both = [{ node: script, step: { output: { stdout: "id-b" } } }, { node: judge, step: { output: judged() } }];
    expect(chooser(`${SCORE}\n${ASK}`, took("a", { prefer: prefer(["b", "a"]) }), both)).toBe("the AI in “Ask”");
    expect(chooser(`${SCORE}\n${ASK}`, took("b", { prefer: prefer(["b", "a"]) }), both)).toBe(copy.prefer.steps);
  });

  it("[TC-PDWEB-549] in a repeat group only the same pass's answer counts", () => {
    const inGroup = node("pick", "session.pick", { prefer: SCORE }, { group: "tries" });
    const source = { ...script, group: "tries" };
    const steps = [row("score", "host.exec", { stdout: "id-a" }, { pass: 1 }), row("score", "host.exec", null, { pass: 2, status: "failed" })];
    const said = (pass: number, output: Raw) => hostChooser(row("pick", "session.pick", output, { pass }), inGroup, { definition: { nodes: [source, inGroup] } as unknown as WorkflowDefinition, steps }, en);
    expect(said(1, took("a", { prefer: prefer(["a"]) }))).toBe("the script in “Score”");
    expect(said(2, took("a"))).toBe("the order set in this step, since “Score” failed");
  });

  it("[TC-PDWEB-549] claims nothing for a step with no such setting, while nothing is taken, and where the record leaves it open", () => {
    expect(chooser(undefined, took("a"), [])).toBeNull();
    expect(chooser(SCORE, { prefer: prefer(["a"]) }, [{ node: script }])).toBeNull();
    expect(chooser(SCORE, took("z", { prefer: prefer(["a"], [], { usedMore: 3 }) }), [{ node: script, step: { output: {} } }])).toBeNull();
    expect(hostChooser(row("pick", "session.pick", took("a")), node("pick", "session.pick", { prefer: SCORE }), null, en)).toBeNull();
  });

  it("[TC-PDWEB-549] lists what was asked for and why the rest was not used; nothing of a run from before", () => {
    const view = pickPrefer(row("pick", "session.pick", { prefer: prefer(["a 🚢"], [{ name: "x", reason: "ambiguous" }, { name: "y", reason: "asleep" }, { reason: "unknown" }], { usedMore: 2, ignoredMore: 1 }) }, { status: "waiting" }), en);
    expect(view).toEqual({ used: ["a 🚢"], usedMore: "and 2 more", ignored: [{ name: "x", why: copy.prefer.reasons.ambiguous }, { name: "y", why: copy.pick.unknownReason }], ignoredMore: "and 1 more" });
    for (const output of [null, took("a"), took("a", { prefer: null }), took("a", { prefer: prefer([]) })]) expect(pickPrefer(row("pick", "session.pick", output), en)).toBeNull();
  });
});
