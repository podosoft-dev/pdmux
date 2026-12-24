import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, setDefaultTimeout } from "bun:test";

import { AutomationSlot } from "../automation/automation-slot.entity";
import { AutomationSlots } from "../automation/automation-slots";
import { apiKeySessionRecord } from "../auth/api-key-policy";
import { setAuditRecorder, type AuditEntry } from "../audit/audit-events";
import { AppException } from "../common/app-exception";
import { KeyPermissionsService } from "../key-permissions/key-permissions.service";
import { cleanEngineRuns, flow, HOST, ORG, type Json } from "./engine-run.fixture";
import { heldSession, SESSION, stopHeldSessions, twoPrompts, type HeldSession } from "./held-session.fixture";
import { acknowledgedUpTo, type StoppedLease } from "./run-leases";
import { runForReadKey } from "./run-redaction";
import { workflowRoutes } from "./workflow-http.fixture";
import type { EngineDependencies } from "./workflow-engine";
import { WorkflowRun } from "./workflow.entity";
import type { WorkflowActor } from "./workflows.service";

setDefaultTimeout(20_000);
afterEach(async () => {
  stopHeldSessions();
  await cleanEngineRuns();
});

/** The workflow's owner and an administrator and somebody else, each signed in to the web app. */
const PERSON: WorkflowActor = { id: "owner", name: "Owner", canManage: false, person: true };
const ADMIN: WorkflowActor = { id: "admin", name: "Admin", canManage: true, person: true };
const COLLEAGUE: WorkflowActor = { id: "colleague", name: "Colleague", canManage: false, person: true };

async function refusal(work: Promise<unknown>): Promise<AppException> {
  try {
    await work;
  } catch (error: unknown) {
    if (error instanceof AppException) return error;
    throw error;
  }
  throw new Error("Nothing was refused");
}

/** A run whose first turn is under way when a person types `by` into its session. */
async function typedInto(raw: Json = twoPrompts(), by: Json = { source: "keys" }, extra: Partial<EngineDependencies> = {}): Promise<{ h: HeldSession; runId: string; stopped: StoppedLease }> {
  const h = await heldSession(extra);
  const { id: runId } = await h.start(raw);
  expect(h.prompts()).toHaveLength(1);
  h.clock.now += 5_000;
  await h.beat({ state: "busy", since: h.seconds(), humanInputAt: h.seconds(), humanInputBy: by as never });
  const { stopped } = await h.service.getRun(ORG, runId, PERSON);
  expect(stopped).toHaveLength(1);
  return { h, runId, stopped: stopped[0]! };
}

const letGoOn = (h: HeldSession, runId: string, stopped: Pick<StoppedLease, "leaseId" | "intervenedAt">, actor = PERSON): ReturnType<HeldSession["service"]["acknowledgeLease"]> =>
  h.service.acknowledgeLease(ORG, runId, stopped.leaseId, actor, new Date(stopped.intervenedAt));

