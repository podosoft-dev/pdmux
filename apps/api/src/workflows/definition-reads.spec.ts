import { afterEach, describe, expect, it } from "bun:test";

import { boxesMeet, boxesOf, WORKFLOW_SCHEMA, type WorkflowDefinition } from "@pdmux/core";

import { definitionForReadKey, definitionForSharedReader } from "./run-redaction";
import { cleanTeamFixtures, teamFixture } from "./team-workflow.fixture";
import { cleanFixtures, fixture, mcpOf, withKey, type Fixture } from "./workflow-http.fixture";

/*
 * A team that keeps its definitions in git saves a file and reads it back. What it wrote is what it
 * reads, a read can leave the cards' places out, and a save that names none moves no card.
 */
afterEach(async () => {
  await cleanFixtures();
  await cleanTeamFixtures();
});

type Raw = Record<string, unknown> & { nodes: Array<Record<string, unknown>>; edges: Array<Record<string, unknown>> };

/** A definition as a person writes it in a file: no position, and one input that says `required: false`. */
const file = (extra: Partial<Raw> = {}): Raw => ({
  schema: WORKFLOW_SCHEMA,
  name: "From git",
  inputs: [
    { key: "issue", label: "Issue", type: "string", required: true },
    { key: "branch", label: "Branch", type: "string", required: false, default: "main" },
    { key: "note", label: "Note", type: "text" },
  ],
  nodes: [
    { id: "start", type: "trigger.manual", config: {} },
    { id: "work", type: "agent.run", config: { prompt: "Fix {{ inputs.issue }}", timeLimitMinutes: 30, hostId: "00000000-0000-4000-8000-000000000001", cwd: "/srv/app" } },
    { id: "loop", type: "repeat", config: { max: 3 } },
    { id: "check", type: "notify", group: "loop", config: { title: "Check" } },
    { id: "tell", type: "notify", config: { title: "Done" } },
  ],
  edges: [
    { id: "e1", from: "start", to: "work", when: "success" },
    { id: "e2", from: "work", to: "loop", when: "success" },
    { id: "e3", from: "check", to: "loop", when: "success" },
    { id: "e4", from: "loop", to: "tell", when: "done" },
  ],
  ...extra,
});

interface Saved {
  id: string;
  currentVersion: number;
  definition: WorkflowDefinition;
}

const save = async (f: Fixture, definition: unknown): Promise<Saved> => {
  const response = await f.handle("/workflows", JSON.stringify({ definition }));
  expect(response.status, await response.clone().text()).toBe(201);
  return (await response.json()) as Saved;
};
const put = async (f: Fixture, id: string, definition: unknown): Promise<Saved> => {
  const response = await f.put(`/workflows/${id}`, JSON.stringify({ definition }));
  expect(response.status, await response.clone().text()).toBe(200);
  return (await response.json()) as Saved;
};
const read = async <T>(f: Fixture, path: string): Promise<T> => {
  const response = await f.get(path);
  expect(response.status, path).toBe(200);
  return (await response.json()) as T;
};
const placesOf = (definition: { nodes: ReadonlyArray<{ id: string; position: unknown }> }): Record<string, unknown> => Object.fromEntries(definition.nodes.map((node) => [node.id, node.position]));
/** The same nodes with nothing said about where they stand. */
const bare = (definition: { nodes: readonly object[] }): unknown => ({ ...definition, nodes: definition.nodes.map((node) => { const { position: _position, ...rest } = node as Record<string, unknown>; return rest; }) });

