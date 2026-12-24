import type { DataSource } from "typeorm";

import { AutomationSlot } from "../automation/automation-slot.entity";
import { SessionDispatch } from "../automation/session-dispatch.entity";
import { programCatalog } from "../ai-programs/ai-program-profiles";
import { WorkflowAisService, type AiInput } from "../ais/workflow-ais.service";
import { flow, ORG, OWNER, type Json } from "./engine-run.fixture";
import { live, openFleet, type FakeHost, type OpenFleet } from "./open-session.fixture";
import { reported } from "./pick-fleet.fixture";
import type { EngineDependencies } from "./workflow-engine";
import type { WorkflowStep } from "./workflow.entity";

/** Hosts with sessions (`openFleet`), the real settings of the AIs over the same database, and what the hosts' accounts have left. */
export interface AiFleet extends OpenFleet {
  ais: WorkflowAisService;
  /** The AI CLIs a host says it has; one that is not here says nothing. */
  installed: Map<string, string[]>;
  /** Adds an AI for `program`, or changes it. */
  ai(key: string, spec?: Json, over?: AiInput): Promise<string>;
  list(key: string, members: string[], over?: Json): Promise<void>;
  /** The host reports, with this much left of the account of each program. */
  left(host: FakeHost, left: Record<string, number>): Promise<void>;
  /** A host with `count` shells that are free. */
  host(id: string, count?: number, extra?: Partial<FakeHost>): Promise<FakeHost>;
  /** Saves a workflow that picks with `ai`, starts the AI it chose, and then waits for a person. */
  flow(ai: string, pick?: Json, start?: Json, extra?: Json): Promise<string>;
  step(runId: string, nodeId: string): Promise<WorkflowStep>;
  /** What an agent was asked to start, the oldest first. */
  starts(): Promise<SessionDispatch[]>;
  /** The agent does what it was asked to, and says so with `code`. */
  answered(code?: string, activity?: Json): Promise<void>;
  /** The rows whose resource begins so, sorted. */
  slots(prefix: string): Promise<string[]>;
  restarted(): void;
}

/** `extra`: what else the engine has, such as the connections to a tracker. `defined`: the programs a person added. */
export async function aiFleet(db?: DataSource, extra: Partial<EngineDependencies> = {}, defined: Parameters<typeof programCatalog>[0] = []): Promise<AiFleet> {
  let ais: WorkflowAisService | null = null;
  const programs = async () => programCatalog(defined);
  const at = await openFleet({ ais: { records: (organizationId) => ais!.records(organizationId) }, programs, ...extra }, db);
  ais = new WorkflowAisService(at.f.db, programs, at.f.slots);
  const installed = new Map<string, string[]>();
  const ports = (): void => at.f.engine.setPorts({ programsOf: (id) => installed.get(id) ?? null, coresOf: () => 4 });
  ports();
  const service = ais;
  const rows = () => at.f.db.getRepository(SessionDispatch).find({ where: { action: "start" }, order: { createdAt: "ASC" } });
  return {
    ...at, ais, installed,
    async ai(key, spec = { program: "claude" }, over = {}) {
      const known = (await service.records(ORG)).some((one) => one.key === key);
      const { ai } = known ? await service.update(ORG, key, { spec, ...over }, "owner", true) : await service.create(ORG, { key, kind: "ai", label: key.toUpperCase(), spec, ...over }, "owner");
      return ai.id;
    },
    async list(key, members, over = {}) {
      await service.create(ORG, { key, kind: "list", label: key, spec: { members, ...over } }, "owner");
    },
    async left(host, left) {
      host.usage = Object.entries(left).map(([provider, pct]) => reported(at.f.clock.now, { weekly: pct }, { provider, account: `${host.id}-${provider}` }));
      await at.beat(host);
    },
    async host(id, count = 1, extra = {}) {
      const host = at.add(id, { live: Array.from({ length: count }, (_, n) => live(`w${n + 1}`)), ...extra });
      await at.known(host);
      await at.beat(host);
      return host;
    },
    async flow(ai, pick = {}, start = {}, extra = {}) {
      return (await at.f.service.create(ORG, OWNER, flow([
        { id: "pick", type: "session.pick", config: { want: "shell", ai, ...pick } },
        { id: "go", type: "agent.start", config: start },
        { id: "ask", type: "approval", config: { title: "Hold", options: [{ id: "ok", label: "OK" }] } },
      ], [["start", "pick"], ["pick", "go"], ["go", "ask"]], extra))).id;
    },
    async step(runId, nodeId) {
      return (await at.f.steps(runId)).get(nodeId)!;
    },
    starts: rows,
    async answered(code = "ok", activity = { state: "idle" }) {
      // A host starts one AI at a time.
      for (let tries = 0; tries < 9 && (await rows()).some(({ status }) => status === "queued" || status === "sent"); tries++) {
        for (const row of (await rows()).filter(({ status }) => status === "queued")) await at.dispatches.run({ id: row.id });
        for (const row of (await rows()).filter(({ status }) => status === "sent")) {
          await at.dispatches.settle(row.hostId, { commandId: row.id, code, message: "", lines: [], activity: activity as never });
          await at.f.engine.noteDispatch((await rows()).find(({ id }) => id === row.id)!);
        }
      }
      await at.settle();
    },
    async slots(prefix) {
      return (await at.f.db.getRepository(AutomationSlot).find()).map(({ resource }) => resource).filter((resource) => resource.startsWith(prefix)).sort();
    },
    restarted() {
      at.f.restart();
      ports();
    },
  };
}
