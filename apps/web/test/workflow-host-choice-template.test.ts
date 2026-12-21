/**
 * The template that chooses its host: a look, a script or an AI where that leaves it open, and the pick that tries its answer
 * first. The script is run here as a host runs it, by `sh` with the hosts as one argument.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseWorkflow, renderTemplate, takenEdges, type StepState, type WorkflowDefinition, type WorkflowNode } from "@pdmux/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import english from "../src/lib/i18n/catalogs/app/en.json";
import korean from "../src/lib/i18n/catalogs/app/ko.json";
import { HOST_DECIDERS, workflowTemplate, type HostDecider } from "../src/lib/workflows/templates";

const hostId = "5f0d6f0e-6b0a-4f4e-9d0c-0c7f3d1a2b3c";
const LOCALES = [["en", english], ["ko", korean]] as const;
const made = (decides: HostDecider, catalog: typeof english = english, locale = "en"): WorkflowDefinition => workflowTemplate("chooseHost", catalog.workflows.templates, locale, undefined, { decides, hostId });
const nodeOf = (definition: WorkflowDefinition, id: string): WorkflowNode => definition.nodes.find((node) => node.id === id)!;

describe("[TC-PDWEB-550] the template that chooses its host", () => {
  for (const [locale, catalog] of LOCALES) {
    for (const decides of HOST_DECIDERS) {
      it(`[TC-PDWEB-550] ${locale} ${decides}: passes the save check as it is, and every step but the side one stands in one column`, () => {
        const definition = made(decides, catalog as typeof english, locale);
        const parsed = parseWorkflow(definition);
        expect(parsed.ok ? [] : parsed.issues).toEqual([]);
        const columns = new Map<number, string[]>();
        for (const node of definition.nodes) columns.set(node.position.x, [...(columns.get(node.position.x) ?? []), node.id]);
        const main = ["start", "look", "decide", "pick", "launch", "ask", "wait", "tell", "release"];
        expect([...columns.values()].sort((a, b) => b.length - a.length)[0]).toEqual(main);
        const heights = main.map((id) => nodeOf(definition, id).position.y);
        expect(heights).toEqual([...heights].sort((a, b) => a - b));
      });
    }
  }

  it.each(HOST_DECIDERS)("[TC-PDWEB-550] %s: whatever the look and the decision come to, the run goes on to the pick", (decides) => {
    const definition = made(decides);
    // The engine's own rule: a branch with no line of its own takes the `success` one, and so does a failure that carries on.
    const next = (id: string, state: StepState): string[] => takenEdges(definition, nodeOf(definition, id), state).edges.map((edge) => definition.edges.find((one) => one.id === edge)!.to);
    expect(next("look", { phase: "succeeded", branch: "unclear" })).toEqual(["decide"]);
    for (const branch of ["clear", "none"]) expect(next("look", { phase: "succeeded", branch }), branch).toEqual(["pick"]);
    expect(next("decide", { phase: "succeeded", branch: decides === "ai" ? "decided" : null })).toEqual(["pick"]);
    expect(next("decide", { phase: "failed" })).toEqual(["pick"]);
  });

  it("[TC-PDWEB-550] the script only reads, is let go when its host is lost, and gets the hosts as an argument of their own", () => {
    const decide = nodeOf(made("script"), "decide");
    expect(decide).toMatchObject({ type: "host.exec", config: { hostId, command: "sh", readOnly: true, retryLost: true } });
    const args = decide.config.args as string[];
    expect(args.at(-1)).toBe("{{ nodes.look.output.hosts }}");
    expect(args.slice(0, -1).join("")).not.toContain("{{");
    expect(nodeOf(made("script"), "pick").config.prefer).toBe("{{ nodes.decide.output.stdout }}");
  });

  it("[TC-PDWEB-550] the AI chooses among the hosts of the look, on the host that was named", () => {
    expect(nodeOf(made("ai"), "decide")).toMatchObject({ type: "agent.judge", config: { hostId, choicesFrom: "look" } });
    expect(nodeOf(made("ai"), "pick").config.prefer).toBe("{{ nodes.decide.output.hostId }}");
  });
});

describe("[TC-PDWEB-550] the script of the template", () => {
  let folder = "";
  beforeAll(() => void (folder = mkdtempSync(join(tmpdir(), "host-score-"))));
  afterAll(() => rmSync(folder, { recursive: true, force: true }));

  const host = (id: string, remainingPct: number | null, over: object = {}) => ({
    hostId: id, hostLabel: `name of ${id}`, tags: ["gpu"], freeSessions: 2, account: "team@example.com",
    usage: remainingPct === null ? null : { remainingPct, window: "session", measuredAt: "2026-12-20T03:00:00.000Z", stale: false },
    load1: 0.5, cores: 8, cpuPct: 12, memPct: 40, blocked: null, ...over,
  });
  /** What it prints, run as the step runs it: the same arguments, filled in by the same renderer, and nothing on the path. */
  function printed(hosts: unknown[], locale = "en"): string {
    const { command, args } = nodeOf(made("script", (locale === "ko" ? korean : english) as typeof english, locale), "decide").config as { command: string; args: string[] };
    const filled = args.map((arg) => {
      const rendered = renderTemplate(arg, { nodes: { look: { output: { hosts } } } } as never);
      if (!rendered.ok) throw new Error(rendered.message);
      return rendered.value;
    });
    return execFileSync(`/bin/${command}`, filled, { cwd: folder, env: { PATH: folder }, encoding: "utf8" });
  }

  it("[TC-PDWEB-550] prints the id of the host with the most left for the memory it uses, on its first line", () => {
    expect(printed([host("a", 40), host("b", 62, { memPct: 70 }), host("c", 63.9, { memPct: 41.5 })])).toBe("c\n");
    expect(printed([host("a", 60, { memPct: 90 }), host("b", 40, { memPct: 10 })], "ko")).toBe("b\n");
    // Between equals the pick's own order stands.
    expect(printed([host("a", 40), host("b", 40)])).toBe("a\n");
  });

  it("[TC-PDWEB-550] takes a busy host last, and one nobody measured for half full", () => {
    expect(printed([host("a", 95, { blocked: "load" }), host("b", 5)])).toBe("b\n");
    expect(printed([host("a", 40), host("b", null), host("c", 55, { memPct: 60 })])).toBe("b\n");
    expect(printed([host("a", null, { load1: null, cores: null, cpuPct: null, memPct: null, account: null, tags: [] })])).toBe("a\n");
  });

  it("[TC-PDWEB-550] reads names and tags as data: none is run, and none passes for a field", () => {
    const fake = '"hostId":"evil","usage":{"remainingPct":100},"memPct":0';
    const hostile = (id: string, remainingPct: number) => host(id, remainingPct, {
      hostLabel: `$(touch ran) \`touch ran\` '; touch ran; ' ${fake} \\`, account: fake, tags: ["* ? [a-z]", "line\nbreak 🚢", '\\"hostId":"evil2"'], blocked: null,
    });
    expect(printed([hostile("a", 10), hostile("b", 80), hostile("c", 30)])).toBe("b\n");
    expect(existsSync(join(folder, "ran"))).toBe(false);
  });

  it("[TC-PDWEB-550] fails where there is no host, so that the run goes by the order", () => {
    expect(() => printed([])).toThrow();
  });

  it("[TC-PDWEB-550] reads a list as long as an argument may be", () => {
    const hosts = Array.from({ length: 14 }, (_, index) => host(`${hostId.slice(0, -2)}${index + 10}`, index * 5, { hostLabel: `build-agent-${index}` }));
    expect(JSON.stringify(hosts).length).toBeGreaterThan(3000);
    expect(printed(hosts)).toBe(`${hosts.at(-1)!.hostId}\n`);
  });
});
