import type { AiCliId } from "@pdmux/core";
import { agentDownstreamSchema, agentUpstreamSchema, type AgentAiClis, type AgentAiCliState } from "@pdmux/protocol";
import type { AuditEntry } from "../audit/audit-events";
import { fakeClock } from "../host-credentials/host-credential-delivery.fixture";
import { credentialsHarness, ORG } from "../host-credentials/host-credentials.fixture";
import { AiCliDeliveries } from "./ai-cli-delivery";
import { AiCliInstallStateRow } from "./ai-cli-install.entity";
import { AiCliInstallsService } from "./ai-cli-installs.service";
import { vendorFetch } from "./vendor-answers.fixture";
import { VendorReader } from "./vendor-fetch";

type Items = AgentAiCliState["items"];

/**
 * A host's agent as the contract has it (C6-11): it has what the last list says, removes what is not in it, fetches
 * nothing that is held back, one after another, and answers whole. What it installs is there at once unless a test says otherwise.
 */
export class FakeAgent {
  /** What it has, by program: the version. */
  readonly has = new Map<string, { version: string; revision: string }>();
  readonly lists: AgentAiClis[] = [];
  /** `program version` of every fetch it began. */
  readonly fetched: string[] = [];
  /** Says nothing at all. */
  silent = false;
  /** Fails these with a code. */
  readonly fails = new Map<string, string>();
  /** Begins these and does not end them. */
  readonly slow = new Set<string>();
  /** Has no room for these while so many processes run the versions before: says so, and fetches nothing. */
  readonly waits = new Map<string, number>();
  /** Cannot remove these yet: so many processes run them. */
  readonly inUse = new Map<string, number>();

  constructor(readonly hostId: string, readonly installs: boolean) {}

  take(list: AgentAiClis): AgentAiCliState | null {
    this.lists.push(list);
    let fetching = false;
    const items: Items = list.items.map(({ programId, revision, version, hold }) => {
      const now = this.has.get(programId);
      const said = { programId, revision, ...(now ? { version: now.version } : {}) };
      if (now?.revision === revision) return { ...said, state: "installed" };
      if (hold || fetching) return { ...said, state: "waiting" };
      const running = this.waits.get(programId);
      if (running !== undefined) return { ...said, state: "waiting", inUse: running };
      this.fetched.push(`${programId} ${version}`);
      const code = this.fails.get(programId);
      if (code !== undefined) return { ...said, state: "failed", code };
      if (this.slow.has(programId)) { fetching = true; return { ...said, state: "downloading" }; }
      this.has.set(programId, { version, revision });
      return { programId, revision, state: "installed", version };
    });
    for (const [programId, { revision, version }] of [...this.has]) {
      if (list.items.some((item) => item.programId === programId)) continue;
      const inUse = this.inUse.get(programId);
      if (inUse !== undefined) { items.push({ programId, revision, state: "removing", version, inUse }); continue; }
      this.has.delete(programId);
    }
    return this.silent ? null : { syncId: list.syncId, items };
  }
}

