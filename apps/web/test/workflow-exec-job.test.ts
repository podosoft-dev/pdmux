import { parseWorkflow, type WorkflowDefinition, type WorkflowNode } from "@pdmux/core";
import { render } from "svelte/server";
import { describe, expect, it, vi } from "vitest";
import english from "../src/lib/i18n/catalogs/app/en.json";
import korean from "../src/lib/i18n/catalogs/app/ko.json";
import { waitsForJobPlace } from "../src/lib/workflows/job-view";
import NodePanel from "../src/lib/workflows/components/node-panel.svelte";
import RunNow from "../src/lib/workflows/components/run-now.svelte";
import RunStepDetail from "../src/lib/workflows/components/run-step-detail.svelte";
import { WorkflowEditor } from "../src/lib/workflows/editor-state.svelte";
import { engineOutputKey } from "../src/lib/workflows/engine-output-keys";
import { failureWords } from "../src/lib/workflows/error-words";
import { configBack, configWith, hostCannot, issueText, nodeFields, TAKES_AWAY } from "../src/lib/workflows/node-form";
import type { WorkflowStepView } from "../src/lib/workflows/types";

const page = vi.hoisted(() => ({ data: { locale: "en", messages: {} as unknown } }));
vi.mock("$app/state", () => ({ page }));
const languages = [["en", english], ["ko", korean]] as const;
const speak = (locale: string): void => void (page.data = { locale, messages: locale === "en" ? english : korean });

type Json = Record<string, unknown>;
const HOST = "11111111-1111-4111-8111-111111111111";
const position = { x: 0, y: 0 };
const OWN = { hostId: HOST, command: "import.sh", execTimeoutMs: 30_000 };
const command = (id: string, config: Json): Json => ({ id, type: "host.exec", config: { hostId: HOST, command: "import.sh", ...config }, position });
/** One command of the run, and one of its clean-up. */
function flow(load: Json, tidy: Json = {}): WorkflowDefinition {
  return {
    schema: "pdmux.workflow/v1", name: "Flow", inputs: [],
    nodes: [{ id: "start", type: "trigger.manual", config: {}, position }, command("load", load), { id: "end", type: "cleanup.start", config: { when: "both" }, position }, command("tidy", tidy)],
    edges: [{ id: "e0", from: "start", to: "load", when: "success" }, { id: "e1", from: "end", to: "tidy", when: "success" }],
  } as unknown as WorkflowDefinition;
}
const codes = (definition: WorkflowDefinition): string[] => {
  const parsed = parseWorkflow(definition);
  return parsed.ok ? [] : parsed.issues.map((issue) => `${issue.nodeId}: ${issue.path.replace(/^.*\.config\./u, "")} ${issue.code}`);
};
const panel = (definition: WorkflowDefinition, nodeId: string, hosts: Json[] = []): string =>
  render(NodePanel, { props: { editor: new WorkflowEditor(definition), nodeId, hosts, editable: true, placement: "side", onDeleteNode: () => {}, onCancel: () => {}, onApply: () => {} } as never }).body;
const tag = (html: string, testId: string): string => html.match(new RegExp(`<[a-z]+[^>]*data-testid="${testId}"[^>]*>`, "u"))?.[0] ?? "";
/** The part of the form that asks for the job, up to the next field. */
const asked = (html: string): string => html.slice(html.indexOf('data-field="detached"')).split('data-testid="workflow-field"')[0]!;

