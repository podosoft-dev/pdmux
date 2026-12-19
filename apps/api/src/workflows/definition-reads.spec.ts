import { afterEach, describe, expect, it } from "bun:test";

import { WORKFLOW_SCHEMA, type WorkflowDefinition } from "@pdmux/core";

import { cleanFixtures, fixture, type Fixture } from "./workflow-http.fixture";

/*
 * A team that keeps its definitions in git saves a file and reads it back. What it wrote is what it
 * reads.
 */
afterEach(cleanFixtures);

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
