import { afterEach, describe, expect, it, setDefaultTimeout } from "bun:test";

import { cleanEngineRuns, engineRun, flow, ORG, OWNER, type EngineRun, type Json } from "./engine-run.fixture";
import { mcpOf, workflowRoutes, withKey, type Fixture } from "./workflow-http.fixture";

/** A trace told which issue the run would be about. */
setDefaultTimeout(20_000);
afterEach(cleanEngineRuns);

const tell = { id: "tell", type: "notify", config: { title: "About {{ subject.key }}", message: "{{ subject.url }}" } };

interface Asked {
  e: EngineRun;
  id: string;
  past: string;
  audited: Fixture["audited"];
  /** What the step says, or the refusal, over REST: as the person signed in, or as a key that may only read. */
  trace(body: Json, reads?: boolean): Promise<unknown>;
}

async function traced(): Promise<Asked> {
  const e = await engineRun();
  const { id } = await e.service.create(ORG, OWNER, flow([tell], [["start", "tell"]]));
  const past = (await e.service.runManual(ORG, id, OWNER, {}, { subject: { key: "PAST-1", url: "https://tracker.test/PAST-1" } })).id;
  await e.settle();
  const audited: Fixture["audited"] = [];
  return {
    e, id, past, audited,
    async trace(body, reads = false) {
      const state = { enabled: true, session: { user: { id: "owner", name: "Owner", role: "admin" }, session: { activeOrganizationId: ORG } } as Json, admins: new Set(["owner"]) };
      if (reads) withKey({ state } as unknown as Fixture, "key-1", "laptop", [], "read");
      const handle = workflowRoutes({ service: e.service, engine: e.engine, state, audited, auditedBy: [] });
      const answer = await handle(new Request(`http://localhost/workflows/${id}/trace`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }));
      const { trace, error } = (await answer.json()) as { trace?: { visits: Array<{ nodeId: string; inputs: Array<{ field: string; value: unknown }> }> }; error?: { code: string } };
      return error ? [answer.status, error.code] : trace?.visits.find((visit) => visit.nodeId === "tell")?.inputs.filter((input) => input.field === "title" || input.field === "message").map((input) => input.value);
    },
  };
}
const about = (key: string): string[] => [`About ${key}`, `https://tracker.test/${key}`];

describe("a trace that is given its run's issue", () => {
  it("[TC-PDAUTO-508] fills in the issue given, over the past run's, whoever asks", async () => {
    const one = await traced();
    const given = { subject: " NEW-2 ", subjectUrl: "https://tracker.test/NEW-2" };
    for (const reads of [false, true]) {
      expect(await one.trace(given, reads)).toEqual(about("NEW-2"));
      expect(await one.trace({ ...given, fromRunId: one.past }, reads)).toEqual(about("NEW-2"));
      expect(await one.trace({ fromRunId: one.past }, reads)).toEqual(about("PAST-1"));
      // The past run's page is not shown as the given issue's.
      expect(await one.trace({ subject: "NEW-2", fromRunId: one.past }, reads)).toEqual(["About NEW-2", ""]);
    }
    for (const nothing of [{}, { subject: "  " }, { subjectUrl: "https://tracker.test/NEW-2" }]) expect(await one.trace(nothing)).toEqual(["About {{ subject.key }}", "{{ subject.url }}"]);
    const before = await one.e.run(one.past);
    expect(await one.e.runsOf(one.id)).toEqual([before]);
    expect(one.audited).toEqual([]);
  });

  it("[TC-PDAUTO-508] refuses an issue and a page that no run would be started with", async () => {
    const one = await traced();
    const cut = `${"x".repeat(199)}😀`;
    expect(await one.trace({ subject: cut })).toEqual([`About ${cut}`, ""]);
    for (const bad of [{ subject: `${"x".repeat(200)}😀` }, { subject: 7 }, { subject: "A-1", subjectUrl: "javascript:alert(1)" }, { subject: "A-1", subjectUrl: `https://tracker.test/${"x".repeat(2048)}` }]) {
      expect(await one.trace(bad)).toEqual([400, "VALIDATION_ERROR"]);
    }
  });

  it("[TC-PDAUTO-510] takes it over MCP as well", async () => {
    const one = await traced();
    const mcp = mcpOf({ service: one.e.service } as unknown as Fixture, "read", { keyId: "tok-trace", keyName: "laptop", canApprove: false });
    const { trace } = (await mcp.workflowTrace(one.id, { subject: "NEW-2", subjectUrl: "https://tracker.test/NEW-2", fromRunId: one.past })) as { trace: { visits: Array<{ nodeId: string; inputs: Array<{ value: unknown }> }> } };
    expect(trace.visits.find((visit) => visit.nodeId === "tell")?.inputs.map((input) => input.value)).toEqual(expect.arrayContaining(about("NEW-2")));
  });
});
