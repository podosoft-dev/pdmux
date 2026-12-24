import { afterEach, describe, expect, it } from "bun:test";

import { cleanFixtures, fixture, ORG, withKey, type Fixture } from "../workflows/workflow-http.fixture";
import { WorkflowAi } from "./workflow-ai.entity";

/** The AIs a scope names, over the routes a screen and a key use. */
afterEach(cleanFixtures);

type Json = Record<string, unknown>;
type Answer = Json & { status: number; code: string | undefined; error?: { details?: Json } };

export async function ask(f: Fixture, method: "GET" | "POST" | "PUT" | "DELETE", path: string, body: Json = {}): Promise<Answer> {
  const text = JSON.stringify(body);
  const response = await (method === "GET" ? f.get(path) : method === "DELETE" ? f.delete(path) : method === "PUT" ? f.put(path, text) : f.handle(path, text));
  const answer = (await response.json()) as Json & { error?: { code: string } };
  return { ...answer, status: response.status, code: answer.error?.code } as Answer;
}
const add = (f: Fixture, key: string, spec: Json = { program: "claude", model: "opus" }, kind = "ai"): Promise<Answer> => ask(f, "POST", "/ais", { key, kind, label: key, spec });
const problems = (answer: Answer): unknown => (answer.error?.details?.problems as Array<{ field: string; code: string }>).map(({ field, code }) => `${field} ${code}`);

