import { agentExecSchema, agentUpstreamSchema, agentDownstreamSchema, execResultSchema, type ExecResult, type AgentCredentialAbility, type AgentCredentials, type AgentCredentialState } from "@pdmux/protocol";
import type { AuditEntry } from "../audit/audit-events";
import { AiCliReadiness } from "../ai-cli-installs/ai-cli-readiness";
import { AppException } from "../common/app-exception";
import { WITHOUT_SCRIPT } from "./cli-shell";
import { HostCredentialDeliveries } from "./host-credential-delivery";
import { HostCredentialLogins, type LoginDeps } from "./host-credential-logins";
import { HostTurns } from "./host-turns";
import { HostCredentialsService } from "./host-credentials.service";
import type { HostCredentialStateRow } from "./host-credential.entity";
import { credentialsHarness, ORG } from "./host-credentials.fixture";

type Items = AgentCredentialState["items"];

/**
 * A host's agent as the contract has it (C6-10): it keeps what the last list says, answers each list with what became of
 * its items and names what it took away, and answers one only while its connection lasts.
 */
export class FakeAgent {
  /** What it has: the value, by id. */
  readonly kept = new Map<string, { revision: string; value: string; file?: boolean; variable?: string }>();
  /** The files it took away, which it names again in every answer. */
  readonly gone = new Map<string, string>();
  readonly lists: AgentCredentials[] = [];
  /** Answers nothing until told to. */
  silent = false;
  /** Fails these ids with a code. */
  readonly fails = new Map<string, string>();
  /** Does not take these ids away, and says why. */
  readonly keeps = new Map<string, string>();
  /** Drops the names of what it took away: one that started again meanwhile does not know them. */
  forgetful = false;
  version = "9.9.9";
  /** Cannot say what it has: its list of files is damaged, or another registration's. */
  unsure = false;

  constructor(readonly hostId: string, readonly ability: AgentCredentialAbility | null) {}

  /** What its hello says. */
  hello(): AgentCredentialAbility | null {
    return this.ability && { ...this.ability, ...(this.unsure ? {} : { held: [...this.kept].map(([id, { revision }]) => ({ id, revision })) }) };
  }

  take(list: AgentCredentials): AgentCredentialState | null {
    this.lists.push(list);
    const items: Items = list.items.map((item) => {
      const { id, revision, value, kind } = item;
      this.gone.delete(id);
      const code = this.fails.get(id) ?? (value === undefined ? "CREDENTIAL_UNREADABLE" : undefined);
      if (code !== undefined || value === undefined) return { id, revision, state: code === "CREDENTIAL_UNREADABLE" && !this.kept.has(id) ? "removed" : "failed", ...(code ? { code } : {}) };
      this.kept.set(id, { revision, value, ...(kind === "file" ? { file: true } : { variable: item.name }) });
      return { id, revision, state: "applied" };
    });
    if (!this.forgetful) for (const [id, revision] of this.gone) items.push({ id, revision, state: "removed" });
    for (const [id, { revision, file }] of [...this.kept]) {
      if (list.items.some((item) => item.id === id)) continue;
      const code = this.keeps.get(id);
      if (code !== undefined) { items.push({ id, revision, state: "failed", code }); continue; }
      this.kept.delete(id);
      if (file) this.gone.set(id, revision);
      if (!this.forgetful) items.push({ id, revision, state: "removed" });
    }
    return this.silent ? null : { syncId: list.syncId, items };
  }
}

type Command = { command: string; args: string[]; stdin?: string };

/** What a command line runs in the end, and the variables it is not given (`cli-shell.spec.ts` runs the shell itself). */
function unwrapped({ command, args, stdin }: Command): Command & { forgets: string[] } {
  const rest = stdin !== undefined ? { stdin } : {};
  if (command !== "sh") return { command, args, ...rest, forgets: [] };
  const [dash, script, , names = "", cli = "", ...own] = args;
  if (dash !== "-c" || script !== WITHOUT_SCRIPT) throw new Error("Not a script of the server's");
  return { command: cli, args: own, ...rest, forgets: names.split(" ") };
}
/** With one of these gh refuses to sign in or out (2.108.0). */
const IN_THE_WAY = ["GH_TOKEN", "GITHUB_TOKEN"];

