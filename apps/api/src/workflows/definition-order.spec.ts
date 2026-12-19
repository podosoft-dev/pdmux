import { afterEach, describe, expect, it } from "bun:test";

import { engineFlow, engineHarness, HOST, ORG, OWNER, type EngineHarness } from "./engine.fixture";

/** A definition that says the same as the stored one is no new version, in whatever order a client writes its keys. */
type Json = Record<string, unknown>;
const open: EngineHarness[] = [];
afterEach(async () => { for (const one of open.splice(0)) await one.close(); });
const turned = (value: unknown): unknown => Array.isArray(value) ? value.map(turned) : value && typeof value === "object" ? Object.fromEntries(Object.entries(value).reverse().map(([key, item]) => [key, turned(item)])) : value;

describe("saving a definition", () => {
  it("[TC-PDAUTO-559] with its keys in another order makes no version and leaves the stored text, with a list in another order it makes one", async () => {
    const h = await engineHarness();
    open.push(h);
    const flow = (args: string[]): Json => engineFlow([{ id: "work", type: "host.exec", config: { hostId: HOST, command: "make", args, cwd: "app" } }], [["start", "work"]]);
    const { id } = await h.service.create(ORG, OWNER, flow(["a", "b"]));
    const stored = async (): Promise<string[]> => (await h.versions().find({ where: { workflowId: id }, order: { version: "ASC" } })).map((row) => row.definition);
    const first = await stored();
    expect(JSON.stringify(turned(flow(["a", "b"])))).not.toBe(JSON.stringify(flow(["a", "b"])));
    expect((await h.service.update(ORG, id, OWNER, turned(flow(["a", "b"])))).currentVersion).toBe(1);
    expect(await stored()).toEqual(first);
    expect((await h.service.update(ORG, id, OWNER, flow(["b", "a"]))).currentVersion).toBe(2);
  });
});
