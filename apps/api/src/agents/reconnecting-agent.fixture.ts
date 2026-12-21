import type { AgentDownstream } from "@pdmux/protocol";

import { PdmuxGateway } from "../pdmux/pdmux.gateway";
import type { PdmuxServices } from "../pdmux/pdmux.services";
import { AgentIngestService } from "./agent-ingest.service";
import { AgentRegistryService } from "./agent-registry.service";

/** What an agent says of itself: `terminal` as it is on the wire, and absent for an agent from before it was. */
export interface Says {
  version?: string;
  terminal?: { nativeSessions: boolean; screenProtocol: number; renameSessions?: boolean; dispatch?: boolean };
  capabilities?: string[];
}

export const TAKES_INPUT = { nativeSessions: true, screenProtocol: 1, renameSessions: true, dispatch: true };

/**
 * An agent's connection through the REAL gateway, registry and frame handler, one moment at a time: the socket, its hello,
 * the welcome and the write of the host's row each come when the test says. The gateway puts them in order, not this: the
 * socket is registered before anything is read, the hello is handled as it arrives, and the welcome and the row each wait
 * for a database (here a promise) of their own.
 */
export class ReconnectingAgent {
  readonly registry = new AgentRegistryService();
  /** What this server sent over the present socket. */
  received: AgentDownstream[] = [];
  private readonly gateway: PdmuxGateway;
  private readonly configs: Array<() => void> = [];
  private readonly rows: Array<(error?: Error) => void> = [];
  private socket: Parameters<PdmuxGateway["openAgent"]>[0] | null = null;

  /** `stored`: the host's row now holds what a hello said. */
  constructor(private readonly hostId: string, private readonly stored: (version: string, capabilities: readonly string[]) => void = () => undefined) {
    const none = undefined as never;
    const hosts = {
      applyHello: (_hostId: string, hello: { agentVersion: string; capabilities: readonly string[] }) => new Promise<void>((resolve, reject) => {
        this.rows.push((error) => {
          if (error) return reject(error);
          this.stored(hello.agentVersion, hello.capabilities);
          resolve();
        });
      }),
    } as never;
    this.gateway = new PdmuxGateway({
      database: { assertReady: () => undefined },
      agentTokens: { markUsed: async () => undefined },
      agentConfig: { build: () => new Promise((resolve) => { this.configs.push(() => { resolve({}); }); }) },
      agentAck: { ackAllRepos: async () => 0 },
      agentRegistry: this.registry,
      agentIngest: new AgentIngestService(hosts, none, none, none, { publish: () => undefined } as never, this.registry, none, none, none),
    } as unknown as PdmuxServices);
  }

  /** The socket is open, and nothing was said over it. One still there is replaced, as after a lost network. */
  connect(): void {
    this.received = [];
    const received = this.received;
    this.socket = {
      send: (data: string): number => { received.push(JSON.parse(data) as AgentDownstream); return 1; },
      close: (): void => undefined, terminate: (): void => undefined, ping: (): void => undefined,
    };
    void this.gateway.openAgent(this.socket, { hostId: this.hostId, organizationId: "org", tokenId: "token", tokenExpiresAt: null, verify: false });
  }

  /** Its hello arrives. The row is not written yet. */
  async hello({ version = "0.1.54", terminal, capabilities = [] }: Says = { terminal: TAKES_INPUT }): Promise<void> {
    this.gateway.agentMessage(this.socket!, { type: "hello", hello: { protocolVersion: 1, agentVersion: version, hostname: "build-1", os: "linux", arch: "amd64", capabilities, ...(terminal ? { terminal } : {}) } });
    await this.passes();
    if (!this.registry.hasHello(this.hostId)) throw new Error("The server could not read this hello");
  }

  /** The database answered: the oldest welcome that waits goes out. */
  async welcome(): Promise<void> {
    await this.passes();
    this.configs.shift()!();
    await this.passes();
  }

  /** The database wrote the oldest hello that waits to the host's row, or refused it. */
  async row(error?: Error): Promise<void> {
    this.rows.shift()!(error);
    await this.passes();
  }

  /** Connected, and everything that follows has happened. */
  async back(says?: Says): Promise<void> {
    this.connect();
    await this.hello(says);
    await this.welcome();
    await this.row();
  }

  leave(): void {
    if (this.socket) this.gateway.agentClose(this.socket);
    this.socket = null;
  }

  close(): void {
    this.gateway.close();
  }

  private async passes(): Promise<void> {
    for (let turn = 0; turn < 20; turn++) await Promise.resolve();
  }
}
