import { randomUUID } from "node:crypto";
import { WORKFLOW_SCHEMA, type SecretRequestState, type SecretRequestStored } from "@pdmux/core";
import type { DataSource } from "typeorm";

import { AppException } from "../common/app-exception";
import type { HostsService } from "../hosts/hosts.service";
import type { HostServicesService } from "../hosts/host-services.service";
import { CloudflareClient } from "../integrations/cloudflare.client";
import { CloudflareService } from "../integrations/cloudflare.service";
import type { ExposureNames } from "../integrations/exposure-names";
import { HostConnector } from "../integrations/host-connector.entity";
import { IntegrationConnection } from "../integrations/integration-connection.entity";
import { ServiceExposure } from "../integrations/service-exposure.entity";
import type { HeldPermission } from "../key-permissions/key-permissions.service";
import type { WorkflowEngine } from "../workflows/workflow-engine";
import { Workflow, WorkflowRun, WorkflowStep, WorkflowVersion } from "../workflows/workflow.entity";
import { WorkflowsService, type WorkflowActor } from "../workflows/workflows.service";
import { SecretRequest } from "./secret-request.entity";
import type { SecretRequestPlace } from "./secret-request-place";
import { SecretRequestsService, type AskingKey } from "./secret-requests.service";
import { codeOf, pageOf } from "./secret-requests.fixture";

/** Secret requests of any kind over a real database: one place and what a test turns around it. */

export const OWNER: WorkflowActor = { id: "u-1", name: "Owner", canManage: true };

/** `between`: what happens between the check and the writing. `beforeLook`: between the reading of a request and of its place. */
export function kindBench(db: DataSource, place: SecretRequestPlace, org = `org-${randomUUID().slice(0, 8)}`) {
  process.env.BETTER_AUTH_SECRET ??= "secret-requests-test-secret-of-at-least-32";
  const set = { now: Date.now(), keyWorks: true, permitted: true, mayManage: true, between: async (): Promise<unknown> => undefined, beforeLook: async (): Promise<unknown> => undefined };
  const look = place.look.bind(place);
  place.look = async (request, within) => { if (!within) await set.beforeLook(); return look(request, within); };
  const take = place.take.bind(place);
  // Before the turn of a place that takes one: what changes the same waits for it.
  if (place.holding) {
    const holding = place.holding.bind(place);
    place.holding = async (request, work) => { await set.between(); return holding(request, work); };
  } else place.take = async (request, values) => { const write = await take(request, values); await set.between(); return write; };
  const held: HeldPermission = { id: "p-1", name: "hosts:credentials", expiresAt: new Date(set.now + 86_400_000) };
  const replica = (): SecretRequestsService => new SecretRequestsService({
    db, places: [place], now: () => set.now, keyWorks: async () => set.keyWorks,
    permissions: {
      require: async (_key, { refusal }) => { if (!set.permitted) throw new AppException(refusal.code, refusal.message, refusal.status); return held; },
      holds: async () => set.permitted,
    },
    assertMayManage: async () => { if (!set.mayManage) throw new AppException("FLEET_ADMIN_REQUIRED", "Fleet administrator access is required", 403); },
    organizationName: async () => "Acme",
  });
  const replicas = [replica(), replica()] as const;
  const audited: { action: string; id?: string; metadata: Record<string, unknown> }[] = [];
  const record = async (action: string, { id, metadata }: { id?: string; metadata: Record<string, unknown> }): Promise<void> => { audited.push({ action, ...(id ? { id } : {}), metadata }); };
  const key = (keyId = "key-1"): AskingKey => ({ credential: "api-key", keyId: `${org}-${keyId}`, keyName: "deploy", userId: "u-1", organizationId: org });
  const page = pageOf((id) => replicas[0].view("u-1", id));
  const send = async (id: string, values: Record<string, string> = {}, nth = 0): Promise<SecretRequestStored> => {
    const digest = await page.digest(id);
    return replicas[nth % 2]!.store("u-1", id, { values, digest }, record);
  };
  return {
    db, org, set, audited, key, replicas,
    ask: async (target?: string, settings: Record<string, unknown> = {}, keyId?: string, nth = 0): Promise<string> =>
      page.opened((await replicas[nth % 2]!.ask(key(keyId), { kind: place.kind, ...(target === undefined ? {} : { target }), settings })).id),
    send,
    /** `ok`, or the code of the refusal. */
    tried: (id: string, values: Record<string, string> = {}, nth = 0): Promise<string> => codeOf(send(id, values, nth)),
    choices: (id: string, values: Record<string, string>) => replicas[0].choices("u-1", id, { values }, record),
    state: async (id: string): Promise<SecretRequestState> => (await replicas[0].status(key(), id)).state,
    /** What the page shows, which a value is sent for from then on. */
    view: page.view,
    waiting: (): Promise<number> => db.getRepository(SecretRequest).createQueryBuilder("r").where('r."endedAt" IS NULL').getCount(),
    /** Whether a text is anywhere in what is kept of requests. */
    kept: async (text: string): Promise<boolean> => `${JSON.stringify(await db.getRepository(SecretRequest).find())}${JSON.stringify(audited)}`.includes(text),
  };
}

const at = { x: 0, y: 0 };
export const hooked = (config: Record<string, unknown> = {}, trigger = "trigger.webhook"): unknown => ({
  schema: WORKFLOW_SCHEMA, name: "Deploy", inputs: [],
  nodes: [{ id: "start", type: trigger, config, position: at }, { id: "later", type: "delay", config: { ms: 1_000 }, position: at }],
  edges: [{ id: "e1", from: "start", to: "later", when: "success" }],
});

/** The workflows of a database, with nothing behind them that runs one. A delivery answers the key its run would count as. */
export function workflowsOver(db: DataSource) {
  const repos = { workflows: db.getRepository(Workflow), versions: db.getRepository(WorkflowVersion), runs: db.getRepository(WorkflowRun), steps: db.getRepository(WorkflowStep) };
  const started: { workflowId: string; startedViaKeyId: string | null }[] = [];
  const engine = {
    applySchedule: async () => undefined, leaveDryRunFiles: async () => undefined, switched: async () => undefined,
    createRun: async ({ workflow, startedViaKeyId }: { workflow: Workflow; startedViaKeyId: string | null }) => { started.push({ workflowId: workflow.id, startedViaKeyId }); return { run: {}, duplicate: false }; },
  };
  const service = new WorkflowsService(repos, engine as unknown as WorkflowEngine);
  const deliver = (url: string, headers: Record<string, string> = {}, body = "{}"): Promise<string> =>
    codeOf(service.receiveWebhook(url.split("/").at(-1)!, new Headers(headers), body, async () => true));
  return { service, started, deliver };
}

/** The real service over a database, asking `requestFetch` for Cloudflare. */
export function cloudflareOver(db: DataSource, requestFetch: typeof fetch): CloudflareService {
  return new CloudflareService(
    db.getRepository(IntegrationConnection), db.getRepository(HostConnector), db.getRepository(ServiceExposure),
    {} as HostsService, {} as HostServicesService, {} as ExposureNames, (token) => new CloudflareClient(token, requestFetch),
  );
}