/**
 * What a host's CLIs do, one call at a time. An answer is `{}` for a success; the text of each is what the real ones
 * print (codex 0.179.0, gh 2.106.1).
 */
export class FakeClis {
  /** The names of a host's variables, which its agent gives to every command. */
  variables: (hostId: string) => string[] = () => [];
  /** Who is signed in, by CLI: the value. */
  readonly signedIn = new Map<string, string>();
  /** A test answers by itself, later: `settle` does not wait for that. */
  held = false;
  readonly calls: (Command & { hostId: string })[] = [];
  /** Other answers, by the first words of a command line. */
  readonly answers = new Map<string, Partial<ExecResult> | (() => Promise<Partial<ExecResult>>)>();
  /** How many run now on each host, and the most there ever were. */
  readonly running = new Map<string, number>();
  most = 0;

  async run(hostId: string, asked: Command): Promise<ExecResult> {
    const { forgets, ...call } = unwrapped(asked);
    this.calls.push({ hostId, ...call });
    this.running.set(hostId, (this.running.get(hostId) ?? 0) + 1);
    this.most = Math.max(this.most, this.running.get(hostId)!);
    try {
      const line = [call.command, ...call.args].join(" ");
      const other = [...this.answers].find(([words]) => line.startsWith(words))?.[1];
      const said = other ? (typeof other === "function" ? await other() : other) : this.does(call, this.variables(hostId).filter((name) => !forgets.includes(name)));
      await Bun.sleep(0);
      return execResultSchema.parse({ commandId: "00000000-0000-4000-8000-000000000000", exitCode: 0, stdout: "", stderr: "", ...said });
    } finally {
      this.running.set(hostId, this.running.get(hostId)! - 1);
    }
  }

  private does({ command, args, stdin }: Command, variables: string[]): Partial<ExecResult> {
    const inTheWay = command === "gh" && IN_THE_WAY.find((name) => variables.includes(name));
    if (inTheWay) return { exitCode: 1, stderr: `The value of the ${inTheWay} environment variable is being used for authentication.\n` };
    if (args.includes("logout")) {
      if (this.signedIn.delete(command)) return {};
      return command === "gh" ? { exitCode: 1, stderr: "not logged in to any hosts\n" } : { stderr: "Not logged in\n" };
    }
    // Claude Code 2.1.357 and codex 0.180.0. ⚠ THE ACCOUNT IS IN IT, as it is in the real one's.
    if (command === "claude" && args.join(" ") === "auth status") {
      const loggedIn = this.signedIn.has("claude");
      return { exitCode: loggedIn ? 0 : 1, stdout: `${JSON.stringify({ loggedIn, authMethod: loggedIn ? "claude.ai" : "none", ...(loggedIn ? { email: this.signedIn.get("claude"), orgName: "Example" } : {}) }, null, 2)}\n` };
    }
    if (command === "codex" && args.join(" ") === "login status") return this.signedIn.has("codex") ? { stderr: `Logged in using an API key - ${this.signedIn.get("codex")}\n` } : { exitCode: 1, stderr: "Not logged in\n" };
    if (stdin === undefined) return { exitCode: 1 };
    this.signedIn.set(command, stdin);
    // ⚠ WORSE THAN THE REAL ONES: it says the value back.
    return { stdout: `Signed in with ${stdin}\n`, stderr: stdin };
  }

  lines(): string[] {
    return this.calls.map(({ command, args }) => [command, ...args].join(" "));
  }
}