describe("[TC-PDAUTO-727] AIs and lists of them", () => {
  it("[TC-PDAUTO-727] are added, changed, switched off and deleted, with what was there before in the audit log", async () => {
    const f = await fixture();
    const model = "a-model/nobody-lists:v9";
    expect(await add(f, "top", { program: "codex", model, effort: "high", maxConcurrent: 3 })).toMatchObject({ status: 201, ai: { key: "top", enabled: true, revision: 1, programMissing: false, workflowCount: 0, inUse: 0, resting: null }, uses: { lists: [], workflows: [] } });
    expect(await add(f, "all", { members: ["top"] }, "list")).toMatchObject({ status: 201, ai: { spec: { members: ["top"], minLeftPct: 5, whenBusy: "wait", whenNone: "stop" } } });
    expect(await ask(f, "PUT", "/ais/top", { label: "Best", spec: { program: "claude" } })).toMatchObject({ status: 200, ai: { label: "Best", spec: { program: "claude" }, revision: 2 } });
    expect(await ask(f, "PUT", "/ais/all", { enabled: false })).toMatchObject({ status: 200, ai: { enabled: false, spec: { members: ["top"] }, revision: 2 } });
    expect(((await ask(f, "GET", "/ais")).ais as Json[]).map(({ key, enabled }) => [key, enabled])).toEqual([["all", false], ["top", true]]);
    expect(await ask(f, "DELETE", "/ais/top?confirm=true")).toMatchObject({ status: 200, key: "top", lists: ["all"] });
    expect((await ask(f, "GET", "/ais")).ais).toMatchObject([{ key: "all", revision: 3, spec: { members: [] } }]);
    expect(f.audited.map(({ action }) => action)).toEqual(["ai.create", "ai.create", "ai.update", "ai.update", "ai.delete"]);
    expect(f.audited[2]!.target).toMatchObject({ type: "ai", label: "top", metadata: { before: { label: "top", spec: { program: "codex", model } }, after: { label: "Best", spec: { program: "claude" } } } });
  });

  it("[TC-PDAUTO-727] are refused by what is wrong, and nothing is stored", async () => {
    const f = await fixture();
    await add(f, "top");
    await add(f, "all", { members: ["top"] }, "list");
    const cases: Array<[Json, string, string[]]> = [
      [{ program: "nobody" }, "ai", ["program AI_PROGRAM_UNKNOWN"]],
      [{ program: "claude", model: "has a space", maxConcurrent: 51 }, "ai", ["model AI_VALUE_INVALID", "maxConcurrent AI_VALUE_INVALID"]],
      [{ program: "claude", maxConcurrent: 0 }, "ai", ["maxConcurrent AI_VALUE_INVALID"]],
      // The step says whether the CLI asks; an AI's settings may not.
      [{ program: "claude", permissionMode: "bypass" }, "ai", ["permissionMode AI_FIELD_UNKNOWN"]],
      [{ program: "opencode", effort: "high" }, "ai", ["effort AI_EFFORT_UNSUPPORTED"]],
      [{ members: ["all", "gone", "top", "top"] }, "list", ["members[0] AI_MEMBER_UNKNOWN", "members[1] AI_MEMBER_UNKNOWN", "members[3] AI_MEMBER_TWICE"]],
      [{ members: Array(9).fill("top"), minLeftPct: 51, whenBusy: "no", whenNone: "no" }, "list", ["members AI_VALUE_INVALID", "minLeftPct AI_VALUE_INVALID", "whenBusy AI_VALUE_INVALID", "whenNone AI_VALUE_INVALID"]],
    ];
    for (const [spec, kind, said] of cases) {
      const answer = await add(f, "next", spec, kind);
      expect([answer.status, answer.code, problems(answer)]).toEqual([400, "AI_INVALID", said]);
    }
    expect(problems(await ask(f, "POST", "/ais", { key: "Top", kind: "x", label: " " }))).toEqual(["key AI_KEY_INVALID", "kind AI_KIND_INVALID", "label AI_LABEL_INVALID"]);
    // The database takes no NUL and no half of a character.
    for (const label of ["a\u0000", "\ud83d"]) expect((await ask(f, "POST", "/ais", { key: "next", kind: "ai", label, spec: { program: "claude" } })).status).toBe(400);
    // One name means one thing, whichever of the two it is.
    expect((await add(f, "top", { members: [] }, "list")).code).toBe("AI_KEY_TAKEN");
    expect((await ask(f, "PUT", "/ais/top", { key: "other" })).code).toBe("AI_KEY_IMMUTABLE");
    expect((await ask(f, "PUT", "/ais/none", { enabled: false })).code).toBe("AI_UNKNOWN");
    expect((await ask(f, "POST", "/ais", { key: "x", secret: 1 })).code).toBe("VALIDATION_ERROR");
    expect(await f.db.getRepository(WorkflowAi).count()).toBe(2);
  });

  it("[TC-PDAUTO-727] a scope names 64 of them", async () => {
    const f = await fixture();
    for (let n = 0; n < 64; n++) expect((await add(f, `ai-${n}`)).status).toBe(201);
    expect((await add(f, "ai-64")).code).toBe("AI_LIMIT");
  });

  it("[TC-PDAUTO-727] changes made at the same moment are all kept", async () => {
    const f = await fixture();
    await add(f, "top");
    await Promise.all([ask(f, "PUT", "/ais/top", { label: "Best" }), ask(f, "PUT", "/ais/top", { spec: { program: "codex" } })]);
    expect((await ask(f, "GET", "/ais")).ais).toMatchObject([{ label: "Best", spec: { program: "codex" }, revision: 3 }]);
  });
});