/** The run's page and the route over the fixture's real service, signed in as its owner until `as` says otherwise. */
function doorOf(h: HeldSession): { audited: Array<{ action: string; target: unknown }>; as(session: Json): void; post(path: string, body: unknown): Promise<Response>; get(path: string): Promise<Response> } {
  const state = { enabled: true, session: { user: { id: "owner", name: "Owner", role: "admin" }, session: { activeOrganizationId: ORG } } as Json, admins: new Set<string>() };
  const audited: Array<{ action: string; target: unknown }> = [];
  const handle = workflowRoutes({ service: h.service, permissions: new KeyPermissionsService(h.db, async () => true), engine: h.engine, state, audited, auditedBy: [] });
  return {
    audited,
    as: (session) => { state.session = session; },
    post: (path, body) => handle(new Request(`http://localhost${path}`, { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json" } })),
    get: (path) => handle(new Request(`http://localhost${path}`)),
  };
}

const LOOK = { id: "look", type: "agent.prompt", config: { text: "A person was here" } };

describe("a run a person typed into the session of", () => {
  it("[TC-PDAUTO-151] says which session, what it was and when, and nowhere what the person wrote", async () => {
    const words = "the words the person wrote";
    const { h, runId, stopped } = await typedInto(twoPrompts(), { source: "prompt", tag: "relay-next", origin: "typed", text: words, prompt: words });
    expect(stopped).toEqual({
      leaseId: expect.any(String) as string, nodeId: "pick", hostId: HOST, hostLabel: "build-1", backend: "tmux", sessionKey: "$1", sessionName: "w1",
      intervenedAt: new Date(h.seconds() * 1000).toISOString(), intervenedBy: { source: "prompt", tag: "relay-next", origin: "typed" },
    });
    const door = doorOf(h);
    const page = await (await door.get(`/workflows/runs/${runId}`)).text();
    const answer = await (await door.post(`/workflows/runs/${runId}/leases/${stopped.leaseId}/acknowledge`, { seen: stopped.intervenedAt })).text();
    await h.turnEnds();
    const after = await (await door.get(`/workflows/runs/${runId}`)).text();
    expect(page).toContain(stopped.leaseId);
    expect(JSON.parse(answer)).toMatchObject({ run: { id: runId, stopped: [] } });
    for (const text of [page, answer, after, JSON.stringify(door.audited)]) expect(text).not.toContain(words);
    // A key made only to read is not told of it at all: it came from a host.
    const { h: again, runId: second } = await typedInto();
    const read = await again.service.getRun(ORG, second, PERSON);
    expect([read.stopped.length, runForReadKey(read).stopped]).toEqual([1, []]);
  });

  it("[TC-PDAUTO-152] types its next prompt once its owner lets it go on, and has not ended", async () => {
    const { h, runId, stopped } = await typedInto();
    const { run, acknowledged } = await letGoOn(h, runId, stopped);
    expect(acknowledged).toEqual(stopped);
    expect(run).toMatchObject({ status: "running", stopped: [] });
    await h.turnEnds();
    expect(h.prompts()).toEqual(["Fix the test", "Now commit it"]);
    expect(await h.run(runId)).toMatchObject({ status: "succeeded", code: null });
    // Nobody let the other one go on: it ends at its next prompt, and is not told to let go of what it holds.
    const alone = await typedInto();
    await alone.h.turnEnds();
    expect(alone.h.prompts()).toEqual(["Fix the test"]);
    expect(await alone.h.run(alone.runId)).toMatchObject({ status: "failed" });
    expect((await alone.h.steps(alone.runId)).get("second")).toMatchObject({ status: "failed", code: "LEASE_INTERVENED", message: "A person typed into this session through a pdmux terminal; a person can let the run go on from its page" });
  });

  it("[TC-PDAUTO-152] takes the word while it is paused, and after an answer that nothing stands it stays as it was", async () => {
    const { h, runId, stopped } = await typedInto();
    await h.service.pauseRun(ORG, runId, PERSON, (await h.run(runId)).revision);
    expect((await letGoOn(h, runId, stopped)).run).toMatchObject({ status: "paused", stopped: [] });
    const before = await h.run(runId);
    // Two people looked at the same page: the second one's word finds nothing to do.
    expect((await letGoOn(h, runId, stopped, ADMIN)).acknowledged).toBeNull();
    expect(await h.run(runId)).toMatchObject({ revision: before.revision, changes: before.changes });
    await h.service.resumeRun(ORG, runId, PERSON, before.revision);
    await h.turnEnds();
    expect(h.prompts()).toEqual(["Fix the test", "Now commit it"]);
    expect((await refusal(letGoOn(h, runId, stopped))).code).toBe("RUN_FINISHED");
  });

  it("[TC-PDAUTO-153] is let go on by its owner or an administrator, not by another member", async () => {
    const { h, runId, stopped } = await typedInto();
    expect(await refusal(letGoOn(h, runId, stopped, COLLEAGUE))).toMatchObject({ code: "WORKFLOW_FORBIDDEN", statusCode: 403 });
    expect((await h.service.getRun(ORG, runId, COLLEAGUE)).stopped).toEqual([stopped]);
    expect((await letGoOn(h, runId, stopped, ADMIN)).acknowledged).toEqual(stopped);
    expect((await h.service.getRun(ORG, runId, COLLEAGUE)).stopped).toEqual([]);
  });

  it("[TC-PDAUTO-154] is not let go on by a key of any tier, its owner's and an administrator's included, and each key is on record", async () => {
    const { h, runId, stopped } = await typedInto();
    const door = doorOf(h);
    const recorded: AuditEntry[] = [];
    const restore = setAuditRecorder({ record: async (entry) => { recorded.push(entry); }, recordLater: (entry) => { recorded.push(entry); } });
    for (const tier of ["read", "write", "admin"] as const) {
      for (const scopes of [[], ["workflow:approve"]]) {
        const identity = { keyId: `key-${tier}`, name: "deploy script", userId: "owner", tier, scopes, organizationId: ORG };
        door.as({ user: { id: "owner", name: "Owner", role: "admin" }, session: apiKeySessionRecord(identity as never, new Date(Date.now() + 60_000)), apiKey: identity });
        const refused = await door.post(`/workflows/runs/${runId}/leases/${stopped.leaseId}/acknowledge`, { seen: stopped.intervenedAt });
        expect([tier, refused.status, await refused.json()]).toMatchObject([tier, 403, { error: { code: "APPROVAL_NEEDS_PERSON" } }]);
      }
    }
    restore();
    // Each key asked twice, and has one row (TC-PDMCP-207).
    expect(recorded.map(({ action, targetId, metadata }) => [action, targetId, (metadata as Json).about])).toEqual(["key-read", "key-write", "key-admin"].map((id) => ["key.permission.refused", id, { type: "workflow-run", id: runId }]));
    expect(door.audited).toEqual([]);
    // The service says the same to whoever comes past the route (MCP acts as its key's person).
    const viaKey = { kind: "mcp", id: "tok-1", name: "laptop", mayApprove: true } as unknown as WorkflowActor["viaKey"];
    for (const actor of [{ ...ADMIN, person: undefined }, { ...ADMIN, viaKey }, { ...PERSON, person: false }] as WorkflowActor[]) {
      expect(await refusal(letGoOn(h, runId, stopped, actor))).toMatchObject({ code: "APPROVAL_NEEDS_PERSON", statusCode: 403 });
    }
    expect((await h.service.getRun(ORG, runId, PERSON)).stopped).toEqual([stopped]);
    await h.turnEnds();
    expect(h.prompts()).toEqual(["Fix the test"]);
  });

  it("[TC-PDAUTO-155] stays stopped when the person typed again after the page was read, and says when", async () => {
    const { h, runId, stopped } = await typedInto();
    h.clock.now += 3_000;
    await h.beat({ humanInputAt: h.seconds(), humanInputBy: { source: "prompt" } as never });
    const later = new Date(h.seconds() * 1000).toISOString();
    expect(await refusal(letGoOn(h, runId, stopped))).toMatchObject({ code: "LEASE_INTERVENED", statusCode: 409, details: { intervenedAt: later, intervenedBy: { source: "prompt" } } });
    const run = await h.service.getRun(ORG, runId, PERSON);
    expect(run).toMatchObject({ changes: [], stopped: [{ intervenedAt: later }] });
    // Read again, it is theirs to let pass.
    expect((await letGoOn(h, runId, run.stopped[0]!)).run.stopped).toEqual([]);
  });

  it("[TC-PDAUTO-155] takes no word about typing still to come, and needs a time", async () => {
    const { h, runId, stopped } = await typedInto();
    const door = doorOf(h);
    const path = `/workflows/runs/${runId}/leases/${stopped.leaseId}/acknowledge`;
    for (const body of [{}, { seen: "yesterday" }, { seen: 5 }, { seen: stopped.intervenedAt, all: true }]) expect((await door.post(path, body)).status).toBe(400);
    expect((await door.post(path, { seen: "2099-01-01T00:00:00.000Z" })).status).toBe(200);
    expect((await h.run(runId)).changes).toMatchObject([{ action: "acknowledge", seen: stopped.intervenedAt }]);
    h.clock.now += 2_000;
    await h.beat({ humanInputAt: h.seconds(), humanInputBy: { source: "keys" } });
    expect((await h.service.getRun(ORG, runId, PERSON)).stopped).toMatchObject([{ intervenedAt: new Date(h.seconds() * 1000).toISOString() }]);
  });

  it("[TC-PDAUTO-156] is not let go on under another run's lease or from another organization, and that lease stays stopped", async () => {
    const { h, runId, stopped } = await typedInto();
    const slots = new AutomationSlots(h.db, h.db.getRepository(AutomationSlot), () => h.clock.now);
    const OTHER = "personal:other";
    const at = new Date(h.seconds() * 1000);
    const held = async (organizationId: string, holder: string | null, sessionKey: string): Promise<string> => {
      const leaseId = randomUUID();
      await slots.claim([{ resource: `lease:${HOST}/tmux/${sessionKey}`, organizationId, hostId: HOST, kind: "lease", holderId: leaseId, ownerId: "owner", runId: holder, expiresAt: new Date(h.clock.now + 60_000) }]);
      const slot = await slots.byHolder(leaseId, "lease");
      await slots.markIntervened(slot!.id, at, { source: "keys" });
      return leaseId;
    };
    // Another run's; one a tool holds for no run; another organization's, even under this run's id; and no lease at all.
    for (const leaseId of [await held(ORG, randomUUID(), "$2"), await held(ORG, null, "$3"), await held(OTHER, runId, "$4"), "no-such-lease"]) {
      expect(await refusal(letGoOn(h, runId, { leaseId, intervenedAt: at.toISOString() }))).toMatchObject({ code: "LEASE_NOT_FOUND", statusCode: 409 });
      if (leaseId !== "no-such-lease") expect((await slots.byHolder(leaseId, "lease"))?.intervenedAt).toEqual(at);
    }
    // A lease under this run's id that no pick of it took is not its session either.
    const stray = await held(ORG, runId, "$5");
    expect(await refusal(letGoOn(h, runId, { leaseId: stray, intervenedAt: at.toISOString() }))).toMatchObject({ code: "LEASE_NOT_FOUND" });
    expect((await h.service.getRun(ORG, runId, PERSON)).stopped).toEqual([stopped]);
    expect(await refusal(h.service.acknowledgeLease(OTHER, runId, stopped.leaseId, ADMIN, new Date(stopped.intervenedAt)))).toMatchObject({ code: "RUN_NOT_FOUND", statusCode: 404 });
    expect((await h.run(runId)).changes).toBeNull();
  });

  it("[TC-PDAUTO-157] does not take its wait's intervened branch for typing a person let it go on after", async () => {
    const { h, runId, stopped } = await typedInto(twoPrompts([LOOK], [["turn", "look", "intervened"]]));
    await letGoOn(h, runId, stopped);
    await h.turnEnds();
    expect((await h.steps(runId)).get("turn")).toMatchObject({ status: "succeeded", branch: "idle", output: { humanInputAt: stopped.intervenedAt, humanInputBy: { source: "keys" } } });
    expect(h.prompts()).toEqual(["Fix the test", "Now commit it"]);
  });

  it("[TC-PDAUTO-157] nor when the person says so while the wait is looking at the ended turn", async () => {
    const { h, runId, stopped } = await typedInto(twoPrompts([LOOK], [["turn", "look", "intervened"]]));
    // The engine asks this between reading the run and settling the wait.
    const asked = h.dispatches.personAnsweredSince.bind(h.dispatches);
    h.clock.now += 1_000;
    await h.beat({ state: "busy", since: h.seconds() });
    // Only the look that finds the turn ended counts: one before it would read the word from the run as usual.
    let said = false;
    h.dispatches.personAnsweredSince = async (...args) => {
      if (!said) {
        said = true;
        await letGoOn(h, runId, stopped);
      }
      return asked(...args);
    };
    h.clock.now += 2_000;
    await h.beat({ state: "idle", since: h.seconds() });
    expect(said).toBe(true);
    expect((await h.steps(runId)).get("turn")).toMatchObject({ branch: "idle" });
    expect(h.prompts()).toEqual(["Fix the test", "Now commit it"]);
  });

  it("[TC-PDAUTO-157] sends a task's reminder again after that typing, and not while it stands", async () => {
    const files = { list: async () => ({ entries: [] }) } as unknown as EngineDependencies["files"];
    const task = flow(
      [
        { id: "pick", type: "session.pick", config: { want: "idle", program: "claude" } },
        { id: "task", type: "agent.task", config: { text: "Fix it and write the result to {{ task.resultPath }}", result: "line", outcomes: [{ name: "done", pattern: "^DONE" }], nudges: 1, nudge: "Write the result file" } },
      ],
      [["start", "pick"], ["pick", "task"]],
    );
    const asked = await typedInto(task, { source: "keys" }, { files });
    await letGoOn(asked.h, asked.runId, asked.stopped);
    await asked.h.turnEnds();
    expect(asked.h.prompts().slice(1)).toEqual(["Write the result file"]);
    const alone = await typedInto(task, { source: "keys" }, { files });
    await alone.h.turnEnds();
    expect(alone.h.prompts()).toHaveLength(1);
    expect((await alone.h.steps(alone.runId)).get("task")).toMatchObject({ status: "succeeded", branch: "no-result" });
  });

  it("[TC-PDAUTO-158] stops again when the person types again after that", async () => {
    const { h, runId, stopped } = await typedInto();
    await letGoOn(h, runId, stopped);
    // The same typing, reported on every beat, stops nothing.
    await h.beat({});
    expect((await h.service.getRun(ORG, runId, PERSON)).stopped).toEqual([]);
    h.clock.now += 4_000;
    await h.beat({ humanInputAt: h.seconds(), humanInputBy: { source: "keys" } });
    expect((await h.service.getRun(ORG, runId, PERSON)).stopped).toMatchObject([{ leaseId: stopped.leaseId, intervenedAt: new Date(h.seconds() * 1000).toISOString() }]);
    expect(h.stops).toHaveLength(2);
    await h.turnEnds();
    expect(h.prompts()).toEqual(["Fix the test"]);
    expect((await h.steps(runId)).get("second")).toMatchObject({ code: "LEASE_INTERVENED" });
  });

  it("[TC-PDAUTO-158] and its wait takes intervened for the typing after that", async () => {
    const { h, runId, stopped } = await typedInto(twoPrompts([LOOK], [["turn", "look", "intervened"]]));
    await letGoOn(h, runId, stopped);
    h.clock.now += 4_000;
    await h.beat({ humanInputAt: h.seconds(), humanInputBy: { source: "keys" } });
    await h.turnEnds();
    expect((await h.steps(runId)).get("turn")).toMatchObject({ branch: "intervened" });
    expect(h.prompts()).toEqual(["Fix the test", "A person was here"]);
  });

  it("[TC-PDAUTO-159] takes intervened by itself as before when nobody says anything, also in a later wait on the same typing", async () => {
    const { h, runId } = await typedInto(twoPrompts(
      [{ id: "again", type: "agent.wait" }, LOOK, { id: "plain", type: "agent.prompt", config: { text: "Nobody was here" } }],
      [["turn", "again", "intervened"], ["again", "look", "intervened"], ["again", "plain"]],
    ));
    await h.turnEnds();
    const steps = await h.steps(runId);
    expect([steps.get("turn")?.branch, steps.get("again")?.branch]).toEqual(["intervened", "intervened"]);
    // The branch may type: the run saw the typing when it took it, and nobody's word is on its record.
    expect(h.prompts()).toEqual(["Fix the test", "A person was here"]);
    expect((await h.run(runId)).changes).toBeNull();
  });

  it("[TC-PDAUTO-160] keeps who let it go on, when and for which session, on the run and in the audit log", async () => {
    const { h, runId, stopped } = await typedInto(twoPrompts(), { source: "prompt", tag: "relay-next", origin: "typed" });
    const door = doorOf(h);
    const path = `/workflows/runs/${runId}/leases/${stopped.leaseId}/acknowledge`;
    const before = await h.run(runId);
    expect((await door.post(path, { seen: stopped.intervenedAt })).status).toBe(200);
    expect((await h.run(runId)).changes).toEqual([{ action: "acknowledge", nodeId: "pick", seen: stopped.intervenedAt, at: new Date(h.clock.now).toISOString(), byId: "owner", byName: "Owner", revision: before.revision + 1 }]);
    const { workflowId } = before;
    const row = { action: "workflow.lease.acknowledge", target: { type: "workflow-run", id: runId, metadata: { workflowId, nodeId: "pick", hostId: HOST, backend: SESSION.backend, sessionKey: SESSION.sessionKey, intervenedAt: stopped.intervenedAt, source: "prompt", tag: "relay-next" } } };
    expect(door.audited).toEqual([row]);
    // Said again with nothing standing: answered, and neither record says somebody did something.
    expect((await door.post(path, { seen: stopped.intervenedAt })).status).toBe(200);
    expect([door.audited.length, (await h.run(runId)).changes?.length]).toEqual([1, 1]);
  });

  it("[TC-PDAUTO-160] keeps the word when the run moves on at the same moment", async () => {
    const { h, runId, stopped } = await typedInto();
    // Somebody pauses the run between the engine's read of it and its write.
    const runs = h.db.getRepository(WorkflowRun);
    const read = runs.findOneOrFail.bind(runs);
    let paused = false;
    runs.findOneOrFail = async (options) => {
      const row = await read(options);
      if (!paused) {
        paused = true;
        await h.service.pauseRun(ORG, runId, PERSON, row.revision);
      }
      return row;
    };
    expect((await letGoOn(h, runId, stopped)).run).toMatchObject({ status: "paused", stopped: [] });
    runs.findOneOrFail = read;
    expect(paused).toBe(true);
    expect((await h.run(runId)).changes?.map((change) => change.action)).toEqual(["pause", "acknowledge"]);
  });
});

describe("[TC-PDAUTO-157] what a person let a run go on after", () => {
  it("is the latest of their words about that session, and nothing else on the run's record", () => {
    const change = { at: "", byId: "a", byName: "A", revision: 1 };
    expect(acknowledgedUpTo(null, { nodeId: "pick", pass: 0 })).toBeNull();
    expect(acknowledgedUpTo([
      { ...change, action: "acknowledge", nodeId: "pick", seen: "2026-12-16T00:00:09.000Z" },
      { ...change, action: "acknowledge", nodeId: "pick", seen: "2026-12-16T00:00:05.000Z" },
      { ...change, action: "acknowledge", nodeId: "other", seen: "2026-12-16T00:01:00.000Z" },
      { ...change, action: "pause" },
    ], { nodeId: "pick", pass: 0 })).toBe(Date.parse("2026-12-16T00:00:09.000Z"));
  });

  it("[TC-PDAUTO-532] in a repeat group is said of the session of one pass, or of each where the record names none", () => {
    const change = { at: "", byId: "a", byName: "A", revision: 1 };
    const at = (seconds: number): string => `2026-12-16T00:00:0${seconds}.000Z`;
    const changes = [
      { ...change, action: "acknowledge" as const, nodeId: "pick", pass: 1, seen: at(9) },
      { ...change, action: "retry" as const, nodeId: "build", typed: [{ nodeId: "pick", pass: 2, seen: at(4) }, { nodeId: "pick", seen: at(2) }] },
    ];
    expect([1, 2, 3].map((pass) => acknowledgedUpTo(changes, { nodeId: "pick", pass }))).toEqual([9, 4, 2].map((seconds) => Date.parse(at(seconds))));
  });
});
