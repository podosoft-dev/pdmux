import { readFileSync } from "node:fs";
import { render } from "svelte/server";
import { describe, expect, it, vi } from "vitest";
import { automationText } from "../src/lib/dashboard/session-automation.js";
import type { SessionAutomation } from "../src/lib/dashboard/types.js";
import { humanInputSentence, stepAnswer, stepIntervention } from "../src/lib/human-input.js";
import english from "../src/lib/i18n/catalogs/app/en.json";
import korean from "../src/lib/i18n/catalogs/app/ko.json";
import RunStepDetail from "../src/lib/workflows/components/run-step-detail.svelte";
import type { WorkflowStepView } from "../src/lib/workflows/types.js";

vi.mock("$app/state", () => ({ page: { data: { locale: "en", messages: english } } }));
// The session's buttons bring a terminal and its stylesheets; a step with no session draws none.
vi.mock("../src/lib/workflows/components/session-actions.svelte", () => ({ default: () => {} }));

const en = english.humanInput;
const ko = korean.humanInput;

const step = (branch: string | null, output: Record<string, unknown> | null, nodeType = "agent.wait"): WorkflowStepView => ({
  id: "s1", nodeId: "wait", nodeType, status: "succeeded", attempt: 1, branch, code: null, message: null, output,
  hostId: null, waitingFor: null, deadlineAt: null, decision: null, started: true,
  createdAt: "2026-12-14T00:00:00.000Z", startedAt: "2026-12-14T00:00:00.000Z", finishedAt: "2026-12-14T00:00:05.000Z",
});

describe("[TC-PDWEB-247] one function says what a person's input into a session was", () => {
  it("[TC-PDWEB-247] says keys, a prompt, its tag and its origin, in English and in Korean", () => {
    expect(humanInputSentence({ source: "keys" }, en)).toBe(en.keys);
    expect(humanInputSentence({ source: "prompt" }, en)).toBe(en.prompt);
    expect(humanInputSentence({ source: "prompt", tag: "relay-next" }, en)).toBe("A person submitted a prompt in the CLI that starts with <relay-next>.");
    expect(humanInputSentence({ source: "prompt", origin: "typed" }, en)).toBe(`${en.prompt} The CLI's record says: typed by a person.`);
    expect(humanInputSentence({ source: "prompt", origin: "remote" }, en)).toBe(`${en.prompt} The CLI's record says: remote.`);
    expect(humanInputSentence({ source: "voice" }, en)).toBe("A person's input reached the session (voice).");
    expect(humanInputSentence({ source: "keys" }, ko)).toBe(ko.keys);
    expect(humanInputSentence({ source: "prompt", tag: "relay-next", origin: "typed" }, ko)).toBe(
      `${ko.promptTag.replace("{tag}", "relay-next")} ${ko.origin.replace("{origin}", ko.origins.typed)}`,
    );
  });

  it("[TC-PDWEB-247] says the source is unknown for an older agent, and shows nothing that is not a plain word", () => {
    for (const absent of [null, undefined, {}, { source: "" }, { source: 3 }, "keys"]) {
      expect(humanInputSentence(absent, en)).toBe(en.unknown);
      expect(humanInputSentence(absent, ko)).toBe(ko.unknown);
    }
    expect(humanInputSentence({ source: "prompt", tag: "<b>x</b>", origin: "Typed By Hand" }, en)).toBe(en.prompt);
    expect(humanInputSentence({ source: "Keys!" }, en)).toBe(en.unknown);
    // Korean in plain words: nothing joined with a middle dot.
    expect(JSON.stringify(ko)).not.toContain("·");
  });
});

describe("[TC-PDWEB-248] a run's wait that went the person's way says what the person did", () => {
  it("[TC-PDWEB-248] only for agent.wait on its intervened branch", () => {
    expect(stepIntervention(step("intervened", { humanInputBy: { source: "keys" } }), en)).toBe(en.keys);
    expect(stepIntervention(step("intervened", { humanInputAt: "2026-12-14T00:00:03.000Z", humanInputBy: null }), en)).toBe(en.unknown);
    expect(stepIntervention(step("intervened", null), en)).toBe(en.unknown);
    expect(stepIntervention(step("idle", { humanInputBy: { source: "keys" } }), en)).toBeNull();
    expect(stepIntervention(step("intervened", { humanInputBy: { source: "keys" } }, "agent.prompt"), en)).toBeNull();
    expect(stepIntervention(null, en)).toBeNull();
  });

  it("[TC-PDWEB-248] the step's panel shows the sentence", () => {
    const shown = (view: WorkflowStepView) => render(RunStepDetail, { props: { step: view, node: null, session: null, now: Date.parse("2026-12-14T00:00:10Z") } }).body;
    const prompt = shown(step("intervened", { humanInputBy: { source: "prompt", tag: "relay-next" } }));
    expect(prompt).toContain('data-testid="workflow-step-intervention"');
    expect(prompt).toContain("starts with &lt;relay-next>.");
    expect(shown(step("idle", { humanInputBy: { source: "keys" } }))).not.toContain('data-testid="workflow-step-intervention"');
  });
});