describe("[TC-PDAUTO-727] two people at one AI", () => {
  it("[TC-PDAUTO-727] the later one is refused when it says what it was changed from, and nothing is stored", async () => {
    const f = await fixture();
    await add(f, "top");
    expect(await ask(f, "PUT", "/ais/top", { revision: 1, label: "Mine" })).toMatchObject({ status: 200, ai: { revision: 2 } });
    for (const revision of [1, 3]) expect(await ask(f, "PUT", "/ais/top", { revision, label: "Theirs" })).toMatchObject({ status: 409, code: "AI_CHANGED" });
    expect(problems(await ask(f, "PUT", "/ais/top", { revision: "2", label: "Theirs" }))).toEqual(["revision AI_VALUE_INVALID"]);
    expect((await ask(f, "GET", "/ais")).ais).toMatchObject([{ label: "Mine", revision: 2 }]);
    // Both at the same moment: one of them, not both.
    const both = await Promise.all(["a", "b"].map((label) => ask(f, "PUT", "/ais/top", { revision: 2, label })));
    expect(both.map(({ status }) => status).sort()).toEqual([200, 409]);
    // A caller that read nothing first is answered as before; a new one has no revision to be from.
    expect((await ask(f, "PUT", "/ais/top", { label: "Any" })).status).toBe(200);
    expect((await ask(f, "POST", "/ais", { key: "next", kind: "ai", label: "N", spec: { program: "claude" }, revision: 1 })).code).toBe("VALIDATION_ERROR");
  });

  it("[TC-PDAUTO-727] a list that is changed while its AI is deleted keeps that change", async () => {
    const f = await fixture();
    for (const key of ["one", "two"]) await add(f, key);
    await add(f, "all", { members: ["one"] }, "list");
    const { manager } = f.db;
    const transaction = manager.transaction.bind(manager);
    let done = false;
    // Between the read and the write of the deletion, somebody adds another to the list.
    (f.db as unknown as { transaction: unknown }).transaction = async (work: never) => {
      if (!done) {
        done = true;
        expect((await ask(f, "PUT", "/ais/all", { spec: { members: ["one", "two"] } })).status).toBe(200);
      }
      return transaction(work);
    };
    expect(await ask(f, "DELETE", "/ais/one?confirm=true")).toMatchObject({ status: 200, lists: ["all"] });
    expect((await ask(f, "GET", "/ais")).ais).toMatchObject([{ key: "all", spec: { members: ["two"] }, revision: 3 }, { key: "two" }]);
  });

  it("[TC-PDAUTO-727] one that somebody else deletes in that moment is unknown to the second", async () => {
    const f = await fixture();
    await add(f, "one");
    const transaction = f.db.transaction.bind(f.db) as (work: never) => Promise<unknown>;
    let done = false;
    (f.db as unknown as { transaction: unknown }).transaction = async (work: never) => {
      if (!done) {
        done = true;
        expect((await ask(f, "DELETE", "/ais/one")).status).toBe(200);
      }
      return transaction(work);
    };
    expect(await ask(f, "DELETE", "/ais/one")).toMatchObject({ status: 404 });
  });
});

describe("[TC-PDAUTO-809] who may change the AIs", () => {
  it("[TC-PDAUTO-809] an administrator and an admin key; a member and any other key only read", async () => {
    const f = await fixture();
    f.state.session = { user: { id: "boss", role: "user" }, session: { activeOrganizationId: "org-1" }, organizationRole: "admin" };
    const person = f.state.session;
    withKey(f, "k0", "robot", [], "admin");
    expect((await add(f, "top")).status).toBe(201);
    const tries = async (): Promise<unknown[]> => [
      (await ask(f, "GET", "/ais")).status, (await ask(f, "GET", "/ais/top/uses")).status,
      (await add(f, "next")).status, (await ask(f, "PUT", "/ais/top", { enabled: false })).status, (await ask(f, "DELETE", "/ais/top")).status,
      (await ask(f, "POST", "/ais/top/rested")).status,
    ];
    for (const tier of ["read", "write"] as const) {
      withKey(f, "k1", "robot", [], tier);
      expect([tier, ...(await tries())]).toEqual([tier, 200, 200, 403, 403, 403, 403]);
    }
    // A member of an organization: theirs is not `ORG`, where the owner is alone.
    f.state.session = { ...person, user: { id: "member", role: "user" }, organizationRole: "member" };
    await f.db.getRepository(WorkflowAi).update({ key: "top" }, { organizationId: "org-1" });
    expect(await tries()).toEqual([200, 200, 403, 403, 403, 403]);
    expect(await f.db.getRepository(WorkflowAi).findOneByOrFail({ key: "top" })).toMatchObject({ enabled: true, revision: 1 });
  });

  it("[TC-PDAUTO-809] another scope's AI is answered like one that is not there", async () => {
    const f = await fixture();
    await add(f, "top");
    await f.db.getRepository(WorkflowAi).update({ key: "top" }, { organizationId: "org-2" });
    expect((await ask(f, "GET", "/ais")).ais).toEqual([]);
    const answers = [await ask(f, "GET", "/ais/top/uses"), await ask(f, "PUT", "/ais/top", { enabled: false }), await ask(f, "DELETE", "/ais/top?confirm=true"), await ask(f, "POST", "/ais/top/rested")];
    expect(answers.map(({ status, code }) => [status, code])).toEqual(Array(4).fill([404, "AI_UNKNOWN"]));
    // Nor is it one of a list's, and its name is free here.
    expect(problems(await add(f, "all", { members: ["top"] }, "list"))).toEqual(["members[0] AI_MEMBER_UNKNOWN"]);
    expect((await add(f, "top")).status).toBe(201);
  });
});

