import { describe, expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { Elysia } from "elysia";
import { agentConfigSchema } from "@pdmux/protocol";
import { TerminalRelay } from "../../web/src/lib/dashboard/terminal-relay";
import { AgentIngestService } from "../src/agents/agent-ingest.service";
import { AgentRegistryService } from "../src/agents/agent-registry.service";
import type { AppContext } from "../src/core/services";
import { PdmuxGateway } from "../src/pdmux/pdmux.gateway";
import type { PdmuxServices } from "../src/pdmux/pdmux.services";
import { createPdmuxWsPlugin } from "../src/pdmux/pdmux.ws";
import { TerminalRelayService } from "../src/terminal/terminal-relay.service";

/** Static Linux agent binaries, one or more versions, separated by `:` (docs/NATIVE-SESSIONS.md, "Compatibility"). */
const agents = (process.env.PDMUX_RECONNECT_AGENTS ?? "").split(":").filter(Boolean);
const HOST = randomUUID();
const KEY = randomUUID();
const PERSON = { user: { id: "test", name: "Test", email: "test@example.com" }, session: {} };
/** How long the server takes to read a host's configuration, which its welcome waits for: the hello is always first. */
const READ_MS = 400;

async function until(what: string, done: () => boolean | Promise<boolean>, within = 30_000): Promise<void> {
  const deadline = Date.now() + within;
  while (!(await done())) {
    if (Date.now() > deadline) throw new Error(`Timed out: ${what}`);
    await Bun.sleep(25);
  }
}

async function docker(...args: string[]): Promise<string> {
  const child = Bun.spawn(["docker", ...args], { stdout: "pipe", stderr: "pipe" });
  const [out, errors, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  if (code !== 0) throw new Error(`docker ${args[0]}: ${errors}`);
  return out.trim();
}

/** A host whose sessions outlive its agent, as under a service manager. Nothing of it is left once it is removed. */
class Machine {
  private readonly name = `pdmux-reconnect-test-${randomUUID()}`;
  async boot(binary: string, origin: string): Promise<void> {
    await docker("run", "--detach", "--rm", "--name", this.name, "--network", "host", "--read-only", "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
      "--tmpfs", "/tmp", "--tmpfs", "/root:exec", "--env", "HOME=/root", "--env", `CONFIG=${JSON.stringify({ server: origin, token: KEY, hostname: "reconnect-test", logLevel: "error" })}`,
      "--volume", `${resolve(binary)}:/agent:ro`, "--entrypoint", "/bin/sh", `oven/bun:${Bun.version}-alpine`,
      "-c", "umask 077; printf %s \"$CONFIG\" > /root/agent.json; exec sleep 100000");
    await until("the machine's configuration", () => docker("exec", this.name, "test", "-s", "/root/agent.json").then(() => true, () => false));
  }
  version(): Promise<string> { return docker("exec", this.name, "/agent", "--version"); }
  async start(): Promise<void> {
    await docker("exec", "--detach", this.name, "/bin/sh", "-c", "echo $$ > /tmp/agent.pid; exec /agent run --config /root/agent.json > /tmp/agent.log 2>&1");
  }
  async stop(): Promise<void> {
    await docker("exec", this.name, "/bin/sh", "-c", "pid=$(cat /tmp/agent.pid); kill $pid; while kill -0 $pid 2>/dev/null; do sleep 0.05; done");
  }
  async remove(): Promise<void> { await docker("rm", "--force", "--volumes", this.name).catch(() => undefined); }
}

/** One run of the server. Accounts, the host's row and its configuration are stand-ins; sockets, gateway, ingest and relay are real. */
function serve(port: number) {
  const none = undefined as never;
  const registry = new AgentRegistryService();
  const relay = new TerminalRelayService(registry);
  relay.attach();
  const host = { id: HOST, organizationId: "personal:test", label: "reconnect-test", enabled: true };
  const refused: string[] = [];
  registry.onTerminalFrame((_host, frame) => { if (frame.type === "error") refused.push(frame.message); });
  const hosts = { get: async () => host, getById: async () => host, admitAgent: async () => undefined, applyHello: async () => undefined, applyHeartbeat: async () => undefined, touch: async () => undefined };
  const gateway = new PdmuxGateway({
    database: { assertReady: () => undefined },
    hosts,
    auth: { session: async () => PERSON },
    fleetSettings: { resolve: async () => ({ terminalBufferBytes: 1 << 20 }) },
    agentTokens: { resolveOrReason: async (key: string) => key === KEY ? { hostId: HOST, token: { id: "token", expiresAt: null } } : { refusal: "unknown", hostId: null }, markUsed: async () => undefined },
    agentAuthFailures: { record: async () => undefined },
    agentConfig: { build: async () => { await Bun.sleep(READ_MS); return agentConfigSchema.parse({}); } },
    agentAck: { ackAllRepos: async () => 0 },
    agentRegistry: registry,
    agentIngest: new AgentIngestService(hosts as never, { recordHeartbeat: async () => null } as never, none, { resolve: async () => ({ metricStepSec: 10 }) } as never, { publish: () => undefined } as never, registry, none, none, none),
    terminalRelay: relay,
  } as unknown as PdmuxServices);
  const context = { shutdown: { onShutdown: () => () => undefined } } as unknown as AppContext;
  const app = new Elysia().use(createPdmuxWsPlugin(gateway, undefined, async () => undefined)(context)).listen({ hostname: "127.0.0.1", port });
  return { port: app.server!.port!, registry, refused, stop: async () => { gateway.close(); relay.detach(); await app.server!.stop(true); } };
}

describe.skipIf(agents.length === 0)("[TC-PDAUTO-259] an open native terminal, with the page, the server and the agent as they are", () => {
  for (const binary of agents) {
    it(`[TC-PDAUTO-259] comes back after restarts of the agent, the server and both: ${binary}`, async () => {
      const machine = new Machine();
      let server = serve(0);
      const origin = `http://127.0.0.1:${server.port}`;
      const page = new TerminalRelay({ url: `${origin.replace("http", "ws")}/terminal/ws`, messages: { failed: (message) => `REFUSED ${message}` } });
      let seen = "";
      const exits: Array<number | null> = [];
      try {
        await machine.boot(binary, origin);
        const version = await machine.version();
        await machine.start();
        await until("the agent", () => server.registry.hasHello(HOST));
        // The first open is on a host that is long there; the restarts are what is looked at.
        await Bun.sleep(READ_MS * 2);
        const pane = page.open({ slotId: "pane", hostId: HOST, kind: "session", backend: "native", session: "kept", intent: "create", cols: 100, rows: 30 } as Parameters<TerminalRelay["open"]>[0]);
        pane.onData((data) => { seen += data; });
        pane.onExit((code) => { exits.push(code); });
        let round = 0;
        /** Types until the session answers: a key typed while there is no agent goes nowhere. The shell holds `kept` since the first time. */
        const answers = async (after: string): Promise<void> => {
          round += 1;
          const from = Date.now();
          await until(`${version} to answer after ${after}`, async () => {
            pane.send(`${round === 1 ? "kept=yes; " : ""}echo "$kept-$((${round} * 1000 + 7))"\r`);
            await Bun.sleep(200);
            return exits.length > 0 || seen.includes(`yes-${round}007`);
          });
          console.info(`${version}: after ${after}, ${Date.now() - from} ms`);
          expect([after, exits, seen.includes("REFUSED"), server.refused]).toEqual([after, [], false, []]);
        };
        await answers("it was opened");
        for (let time = 1; time <= 3; time++) {
          await machine.stop();
          await until("the agent to be gone", () => !server.registry.isConnected(HOST));
          await machine.start();
          await answers(`restart ${time} of the agent`);
        }
        await server.stop();
        server = serve(server.port);
        await answers("the server restarted");
        for (let time = 1; time <= 3; time++) {
          await Promise.all([machine.stop(), server.stop()]);
          server = serve(server.port);
          await machine.start();
          await answers(`restart ${time} of both`);
        }
      } finally {
        page.dispose();
        await machine.remove();
        await server.stop();
      }
    }, 300_000);
  }
});
