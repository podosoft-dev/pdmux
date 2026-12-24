import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createPdmuxMcpServer } from "@pdmux/mcp";
import { afterEach, describe, expect, it, setDefaultTimeout } from "bun:test";

import { apiKeySessionRecord } from "../auth/api-key-policy";
import { AppException } from "../common/app-exception";
import { KEY_PERMISSION_NAMES, KeyPermissionsService, type KeyPermission } from "../key-permissions/key-permissions.service";
import { ApiFleetGateway } from "../mcp/fleet-gateway";
import { cleanEngineRuns, ORG, type Json } from "./engine-run.fixture";
import { heldSession, stopHeldSessions, twoPrompts, type HeldSession } from "./held-session.fixture";
import { workflowRoutes } from "./workflow-http.fixture";
import type { StoppedLease } from "./run-leases";

/** A key with `runs:override` lets a run type again into a session a person typed into, over REST and MCP. */

setDefaultTimeout(20_000);
afterEach(async () => {
  stopHeldSessions();
  await cleanEngineRuns();
});

type Tier = "read" | "write" | "admin";
interface Door { name: string; gateway?: ApiFleetGateway; acknowledge(leaseId: string, seen: string): Promise<{ status: number; body: Json }>; done(): Json[] }
interface Stopped { h: HeldSession; runId: string; stopped: StoppedLease; permissions: KeyPermissionsService; doors(tier?: Tier): Door[] }

const OWNER = { id: "owner", name: "Owner", canManage: true, person: true };

async function typedInto(): Promise<Stopped> {
  const h = await heldSession();
  const { id: runId } = await h.start(twoPrompts());
  h.clock.now += 5_000;
  await h.beat({ state: "busy", since: h.seconds(), humanInputAt: h.seconds(), humanInputBy: { source: "keys" } as never });
  const [stopped] = (await h.service.getRun(ORG, runId, OWNER)).stopped;
  if (!stopped) throw new Error("nothing stopped the run");
  return { h, runId, stopped, ...keyOf(h, runId) };
}

/** The owner's key, and the two doors it comes through. */
function keyOf(h: HeldSession, runId: string): Pick<Stopped, "permissions" | "doors"> {
  const permissions = new KeyPermissionsService(h.db, async (userId) => userId === "owner", () => h.clock.now, KEY_PERMISSION_NAMES);

  const doors = (tier: Tier = "write"): Door[] => {
    const identity = { keyId: "key-1", name: "night runner", userId: "owner", tier, scopes: [], organizationId: ORG };
    const audited: Array<{ action: string; target: unknown }> = [];
    const state = { enabled: true, admins: new Set<string>(), session: { user: { id: "owner", name: "Owner", role: "admin" }, session: apiKeySessionRecord(identity as never, new Date(Date.now() + 60_000)), apiKey: identity } as Json };
    const handle = workflowRoutes({ service: h.service, permissions, engine: h.engine, state, audited, auditedBy: [] });
    const calls: Json[] = [];
    const gateway = new ApiFleetGateway(
      { keyId: "key-1", keyName: "night runner", userId: "owner", organizationId: ORG, tier: "operate", effectiveTier: tier === "write" ? "operate" : tier, canApprove: false, credential: "api-key" } as never,
      {
        workflows: { service: h.service, enabled: async () => true, nameOf: async () => "Owner" },
        audit: (entry: { metadata?: Json }) => { calls.push(entry.metadata ?? {}); },
        allowed: (permission: KeyPermission, refusal: Parameters<KeyPermissionsService["require"]>[2]) => permissions.require(identity as never, permission, refusal),
      } as never,
    );
    return [
      {
        name: "REST",
        done: () => audited.map(({ target }) => (target as { metadata: Json }).metadata),
        acknowledge: async (leaseId, seen) => {
          const answer = await handle(new Request(`http://localhost/workflows/runs/${runId}/leases/${leaseId}/acknowledge`, { method: "POST", body: JSON.stringify({ seen }), headers: { "content-type": "application/json" } }));
          const body = (await answer.json()) as Json;
          return { status: answer.status, body: answer.ok ? body : (body.error as Json) };
        },
      },
      {
        name: "MCP",
        gateway,
        done: () => calls,
        acknowledge: async (leaseId, seen) => {
          try {
            return { status: 200, body: JSON.parse(JSON.stringify(await gateway.workflowLeaseAcknowledge(runId, leaseId, seen))) as Json };
          } catch (error) {
            if (!(error instanceof AppException)) throw error;
            return { status: error.statusCode, body: { code: error.code, ...(error.details === undefined ? {} : { details: error.details }) } };
          }
        },
      },
    ];
  };
  return { permissions, doors };
}