describe("[TC-PDAUTO-513] an input saved with required: false reads back with it", () => {
  it("on every read, and the same definition saved again makes no version", async () => {
    const f = await fixture();
    const { id, definition } = await save(f, file());
    const inputs = file().inputs;
    expect(definition.inputs as unknown).toEqual(inputs);
    expect((await read<{ workflow: Saved }>(f, `/workflows/${id}`)).workflow.definition.inputs as unknown).toEqual(inputs);
    expect((await read<{ definition: WorkflowDefinition }>(f, `/workflows/${id}/versions/1`)).definition.inputs as unknown).toEqual(inputs);
    const exported = await read<WorkflowDefinition>(f, `/workflows/${id}/export`);
    expect(exported.inputs as unknown).toEqual(inputs);
    expect((await put(f, id, exported)).currentVersion).toBe(1);
    expect((await put(f, id, file())).currentVersion).toBe(1);
    expect((await read<{ versions: unknown[] }>(f, `/workflows/${id}/versions`)).versions).toHaveLength(1);
    // An input that says nothing stays so, and the two are not the same file.
    expect((await put(f, id, file({ inputs: [{ key: "issue", label: "Issue", type: "string", required: true }, { key: "branch", label: "Branch", type: "string", default: "main" }, { key: "note", label: "Note", type: "text" }] }))).currentVersion).toBe(2);
  });
});

describe("[TC-PDAUTO-514] a read with positions=omit leaves out where the cards stand and nothing else", () => {
  it("is the file that was saved, on the workflow, a version and the export, and the plain reads are as they were", async () => {
    const f = await fixture();
    const { id, definition } = await save(f, file());
    const paths = [`/workflows/${id}`, `/workflows/${id}/versions/1`, `/workflows/${id}/export`];
    const definitionOf = async (path: string): Promise<unknown> => {
      const answer = await read<Record<string, unknown>>(f, path);
      return (answer.workflow as Saved | undefined)?.definition ?? answer.definition ?? answer;
    };
    for (const path of paths) {
      expect(await definitionOf(path), path).toEqual(definition);
      expect(await definitionOf(`${path}?positions=omit`), path).toEqual(file());
    }
    // Beside the definition the workflow reads the same.
    const whole = await read<{ workflow: Saved }>(f, paths[0]!);
    const without = await read<{ workflow: Saved }>(f, `${paths[0]}?positions=omit`);
    expect({ ...without.workflow, definition }).toEqual(whole.workflow);
    // A laid-out workflow still says that it is, and its export is still a file.
    const auto = await save(f, file({ name: "Auto", layout: "auto" }));
    const response = await f.get(`/workflows/${auto.id}/export?positions=omit`);
    expect(await response.json()).toEqual(file({ name: "Auto", layout: "auto" }));
    expect(response.headers.get("content-disposition")).toContain(`workflow-${auto.id}.json`);
  });

  it("refuses any other value", async () => {
    const f = await fixture();
    const { id } = await save(f, file());
    for (const path of [`/workflows/${id}`, `/workflows/${id}/versions/1`, `/workflows/${id}/export`]) {
      for (const query of ["positions=keep", "positions=", "positions=OMIT", "positions=true"]) {
        const refused = await f.get(`${path}?${query}`);
        expect(refused.status, `${path}?${query}`).toBe(400);
        expect(await refused.json()).toEqual({ error: { code: "VALIDATION_ERROR" } });
      }
    }
  });

  it("is the same over MCP's export, where it is an option too", async () => {
    const f = await fixture();
    const { id, definition } = await save(f, file());
    const mcp = mcpOf(f, "admin");
    expect(await mcp.workflowExport(id)).toEqual(definition);
    expect(await mcp.workflowExport(id, 1, "omit")).toEqual(file());
  });

  it("shows a read-tier key and a member of a share no more than they see without it", async () => {
    const f = await fixture();
    const { id, definition } = await save(f, file());
    const told = bare(definitionForReadKey(definition));
    expect(JSON.stringify(told)).not.toContain("Fix {{");
    withKey(f, "key-1", "reader", [], "read");
    expect((await read<{ workflow: Saved }>(f, `/workflows/${id}?positions=omit`)).workflow.definition as unknown).toEqual(told);
    expect((await read<{ definition: unknown }>(f, `/workflows/${id}/versions/1?positions=omit`)).definition).toEqual(told);
    expect(await read<unknown>(f, `/workflows/${id}/export?positions=omit`)).toEqual(told);
    expect(await mcpOf(f, "read").workflowExport(id, undefined, "omit")).toEqual(told);

    const team = await teamFixture();
    const shared = await team.save(file());
    await team.share(shared, "view");
    team.as("member");
    const member = bare(definitionForSharedReader(definition));
    expect(JSON.stringify(member)).not.toContain("/srv/app");
    for (const path of [`/workflows/${shared}`, `/workflows/${shared}/versions/1`]) {
      const answer = (await (await team.request("GET", `${path}?positions=omit`)).json()) as { workflow?: Saved; definition?: unknown };
      expect((answer.workflow?.definition ?? answer.definition) as unknown, path).toEqual(member);
    }
    // The export is the owner's alone, with the option as without it.
    expect((await team.request("GET", `/workflows/${shared}/export?positions=omit`)).status).toBe(403);
  });
});