describe("[TC-PDWEB-536] a command as a job of its host, in the editor", () => {
  const names = (config: Json): string[] => nodeFields("host.exec", config).map((field) => field.name);

  it("[TC-PDWEB-536] the switch stands where the short limit is asked for, and takes it away while it is on", () => {
    expect(names(OWN).join(" ")).toContain("detached execTimeoutMs");
    const on = configWith("host.exec", OWN, "detached", true);
    expect(on).toEqual({ hostId: HOST, command: "import.sh", detached: true });
    expect(names(on)).not.toContain("execTimeoutMs");
    // Its own limit is drawn with the switch, not as a field of every command.
    for (const config of [OWN, on]) expect(names(config)).not.toContain("timeLimitMinutes");
    const off = configWith("host.exec", { ...on, timeLimitMinutes: 90 }, "detached", undefined);
    expect(JSON.stringify(configBack(off, OWN, TAKES_AWAY.detached!))).toBe(JSON.stringify(OWN));
  });

  it("[TC-PDWEB-536] no limit is made up, and one that is missing or outside 1 to 240 minutes is said before a save", () => {
    expect(codes(flow({ detached: true }))).toEqual(["load: timeLimitMinutes FIELD_REQUIRED"]);
    for (const limit of [0, 241, "60"]) expect(codes(flow({ detached: true, timeLimitMinutes: limit })), String(limit)).toEqual([expect.stringMatching(/^load: timeLimitMinutes FIELD_/u)]);
    for (const limit of [1, 240]) expect(codes(flow({ detached: true, timeLimitMinutes: limit })), String(limit)).toEqual([]);
    expect(codes(flow({ timeLimitMinutes: 60 }))).toEqual(["load: timeLimitMinutes EXEC_DETACHED_LIMIT"]);
    expect(codes(flow({}))).toEqual([]);
  });

  it("[TC-PDWEB-536] the limit's range stays on the page and turns into what is wrong, which is said once", () => {
    speak("en");
    const empty = panel(flow({ detached: true }), "load");
    expect(tag(empty, "workflow-exec-job-limit-rule")).toContain('data-bad="true"');
    expect(empty).toContain("A whole number from 1 to 240");
    expect(empty).not.toContain('data-testid="workflow-field-problem"');
    expect(empty).not.toContain('data-testid="workflow-node-panel-problems"');
    expect(tag(panel(flow({ detached: true, timeLimitMinutes: 90 }), "load"), "workflow-exec-job-limit-rule")).toContain('data-bad="false"');
    // Without the switch there is no such box, so the limit a file brought along is said at the top.
    expect(panel(flow({ timeLimitMinutes: 60 }), "load")).toContain(english.workflows.issues.EXEC_DETACHED_LIMIT);
    // The short limit beside the switch is the form's own field, and says under itself that it has to go.
    expect(codes(flow({ detached: true, timeLimitMinutes: 60, execTimeoutMs: 5_000 }))).toEqual(["load: execTimeoutMs EXEC_DETACHED_LIMIT"]);
    const both = panel(flow({ detached: true, timeLimitMinutes: 60, execTimeoutMs: 5_000 }), "load");
    expect(both.slice(both.indexOf('data-field="execTimeoutMs"')).split('data-testid="workflow-field"')[0]).toContain(english.workflows.issues.EXEC_DETACHED_LIMIT);
    expect(tag(both, "workflow-exec-job-limit-rule")).toContain('data-bad="false"');
  });

  it("[TC-PDWEB-536] what it is good for stands behind the circled i; in a clean-up the switch is closed and says why instead", () => {
    speak("en");
    const help = english.workflows.typeFieldHints["host.exec"].detached;
    const why = english.workflows.sheet.detachedCleanup;
    const open = asked(panel(flow({}), "load"));
    expect(open).toContain('data-testid="info-hint"');
    expect(open).not.toContain(why);
    expect(tag(open, "workflow-exec-job-switch")).not.toMatch(/\sdisabled(?!:)/u);
    const closed = asked(panel(flow({}), "tidy"));
    expect(closed).toContain(why);
    expect(closed).not.toContain(help.slice(0, 30));
    expect(closed).not.toContain('data-testid="info-hint"');
    expect(tag(closed, "workflow-exec-job-switch")).toMatch(/\sdisabled(?!:)/u);
    // A file may have it on there: then it can be switched off, and the problem says so.
    expect(codes(flow({}, { detached: true, timeLimitMinutes: 60 }))).toEqual(["tidy: detached CLEANUP_DETACHED"]);
    const left = asked(panel(flow({}, { detached: true, timeLimitMinutes: 60 }), "tidy"));
    expect(left).toContain(english.workflows.issues.CLEANUP_DETACHED);
    expect(left).not.toContain(why);
    expect(tag(left, "workflow-exec-job-switch")).not.toMatch(/\sdisabled(?!:)/u);
  });

  it("[TC-PDWEB-536] a Windows host runs no job, which is said where the host is chosen", () => {
    speak("en");
    const host = { id: HOST, label: "desk", tags: [], os: "windows" };
    expect([hostCannot("host.exec", host, { detached: true }), hostCannot("host.exec", host, {}), hostCannot("host.exec", { ...host, os: "linux" }, { detached: true })]).toEqual([true, false, false]);
    expect(panel(flow({ detached: true, timeLimitMinutes: 60 }), "load", [host])).toContain(english.workflows.sheet.hostCannotRunJob);
    expect(panel(flow({}), "load", [host])).not.toContain('data-testid="workflow-host-cannot"');
  });
});