describe("[TC-PDAUTO-729] what uses an AI", () => {
  const step = (id: string, ai: string): Json => ({ id, type: "session.pick", position: { x: 0, y: 0 }, config: { want: "shell", ai } });
  const flowOf = (name: string, ...picks: Json[]): Json => ({
    schema: "pdmux.workflow/v1", name, inputs: [], nodes: [{ id: "start", type: "trigger.manual", position: { x: 0, y: 0 }, config: {} }, ...picks],
    edges: picks.map((pick, n) => ({ id: `e${n}`, from: n === 0 ? "start" : picks[n - 1]!.id, to: pick.id, when: "success" })),
  });

  it("[TC-PDAUTO-729] is said before it is switched off or deleted, which then takes a confirmation", async () => {
    const f = await fixture();
    for (const key of ["one", "two", "free"]) await add(f, key);
    await add(f, "hard", { members: ["one", "two"] }, "list");
    const saved = await f.service.create(ORG, { id: "owner", name: "Owner", canManage: true }, flowOf("Ship", step("a", "one"), step("b", "hard"), step("c", "two")));
    await f.service.create("org-2", { id: "x", name: "X", canManage: true }, flowOf("Theirs", step("a", "one")));
    const uses = { lists: ["hard"], workflows: [{ id: saved.id, name: "Ship", enabled: saved.enabled, steps: [{ nodeId: "a", name: "one", othersLeft: false }, { nodeId: "b", name: "hard", othersLeft: true }] }] };
    const { status: _status, code: _code, ...said } = await ask(f, "GET", "/ais/one/uses");
    expect(said).toEqual(uses as never);
    for (const answer of [await ask(f, "PUT", "/ais/one", { enabled: false }), await ask(f, "DELETE", "/ais/one")]) expect([answer.status, answer.code, answer.error?.details]).toEqual([409, "AI_IN_USE", { uses }]);
    expect(((await ask(f, "GET", "/ais")).ais as Json[]).map(({ key, enabled, workflowCount }) => [key, enabled, workflowCount])).toEqual([["free", true, 0], ["hard", true, 1], ["one", true, 1], ["two", true, 1]]);
    // Any other change needs none, nor does one that nothing uses.
    expect([(await ask(f, "PUT", "/ais/one", { label: "x" })).status, (await ask(f, "PUT", "/ais/free", { enabled: false })).status, (await ask(f, "DELETE", "/ais/free")).status]).toEqual([200, 200, 200]);
    expect((await ask(f, "PUT", "/ais/one", { enabled: false, confirm: true })).status).toBe(200);
    expect((await ask(f, "GET", "/ais/two/uses")).workflows).toMatchObject([{ steps: [{ nodeId: "b", othersLeft: false }, { nodeId: "c", othersLeft: false }] }]);
    expect(await ask(f, "DELETE", "/ais/one?confirm=true")).toMatchObject({ status: 200, lists: ["hard"] });
    // Added again under that name, it is used by the workflow that still has it, and the answer says so.
    expect(await add(f, "one")).toMatchObject({ status: 201, uses: { lists: [], workflows: [{ name: "Ship", steps: [{ nodeId: "a" }] }] } });
  });
});