describe("[TC-PDWEB-249] a pane whose lease a person stopped says what the person did", () => {
  const states = english.pdmux.pane.automation.state;
  const stopped = english.pdmux.pane.automation.stopped;
  const run = english.pdmux.pane.automation.run;
  const lease = { leaseId: "l1", expiresAt: "2026-12-14T01:00:00.000Z", intervenedAt: null };
  const held = (extra: Partial<NonNullable<SessionAutomation["lease"]>>): SessionAutomation => ({ enabled: true, lease: { ...lease, ...extra }, pending: null });

  it("[TC-PDWEB-249] puts the person's input before the stop, and says only the stop for an older agent", () => {
    expect(automationText(held({ intervenedAt: "2026-12-14T00:30:00.000Z", intervenedBy: { source: "keys" } }), states, stopped, en, run)).toBe(`${en.keys} ${stopped}`);
    expect(automationText(held({ intervenedAt: "2026-12-14T00:30:00.000Z", intervenedBy: { source: "prompt" } }), states, stopped, en, run)).toBe(`${en.prompt} ${stopped}`);
    expect(automationText(held({ intervenedAt: "2026-12-14T00:30:00.000Z", intervenedBy: null }), states, stopped, en, run)).toBe(states.intervened);
    expect(automationText(held({ intervenedAt: "2026-12-14T00:30:00.000Z" }), states, stopped, en, run)).toBe(states.intervened);
    expect(automationText(held({}), states, stopped, en, run)).toBe(states.leased);
    // A lease nobody stopped says nothing about a person, whatever else it carries.
    expect(automationText(held({ intervenedBy: { source: "keys" } }), states, stopped, en, run)).toBe(states.leased);
    expect(automationText(undefined, states, stopped, en, run)).toBe("");
  });

  it("[TC-PDWEB-249] says that a person typed once, in English and in Korean", () => {
    const korean_ = korean.pdmux.pane.automation;
    const lease_ = held({ intervenedAt: "2026-12-14T00:30:00.000Z", intervenedBy: { source: "keys" } });
    expect(automationText(lease_, states, stopped, en, run)).toBe("A person typed into the session through a pdmux terminal. So the workflow stopped sending. Release the hold to let it continue.");
    expect(automationText(lease_, korean_.state, korean_.stopped, ko, korean_.run)).toBe(`${ko.keys} ${korean_.stopped}`);
    expect(automationText(lease_, states, stopped, en, run).match(/A person/g)).toHaveLength(1);
  });

  it("[TC-PDWEB-249] the pane's badge and menu read it from that function", () => {
    const pane = readFileSync(new URL("../src/lib/dashboard/components/terminal-pane-actions.svelte", import.meta.url), "utf8");
    expect(pane).toMatch(/automationLabel = \$derived\(automationText\(/);
    expect(pane).not.toMatch(/pane\.automation\.state\[/);
  });
});

describe("[TC-PDWEB-366] a step during which a person answered the CLI's question says so in one line", () => {
  it("[TC-PDWEB-366] words the time, and says nothing without an answer", () => {
    const sentence = "A person answered the CLI's question in a pdmux terminal at {time}. The run went on.";
    const format = (at: string) => `@${at}`;
    expect(stepAnswer({ output: { humanAnswerAt: "2026-12-15T07:00:34.000Z" } }, sentence, format)).toBe("A person answered the CLI's question in a pdmux terminal at @2026-12-15T07:00:34.000Z. The run went on.");
    expect(stepAnswer({ output: { humanInputAt: "2026-12-15T07:00:34.000Z" } }, sentence, format)).toBeNull();
    expect(stepAnswer({ output: { humanAnswerAt: "not a time" } }, sentence, format)).toBeNull();
    expect(stepAnswer(null, sentence, format)).toBeNull();
  });
});

describe("[TC-PDWEB-469] a pane whose session a workflow run holds", () => {
  const run = { runId: "run-1", label: "OPS-12", subject: true, tags: [] };
  const held = (by: { source: string } | null, withRun: boolean): SessionAutomation =>
    ({ enabled: true, pending: null, lease: { leaseId: "l1", expiresAt: "2026-12-16T01:00:00.000Z", intervenedAt: "2026-12-16T00:30:00.000Z", intervenedBy: by, ...(withRun ? { run } : {}) } });
  for (const [language, catalog] of [["en", english], ["ko", korean]] as const) {
    const pane = catalog.pdmux.pane.automation;
    const said = (by: { source: string } | null, withRun: boolean): string => automationText(held(by, withRun), pane.state, pane.stopped, catalog.humanInput, pane.run);

    it(`[TC-PDWEB-469] does not say that letting go of it helps, and names the run's page, in ${language}`, () => {
      expect(said({ source: "keys" }, true)).toBe(`${catalog.humanInput.keys} ${pane.run.stopped}`);
      expect(said(null, true)).toBe(pane.run.intervened);
      // A session a tool holds keeps its words: there letting go is the way on.
      expect(said({ source: "keys" }, false)).toBe(`${catalog.humanInput.keys} ${pane.stopped}`);
      expect(said(null, false)).toBe(pane.state.intervened);
      // A run's words are its own, and in English they say both halves: where it goes on, and that letting go ends it here.
      expect([pane.stopped, pane.state.intervened]).not.toContain(pane.run.stopped);
      expect([pane.stopped, pane.state.intervened]).not.toContain(pane.run.intervened);
      if (language === "en") {
        for (const text of [pane.run.stopped, pane.run.intervened]) expect(text).toMatch(/The run's page can let it go on\. If you release the session, the run cannot type here again\./);
      }
    });
  }
});