/** Timers and time that only `pass` moves. */
export function fakeClock() {
  const timers = new Map<number, { at: number; work: () => void }>();
  let made = 0;
  return {
    time: Date.now(),
    now(): number { return this.time; },
    after(ms: number, work: () => void): () => void {
      const id = (made += 1);
      timers.set(id, { at: this.time + ms, work });
      return () => void timers.delete(id);
    },
    get waiting(): number { return timers.size; },
    /** Moves to the next timer within `ms`, one after another, and lets each finish. */
    async pass(ms: number, settle: () => Promise<void>): Promise<void> {
      const end = this.time + ms;
      for (;;) {
        const next = [...timers].filter(([, { at }]) => at <= end).sort(([, a], [, b]) => a.at - b.at)[0];
        if (!next) break;
        timers.delete(next[0]);
        this.time = next[1].at;
        next[1].work();
        await settle();
      }
      this.time = end;
    },
  };
}

/** The deliveries over the real service and a real database, with agents that follow the contract. */
export async function deliveryHarness(postgres?: string) {
  const base = await credentialsHarness(postgres);
  const clock = fakeClock();
  const agents = new Map<string, FakeAgent>();
  const hellos = new Map<string, AgentCredentialAbility | null>();
  const audits: AuditEntry[] = [];
  const changed: string[] = [];
  /** The hosts whose AI CLIs became ready, or no longer are. */
  const readyChanged: string[] = [];
  const clis = new FakeClis();
  clis.variables = (hostId) => [...(agents.get(hostId)?.kept.values() ?? [])].flatMap(({ variable }) => variable ?? []);
  const turns = new HostTurns();
  let connects: ((hostId: string) => void)[] = [];
  let disconnects: ((hostId: string) => void)[] = [];
  const connect = (hostId: string): void => { for (const tell of connects) tell(hostId); };
  const disconnect = (hostId: string): void => { for (const tell of disconnects) tell(hostId); };
  let deliveries!: HostCredentialDeliveries;
  let service!: HostCredentialsService;
  let readiness!: AiCliReadiness;
  let stop: () => void = () => {};
  /** What is under way, answers included. */
  const busy = new Set<Promise<void>>();

  const start = (): void => {
    // A new process: another lock, and nothing remembered.
    service = new HostCredentialsService(base.db, { desktopShared: async () => new Set(), clockBehind: (hostId) => base.hosts.clockBehind(hostId) });
    connects = [];
    disconnects = [];
    const registry = {
      onHostConnect: (handler: (hostId: string) => unknown) => { connects.push((hostId) => void handler(hostId)); return () => {}; },
      onHostDisconnect: (handler: (hostId: string, reason: "closed") => unknown) => { disconnects.push((hostId) => void handler(hostId, "closed")); return () => {}; },
    };
    const news = { audit: (entry: AuditEntry): void => { audits.push(entry); }, changed: (hostId: string): void => { changed.push(hostId); readiness.look(hostId); } };
    const versions = { ...registry, agentVersion: (hostId: string): string | null => agents.get(hostId)?.version ?? null };
    const exec: LoginDeps["exec"] = {
        // As `AgentExecService`: refused before anything is sent, or an answer that keeps to the contract.
        run: async (_organizationId, hostId, input) => {
          if (!agents.has(hostId)) throw new AppException("HOST_OFFLINE", "This host's agent is not connected", 409);
          const { command, args, stdin } = agentExecSchema.parse({ commandId: "00000000-0000-4000-8000-000000000000", ...input });
          const work = clis.run(hostId, { command, args, ...(stdin !== undefined ? { stdin } : {}) });
          const over = work.then(() => {}, () => {}).finally(() => busy.delete(over));
          if (!clis.held) busy.add(over);
          return work;
        },
    };
    const logins = new HostCredentialLogins({ dataSource: base.db, credentials: service, clock, turns, ...news, registry: versions, exec });
    // As `pdmux.services.ts` wires it.
    readiness = new AiCliReadiness({ dataSource: base.db, registry: versions, exec, turns, logins, changed: (hostId) => { readyChanged.push(hostId); }, now: () => clock.now() });
    const stopReadiness = readiness.start();
    deliveries = new HostCredentialDeliveries({
      dataSource: base.db, credentials: service, clock, logins, ...news,
      registry: {
        ...registry,
        credentialAbility: (hostId) => (agents.has(hostId) ? hellos.get(hostId) : undefined),
        sendToHost: (hostId, frame) => {
          const parsed = agentDownstreamSchema.parse(JSON.parse(JSON.stringify(frame)));
          const agent = agents.get(hostId);
          if (!agent || parsed.type !== "credentials") return false;
          const state = agent.take(parsed.credentials);
          if (state) answer(hostId, state);
          return true;
        },
      },
    });
    service.setDelivery(deliveries);
    base.hosts.setCredentialGate(service);
    const stopDeliveries = deliveries.start();
    stop = () => { stopReadiness(); stopDeliveries(); };
  };
  const answer = (hostId: string, state: AgentCredentialState): void => {
    const frame = agentUpstreamSchema.parse(JSON.parse(JSON.stringify({ type: "credentialState", state })));
    if (frame.type !== "credentialState") throw new Error("Not an answer");
    const { state: said } = frame;
    // As over a socket: never before the send has returned.
    const work = Bun.sleep(0).then(() => deliveries.take(hostId, said)).finally(() => busy.delete(work));
    busy.add(work);
  };
  start();
  base.hosts.addRemovingListener((hostId, organizationId) => deliveries.leave(hostId, organizationId));

  /** Only connects, and waits for nothing. */
  const letIn = (hostId: string, ability: AgentCredentialAbility | null = { env: true, file: true }, again?: FakeAgent): FakeAgent => {
    const agent = again ?? new FakeAgent(hostId, ability);
    agents.set(hostId, agent);
    hellos.set(hostId, agent.hello());
    connect(hostId);
    return agent;
  };
  /** Until nothing changes any more: an own lock run ends after everything that asked for it before. */
  const settle = async (): Promise<void> => {
    for (let quiet = 0; quiet < 3;) {
      const before = JSON.stringify([audits.length, changed.length, clis.calls.length, [...agents.values()].map(({ lists }) => lists.length)]);
      await Promise.all(busy);
      await Bun.sleep(1);
      await service.writing([ORG], async () => undefined);
      quiet = busy.size === 0 && before === JSON.stringify([audits.length, changed.length, clis.calls.length, [...agents.values()].map(({ lists }) => lists.length)]) ? quiet + 1 : 0;
    }
  };
  return {
    ...base, clock, clis, turns, audits, changed, readyChanged, settle, answer, start,
    get service(): HostCredentialsService { return service; },
    get deliveries(): HostCredentialDeliveries { return deliveries; },
    get readiness(): AiCliReadiness { return readiness; },
    letIn,
    /** The agent of a host comes up; `again`, the same process with what it kept. */
    async up(hostId: string, ability: AgentCredentialAbility | null = { env: true, file: true }, again?: FakeAgent): Promise<FakeAgent> {
      const agent = letIn(hostId, ability, again);
      await settle();
      return agent;
    },
    async down(hostId: string): Promise<void> {
      agents.delete(hostId);
      disconnect(hostId);
      await settle();
    },
    /** The API process ends and starts: every connection is gone, and so is all that was in memory. */
    async restart(): Promise<void> {
      stop();
      agents.clear();
      await settle();
      start();
    },
    pass: (ms: number): Promise<void> => clock.pass(ms, settle),
    async row(hostId: string, name: string): Promise<HostCredentialStateRow | undefined> {
      return (await base.states()).find((state) => state.hostId === hostId && state.credentialName === name);
    },
    /** `state code` of a credential on a host, `-` for none. */
    async stands(hostId: string, name: string): Promise<string> {
      const found = (await base.states()).find((state) => state.hostId === hostId && state.credentialName === name);
      return found ? `${found.state} ${found.code ?? "-"}` : "-";
    },
  };
}
export type DeliveryHarness = Awaited<ReturnType<typeof deliveryHarness>>;