describe("[TC-PDWEB-537] a job of a command, in words that do not say Claude", () => {
  const node = command("load", { detached: true, timeLimitMinutes: 60 }) as unknown as WorkflowNode;
  const step = (over: Json = {}): WorkflowStepView =>
    ({ id: "s", nodeId: "load", nodeType: "host.exec", status: "queued", attempt: 0, branch: null, code: null, message: null, output: null, hostId: HOST, waitingFor: "slot", deadlineAt: null, decision: null, started: true, createdAt: "2026-12-19T01:00:00.000Z", firstStartedAt: null, startedAt: null, finishedAt: null, ...over }) as unknown as WorkflowStepView;

  it.each(languages)("[TC-PDWEB-537] each code is a sentence of its own, with what to do about it (%s)", (locale, catalogue) => {
    speak(locale);
    const copy = catalogue.workflows;
    const said = [
      ...["EXEC_DETACHED_LIMIT", "CLEANUP_DETACHED"].map((code) => issueText({ code }, copy as never)),
      ...["EXEC_DETACHED_UNSUPPORTED", "EXEC_STOPPED", "EXEC_STOP_UNCONFIRMED"].map((code) => failureWords({ code, message: "English from the server" }, copy.runView.noReason, copy.runView.cleanup.codes, copy.runView.codes).text),
      copy.errors.AGENT_RUN_STOPPING,
    ];
    expect(new Set(said).size).toBe(6);
    for (const one of said) {
      expect(one).toMatch(/[.] \S.*[.]$/u);
      expect(one).not.toBe(copy.issues.other);
      expect(one).not.toMatch(/Claude|English from the server|detached/u);
    }
    for (const one of [copy.runView.waitingFor.job, ...Object.values(copy.runView.commandJob)]) expect(one).not.toContain("Claude");
  });

  it.each(languages)("[TC-PDWEB-537] one that waits for a place on its host says what holds it up; one under way waits for the job (%s)", (locale, catalogue) => {
    speak(locale);
    const words = catalogue.workflows.runView;
    const detail = (view: WorkflowStepView, of: WorkflowNode | null = node): string => render(RunStepDetail, { props: { step: view, node: of, session: null, now: 0 } }).body;
    expect(detail(step())).toContain(words.commandJob.place);
    // Any other command waits for its turn among commands, which is another line.
    expect(detail(step(), command("load", {}) as never)).toContain(words.waitingFor.slot);
    expect([waitsForJobPlace(step(), node.config), waitsForJobPlace(step({ waitingFor: "job" }), node.config), waitsForJobPlace(step({ status: "failed" }), node.config), waitsForJobPlace(step(), null)]).toEqual([true, false, false, false]);
    const now = render(RunNow, { props: { step: step({ status: "waiting", waitingFor: "job", startedAt: "2026-12-19T01:00:00.000Z" }), node, now: Date.parse("2026-12-19T01:20:00.000Z") } }).body;
    expect(now).toContain(words.waitingFor.job);
    expect(now).not.toContain("Claude");
  });

  it("[TC-PDWEB-537] what the engine keeps of the job is never listed as output", () => {
    speak("en");
    expect(["agent.run", "host.exec", "notify"].map((type) => engineOutputKey(type, "job"))).toEqual([true, true, false]);
    expect(render(RunStepDetail, { props: { step: step({ status: "waiting", waitingFor: "job", output: { job: { id: "j-77" } } }), node, session: null, now: 0 } }).body).not.toContain("j-77");
  });
});
