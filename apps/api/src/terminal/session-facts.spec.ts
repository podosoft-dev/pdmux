import { describe, expect, it } from "bun:test";

import { AgentRegistryService } from "../agents/agent-registry.service";
import { FleetSettingsService } from "../fleet/fleet-settings.service";
import type { FleetSetting } from "../fleet/fleet-setting.entity";
import type { HostGitRoot } from "../hosts/host-git-root.entity";
import type { HostService } from "../hosts/host-service.entity";
import type { HostView } from "../hosts/host-view";
import type { Host } from "../hosts/host.entity";
import { HostsService } from "../hosts/hosts.service";
import { fakeAgentReleases } from "../testing/fake-agent-releases";
import { fakeDataSource } from "../testing/fake-data-source";
import { FakeRepository } from "../testing/fake-repository";
import { addSessionFacts } from "./session-facts";
import { TerminalRelayService } from "./terminal-relay.service";

const ORG = "org-a";
const AT = 1_797_600_000;

describe("[TC-PDAUTO-485] every host view counts the panes open now, with each session's switches", () => {
  it("[TC-PDAUTO-485] a pane opened since the host's last report counts in the list and in one host's view, until it is closed", async () => {
    const rows = new FakeRepository<Host>({ tags: [], capabilities: [], sortOrder: 0, enabled: true });
    const settings = new FleetSettingsService(new FakeRepository<FleetSetting>().asRepository());
    const hosts = new HostsService(
      rows.asRepository(), new FakeRepository<HostService>().asRepository(), new FakeRepository<HostGitRoot>().asRepository(), settings, fakeAgentReleases(), fakeDataSource(),
    );
    const registry = new AgentRegistryService();
    const relay = new TerminalRelayService(registry);
    const automation = { enabled: true, enabledFrom: "organization", wakeOnNotes: true, wakeOnNotesFrom: "organization", lease: null, pending: null } as const;
    const decorate = async (_organizationId: string, views: HostView[]): Promise<HostView[]> =>
      views.map((view) => ({ ...view, sessions: view.sessions.map((session) => ({ ...session, automation })) }));
    addSessionFacts(hosts, { decorate }, relay);
    const host = await rows.asRepository().save({
      organizationId: ORG, label: "build", lastSeenAt: new Date(AT * 1_000),
      lastHeartbeat: { ts: AT, sessions: [{ name: "main", backend: "tmux", tmuxId: "$1", attached: 0, windows: 1 }] },
    } as unknown as Host);
    const seen = async (): Promise<unknown[]> => {
      const views = [(await hosts.list(ORG))[0]!, await hosts.getView(ORG, host.id)];
      return views.map(({ sessions: [session] }) => [session!.attached, session!.automation?.enabledFrom]);
    };
    expect(await seen()).toEqual([[0, "organization"], [0, "organization"]]);
    registry.register(host.id, { send: () => undefined, close: () => undefined }, "token-1");
    const connection = relay.openConnection({
      socket: { bufferedAmount: 0, send: () => undefined, close: () => undefined }, hostId: host.id, hostLabel: "build",
      principal: { userId: "u1", userName: "u1", userEmail: "u1@example.com", scopeId: ORG }, bufferBytes: 1 << 20,
    });
    relay.handleClientFrame(connection, { type: "open", termId: "t1", target: { kind: "session", session: "main", cols: 80, rows: 24 } });
    expect(await seen()).toEqual([[1, "organization"], [1, "organization"]]);
    relay.handleClientFrame(connection, { type: "close", termId: "t1" });
    expect(await seen()).toEqual([[0, "organization"], [0, "organization"]]);
  });
});