/** The service and the deliveries over a real database, with the vendors' real answers and agents that follow the contract. */
export async function aiCliHarness(postgres?: string) {
  const base = await credentialsHarness(postgres);
  const vendor = vendorFetch();
  const clock = fakeClock();
  const agents = new Map<string, FakeAgent>();
  const audits: AuditEntry[] = [];
  const random = { next: 0 };
  const changed: string[] = [];
  let connect: (hostId: string) => void = () => {};
  let disconnect: (hostId: string) => void = () => {};
  let service!: AiCliInstallsService;
  let deliveries!: AiCliDeliveries;
  let stop: () => void = () => {};
  const busy = new Set<Promise<void>>();
  const during = (work: Promise<void>): void => { const kept = work.finally(() => busy.delete(kept)); busy.add(kept); };

  const answer = (hostId: string, state: AgentAiCliState): void => {
    const frame = agentUpstreamSchema.parse(JSON.parse(JSON.stringify({ type: "aiCliState", state })));
    if (frame.type !== "aiCliState") throw new Error("Not an answer");
    // As over a socket: never before the send has returned.
    during(Bun.sleep(0).then(() => deliveries.take(hostId, frame.state)));
  };
  const start = (): void => {
    service = new AiCliInstallsService(base.db, {
      // Asks the database, as the real one does: inside a transaction of the service that would wait for ever on SQLite.
      desktopShared: async (ids) => { await base.db.query("SELECT 1"); return new Set(ids.filter((id) => base.shared.has(id))); },
    }, new VendorReader(vendor.fetcher), () => clock.now());
    deliveries = new AiCliDeliveries({
      dataSource: base.db, installs: service, clock, random: () => random.next,
      registry: {
        installsAiClis: (hostId) => agents.get(hostId)?.installs,
        sendToHost: (hostId, frame) => {
          const parsed = agentDownstreamSchema.parse(JSON.parse(JSON.stringify(frame)));
          const agent = agents.get(hostId);
          if (!agent || parsed.type !== "aiClis") return false;
          const state = agent.take(parsed.aiClis);
          if (state) answer(hostId, state);
          return true;
        },
        onHostConnect: (handler) => { connect = (hostId) => void handler(hostId); return () => {}; },
        onHostDisconnect: (handler) => { disconnect = (hostId) => void handler(hostId, "closed"); return () => {}; },
      },
      audit: (entry) => { audits.push(entry); },
      changed: (hostId) => { changed.push(hostId); },
    });
    service.setDelivery(deliveries);
    stop = deliveries.start();
  };
  start();
  // As `pdmux.services.ts` wires it.
  base.hosts.setListChangeListener(({ type, scopeId }) => { if (type !== "host.removed") during(service.settled(scopeId)); });

  /** Until nothing changes any more. */
  const settle = async (): Promise<void> => {
    const state = (): string => JSON.stringify([audits.length, changed.length, [...agents.values()].map(({ lists }) => lists.length)]);
    for (let quiet = 0; quiet < 3;) {
      const before = state();
      await Promise.all(busy);
      await Bun.sleep(1);
      await service.writing(ORG, async () => undefined);
      quiet = busy.size === 0 && before === state() ? quiet + 1 : 0;
    }
  };
  const rows = (): Promise<AiCliInstallStateRow[]> => base.db.getRepository(AiCliInstallStateRow).find();
  return {
    ...base, vendor, clock, random, audits, changed, settle, answer, rows,
    get service(): AiCliInstallsService { return service; },
    get deliveries(): AiCliDeliveries { return deliveries; },
    async up(hostId: string, { installs = true, again }: { installs?: boolean; again?: FakeAgent } = {}): Promise<FakeAgent> {
      const agent = again ?? new FakeAgent(hostId, installs);
      agents.set(hostId, agent);
      connect(hostId);
      await settle();
      return agent;
    },
    async down(hostId: string): Promise<void> {
      agents.delete(hostId);
      disconnect(hostId);
      await settle();
    },
    /** The API process ends and starts: every connection and all that was in memory is gone. */
    async restart(): Promise<void> {
      stop();
      agents.clear();
      await settle();
      start();
    },
    async set(programId: AiCliId, version: string, ...targets: ({ tag: string } | { hostId: string })[]): Promise<void> {
      await service.set(ORG, programId, { version, targets }, "u1");
      await settle();
    },
    pass: (ms: number): Promise<void> => clock.pass(ms, settle),
    /** `state code version tries` of a program on a host, `-` for no row. */
    async stands(hostId: string, programId: AiCliId): Promise<string> {
      const row = (await rows()).find((one) => one.hostId === hostId && one.programId === programId);
      return row ? `${row.state} ${row.code ?? "-"} ${row.appliedVersion ?? "-"} ${row.tries}` : "-";
    },
  };
}
export type AiCliHarness = Awaited<ReturnType<typeof aiCliHarness>>;