describe("a key and a session a person typed into", () => {
  it("[TC-PDMCP-208] with runs:override it lets the run go on, by either door with one answer, and [TC-PDMCP-212] the record names the permission", async () => {
    const answers: Json[] = [];
    for (const index of [0, 1]) {
      const { h, runId, stopped, permissions, doors } = await typedInto();
      const [given] = await permissions.give("owner", "key-1", ["runs:override"], 7);
      const door = doors()[index]!;
      const { status, body } = await door.acknowledge(stopped.leaseId, stopped.intervenedAt);
      expect([door.name, status, (body.run as Json).stopped]).toEqual([door.name, 200, []]);
      expect(door.done()).toMatchObject([{ intervenedAt: stopped.intervenedAt, sessionKey: stopped.sessionKey, permission: { id: given?.id, name: "runs:override" } }]);
      expect((await h.run(runId)).changes).toMatchObject([{ action: "acknowledge", seen: stopped.intervenedAt, byId: "owner" }]);
      await h.turnEnds();
      expect(h.prompts()).toHaveLength(2);
      answers.push(body);
    }
    // The same fields; the ids and times are each run's own.
    const shape = (value: unknown): unknown => (Array.isArray(value) ? value.map(shape) : value !== null && typeof value === "object" ? Object.fromEntries(Object.entries(value).map(([name, inner]) => [name, shape(inner)])) : typeof value);
    expect(shape(answers[1])).toEqual(shape(answers[0]));
  });

  it("[TC-PDMCP-209] without it, with another one, after its end or with too low a tier it is refused, and told which is missing", async () => {
    const { h, stopped, permissions, doors } = await typedInto();
    const refused = async (when: string, tier?: Tier): Promise<void> => {
      for (const door of doors(tier)) {
        expect([when, door.name, await door.acknowledge(stopped.leaseId, stopped.intervenedAt)]).toEqual([when, door.name, { status: 403, body: { code: "APPROVAL_NEEDS_PERSON", details: { permission: "runs:override" } } }]);
      }
    };
    await refused("none");
    await permissions.give("owner", "key-1", KEY_PERMISSION_NAMES.filter((name) => name !== "runs:override"), 7);
    await refused("another", "admin");
    await permissions.give("owner", "key-1", ["runs:override"], 1);
    await refused("read tier", "read");
    h.clock.now += 86_400_000;
    await refused("ended");
    expect(h.prompts()).toHaveLength(1);
  });

  it("[TC-PDMCP-211] typing after the key read is not let go, nor may the key name a time it did not read", async () => {
    const { h, stopped, permissions, doors } = await typedInto();
    await permissions.give("owner", "key-1", ["runs:override"], 7);
    h.clock.now += 3_000;
    await h.beat({ humanInputAt: h.seconds(), humanInputBy: { source: "keys" } as never });
    const again = new Date(h.seconds() * 1000).toISOString();
    for (const door of doors()) {
      expect([door.name, await door.acknowledge(stopped.leaseId, stopped.intervenedAt)]).toMatchObject([door.name, { status: 409, body: { code: "LEASE_INTERVENED", details: { intervenedAt: again } } }]);
      expect([door.name, await door.acknowledge(stopped.leaseId, "2099-01-01T00:00:00.000Z")]).toMatchObject([door.name, { status: 400, body: { code: "VALIDATION_ERROR" } }]);
      expect(door.done()).toEqual([]);
    }
    expect((await doors()[0]!.acknowledge(stopped.leaseId, again)).status).toBe(200);
  });

  it("[TC-PDMCP-211] a time to come, sent while nothing stood, does not let go what a person types just after the lease is read", async () => {
    for (const index of [0, 1]) {
      const h = await heldSession();
      const { id: runId } = await h.start(twoPrompts());
      const { permissions, doors } = keyOf(h, runId);
      await permissions.give("owner", "key-1", ["runs:override"], 7);
      const { leaseId } = (await h.dispatches.leasesOfRun(ORG, runId))[0]!;
      const read = h.dispatches.leasesOfRun.bind(h.dispatches);
      let typed = false;
      h.dispatches.leasesOfRun = async (...of) => {
        const leases = await read(...of);
        if (!typed) {
          typed = true;
          h.clock.now += 5_000;
          await h.beat({ state: "busy", since: h.seconds(), humanInputAt: h.seconds(), humanInputBy: { source: "keys" } as never });
        }
        return leases;
      };
      const door = doors()[index]!;
      await door.acknowledge(leaseId, "2099-01-01T00:00:00.000Z");
      expect([door.name, typed, (await h.service.getRun(ORG, runId, OWNER)).stopped.length, door.done()]).toEqual([door.name, true, 1, []]);
      expect((await h.run(runId)).changes ?? []).toEqual([]);
    }
  });

  it("[TC-PDMCP-210] the tool without confirm says whose typing it would pass over, and changes nothing", async () => {
    const { h, runId, stopped, permissions, doors } = await typedInto();
    await permissions.give("owner", "key-1", ["runs:override"], 7);
    const server = createPdmuxMcpServer({ mode: "fleet", gateway: doors()[1]!.gateway!, scopeLabel: "my fleet", origin: "https://pdmux.example.test", tier: "operate" });
    const [ours, theirs] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "night runner", version: "1" });
    await Promise.all([server.connect(theirs), client.connect(ours)]);
    const call = async (more: Json): Promise<Json> => {
      const { content } = (await client.callTool({ name: "workflow_lease_acknowledge", arguments: { runId, leaseId: stopped.leaseId, seen: stopped.intervenedAt, ...more } })) as { content: { text: string }[] };
      return JSON.parse(content[0]?.text ?? "{}") as Json;
    };
    const state = async (): Promise<unknown> => [await h.run(runId), await h.dispatches.leasesOfRun(ORG, runId), h.prompts()];
    const before = await state();
    for (const more of [{}, { confirm: false }]) {
      expect(await call(more)).toMatchObject({ pdmux: "dry-run", confirmed: false, willDestroy: [{ id: stopped.leaseId, note: expect.stringContaining(stopped.intervenedAt) }] });
      expect(await state()).toEqual(before);
    }
    expect(await call({ confirm: true })).toMatchObject({ pdmux: "done", confirmed: true });
    expect((await h.service.getRun(ORG, runId, OWNER)).stopped).toEqual([]);
    await client.close();
  });
});
