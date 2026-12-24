import type { DataSource } from "typeorm";

import { apiKeySessionRecord, type ApiKeyRecord } from "../auth/api-key-policy";
import { AppException } from "../common/app-exception";
import { KEY_PERMISSION_NAMES, KeyPermissionsService, type KeyPermission } from "../key-permissions/key-permissions.service";
import { ApiFleetGateway } from "../mcp/fleet-gateway";
import { nodeRunKeyRefusal } from "./node-run-key";
import { engineFlow, engineHarness, HOST, ORG, type EngineHarness } from "./engine.fixture";
import { workflowRoutes } from "./workflow-http.fixture";

/** A real engine and service with one API key that asks for runs of one node, over REST and MCP. */

export type Json = Record<string, unknown>;
type Tier = "read" | "write" | "admin";
export interface Said { status: number; body: Json }
export interface Door { name: string; run(workflowId: string, body: Json): Promise<Said>; done: Json[] }

export const OWNER = { id: "owner", name: "Owner", canManage: true, person: true };
export const GIVEN = { nodeId: "judge", outputs: [{ nodeId: "read", output: { stdout: "a secret plan" } }] };
export const flow = (prompt: string, scope?: Json): Json => ({ ...engineFlow([
  { id: "read", type: "host.exec", config: { hostId: HOST, command: "git", args: [] } },
  { id: "judge", type: "agent.judge", config: { hostId: HOST, prompt, choices: [{ id: "ready", description: "Go on" }, { id: "hold", description: "Stop" }] } },
], [["start", "read"], ["read", "judge"]]), ...scope });

const made: EngineHarness[] = [];
export async function closeKeyed(): Promise<void> {
  for (const h of made.splice(0)) await h.close();
}

export interface Keyed { h: EngineHarness; db: DataSource; id: string; clock: { now: number }; key: ApiKeyRecord; server: { keysOn: boolean; admins: Set<string>; workflowsOn: boolean }; permissions: KeyPermissionsService; doors(tier?: Tier): Door[]; gateway(tier?: Tier, userId?: string): ApiFleetGateway }

export async function keyed(): Promise<Keyed> {
  const key: ApiKeyRecord = { id: "key-1", name: "night runner", referenceId: "owner", enabled: true, permissions: { access: ["write"], scopes: [] } };
  const server = { keysOn: true, admins: new Set(["owner"]), workflowsOn: true };
  const h: EngineHarness = await engineHarness({
    nodeRunKeyRefusal: (run) => nodeRunKeyRefusal(run, { keysOn: async () => server.keysOn, find: async (id) => (id === key.id ? key : null), permissions, now: () => clock.now }),
  });
  made.push(h);
  const { id } = await h.service.create(ORG, OWNER, flow("Is {{ nodes.read.output.stdout }} ready?"));
  const db = h.versions().manager.connection;
  const clock = { now: Date.now() };
  const permissions = new KeyPermissionsService(db, async (userId) => server.admins.has(userId), () => clock.now, KEY_PERMISSION_NAMES);
  const gatewayOf = (tier: Tier, calls: Json[], asker = "owner"): ApiFleetGateway => new ApiFleetGateway(
    { keyId: "key-1", keyName: "night runner", userId: asker, organizationId: ORG, tier: "operate", effectiveTier: tier === "write" ? "operate" : tier, canApprove: false, credential: "api-key" } as never,
    {
      hosts: { getView: async () => ({ id: HOST, label: "build box", tags: [] }) },
      workflows: { service: h.service, enabled: async () => server.workflowsOn, nameOf: async () => "Owner" },
      audit: (entry: { metadata?: Json }) => { calls.push(entry.metadata ?? {}); },
      allowed: (permission: KeyPermission, refusal: Parameters<KeyPermissionsService["require"]>[2]) => permissions.require({ keyId: "key-1", name: "night runner", userId: "owner", tier }, permission, refusal),
    } as never,
  );
  const doors = (tier: Tier = "write"): Door[] => {
    const identity = { keyId: "key-1", name: "night runner", userId: "owner", tier, scopes: [], organizationId: ORG };
    const audited: Array<{ action: string; target: unknown }> = [];
    const rest: Json[] = [];
    const calls: Json[] = [];
    const state = { enabled: true, admins: new Set<string>(), session: { user: { id: "owner", name: "Owner", role: "admin" }, session: apiKeySessionRecord(identity as never, new Date(Date.now() + 60_000)), apiKey: identity } as Json };
    const handle = workflowRoutes({ service: h.service, permissions, engine: h.engine, state, audited, auditedBy: [] });
    const gateway = gatewayOf(tier, calls);
    return [
      {
        name: "REST", done: rest,
        run: async (workflowId, body) => {
          const answer = await handle(new Request(`http://localhost/workflows/${workflowId}/node-runs`, { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json" } }));
          const said = (await answer.json()) as Json;
          rest.splice(0, rest.length, ...audited.map(({ target }) => (target as { metadata: Json }).metadata));
          return { status: answer.ok ? 200 : answer.status, body: answer.ok ? said : (said.error as Json) };
        },
      },
      {
        name: "MCP", done: calls,
        run: async (workflowId, body) => {
          try {
            return { status: 200, body: JSON.parse(JSON.stringify(await gateway.workflowNodeRun(workflowId, body as never))) as Json };
          } catch (error) {
            if (!(error instanceof AppException)) throw error;
            return { status: error.statusCode, body: { code: error.code, ...(error.details === undefined ? {} : { details: error.details }) } };
          }
        },
      },
    ];
  };
  return { h, db, id, clock, key, server, permissions, doors, gateway: (tier = "write", asker = "owner") => gatewayOf(tier, [], asker) };
}