describe("[TC-PDAUTO-515] a save without positions moves no card that is there", () => {
  /** What a person did in the editor: every card somewhere the server would not put it. */
  const arrange = (definition: WorkflowDefinition): WorkflowDefinition => ({ ...definition, nodes: definition.nodes.map((node) => ({ ...node, position: { x: node.position.x * 2 + 30, y: node.position.y * 1.5 + 70 } })) });

  it("makes no version for the same file, over REST and over MCP", async () => {
    const f = await fixture();
    const { id, definition } = await save(f, file());
    const moved = await put(f, id, arrange(definition));
    expect(moved.currentVersion).toBe(2);
    const places = placesOf(arrange(definition));
    const same = await put(f, id, file());
    expect(same.currentVersion).toBe(2);
    expect(placesOf(same.definition)).toEqual(places);
    const mcp = mcpOf(f, "admin", { keyId: "tok-1", keyName: "laptop", canApprove: true });
    const { workflow } = (await mcp.workflowUpdate(id, { definition: file() })) as { workflow: Saved };
    expect([workflow.currentVersion, placesOf(workflow.definition)]).toEqual([2, places]);
    // What an export without positions gives is that file.
    expect((await put(f, id, await mcp.workflowExport(id, undefined, "omit"))).currentVersion).toBe(2);
  });

  it("stores a changed file with the old cards in place and the new ones clear of them, and layout auto arranges them all", async () => {
    const f = await fixture();
    const { id, definition } = await save(f, file());
    await put(f, id, arrange(definition));
    const places = placesOf(arrange(definition));
    const base = file();
    const changed = file({
      nodes: [...base.nodes, { id: "again", type: "notify", group: "loop", config: { title: "Again" } }, { id: "ship", type: "notify", config: { title: "Ship" } }],
      edges: [...base.edges.filter((edge) => edge.id !== "e3" && edge.id !== "e4"), { id: "n1", from: "check", to: "again", when: "success" }, { id: "n2", from: "again", to: "loop", when: "success" }, { id: "n3", from: "loop", to: "ship", when: "done" }, { id: "n4", from: "ship", to: "tell", when: "success" }],
    });
    const saved = await put(f, id, changed);
    expect(saved.currentVersion).toBe(3);
    expect(placesOf(saved.definition)).toMatchObject(places);
    const boxes = boxesOf(saved.definition);
    for (const a of saved.definition.nodes) {
      for (const b of saved.definition.nodes) if (a.id < b.id && a.group !== b.id && b.group !== a.id) expect(boxesMeet(boxes.get(a.id)!, boxes.get(b.id)!), `${a.id}/${b.id}`).toBe(false);
    }
    expect((await put(f, id, changed)).currentVersion).toBe(3);
    const auto = await put(f, id, { ...file(), layout: "auto" });
    expect(placesOf(auto.definition)).toEqual(placesOf(definition));
  });
});
