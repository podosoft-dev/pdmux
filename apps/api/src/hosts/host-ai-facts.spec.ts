import { afterEach, describe, expect, it } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentHello, AiPrograms, Heartbeat } from "@pdmux/protocol";
import { createAppDataSource } from "../database/app-data-source";
import { APP_ENTITIES } from "../database/entities";
import { BunSqliteDatabaseAdapter } from "../database/sqlite-driver";
import { FleetSetting } from "../fleet/fleet-setting.entity";
import { FleetSettingsService } from "../fleet/fleet-settings.service";
import { fakeAgentReleases } from "../testing/fake-agent-releases";
import { fakeDataSource } from "../testing/fake-data-source";
import { FakeRepository } from "../testing/fake-repository";
import { HostAiFacts } from "./host-ai-facts";
import { HostGitRoot } from "./host-git-root.entity";
import { HostService } from "./host-service.entity";
import { Host } from "./host.entity";
import { HostsService } from "./hosts.service";

const ORG = "org-a";

function build(): { service: HostsService; hosts: FakeRepository<Host>; facts: HostAiFacts } {
  const hosts = new FakeRepository<Host>({ tags: [], capabilities: [], sortOrder: 0, enabled: true });
  const facts = new HostAiFacts();
  const service = new HostsService(
    hosts.asRepository(),
    new FakeRepository<HostService>().asRepository(),
    new FakeRepository<HostGitRoot>().asRepository(),
    new FleetSettingsService(new FakeRepository<FleetSetting>().asRepository()),
    fakeAgentReleases([]),
    fakeDataSource({}),
    undefined,
    facts,
  );
  return { service, hosts, facts };
}

const look: AiPrograms = {
  checkedAt: 1_785_000_000,
  programs: [
    { id: "claude", version: "2.1.340" },
    { id: "codex", version: "0.175.0" },
    { id: "opencode", version: "1.19.6", models: ["local/qwen3-27b"] },
  ],
};

function hello(extra: Partial<AgentHello> = {}): AgentHello {
  return {
    agentVersion: "0.1.42", protocolVersion: 1, hostname: "h", os: "linux", arch: "amd64", capabilities: [],
    connectors: { cloudflared: false }, address: "", update: { canRestart: false, restartMode: "none" },
    terminal: { nativeSessions: false, screenProtocol: 0 }, ...extra,
  } as AgentHello;
}

function beat(extra: Partial<Heartbeat> = {}): Heartbeat {
  return { ts: 1, resource: {}, sessions: [], usage: [], services: [], diagnostics: [], ...extra } as unknown as Heartbeat;
}

describe("[TC-PDAUTO-008] the server keeps each host's installed AI programs", () => {
  it("[TC-PDAUTO-008] stores the look a hello carries and shows it in the host view", async () => {
    const ctx = build();
    const host = await ctx.service.create(ORG, { label: "lab" });
    expect((await ctx.service.getView(ORG, host.id)).aiPrograms).toBeNull();
    expect(ctx.facts.programsOf(host.id)).toBeNull();

    await ctx.service.applyHello(host.id, hello({ aiPrograms: look }));
    expect((await ctx.service.getView(ORG, host.id)).aiPrograms).toEqual(look);
    expect(ctx.facts.programsOf(host.id)).toEqual(["claude", "codex", "opencode"]);
  });

  it("[TC-PDAUTO-008] keeps the last look through heartbeats that carry none, and out of lastHeartbeat", async () => {
    const ctx = build();
    const host = await ctx.service.create(ORG, { label: "lab" });
    await ctx.service.applyHeartbeat(host.id, beat({ aiPrograms: look }));
    await ctx.service.applyHeartbeat(host.id, beat());
    const view = await ctx.service.getView(ORG, host.id);
    expect(view.aiPrograms).toEqual(look);
    expect((await ctx.service.get(ORG, host.id)).lastHeartbeat).not.toHaveProperty("aiPrograms");

    // A reconnect of an agent that has not looked yet does not erase it either.
    await ctx.service.applyHello(host.id, hello());
    expect((await ctx.service.getView(ORG, host.id)).aiPrograms).toEqual(look);

    // A newer look replaces it, uninstalls included.
    const later: AiPrograms = { checkedAt: look.checkedAt + 3600, programs: [{ id: "claude", version: "2.1.341" }] };
    await ctx.service.applyHeartbeat(host.id, beat({ aiPrograms: later }));
    expect(ctx.facts.programsOf(host.id)).toEqual(["claude"]);
  });

  it("[TC-PDAUTO-008] tells a look that found nothing apart from no look", async () => {
    const ctx = build();
    const none = await ctx.service.create(ORG, { label: "none" });
    const old = await ctx.service.create(ORG, { label: "old" });
    await ctx.service.applyHello(none.id, hello({ aiPrograms: { checkedAt: 1, programs: [] } }));
    await ctx.service.applyHello(old.id, hello());
    expect(ctx.facts.programsOf(none.id)).toEqual([]);
    expect(ctx.facts.programsOf(old.id)).toBeNull();
    // A host this process never saw is unknown, not empty.
    expect(ctx.facts.programsOf("00000000-0000-4000-8000-000000000000")).toBeNull();
  });

  it("[TC-PDAUTO-008] learns a stored look from any read of the row, and forgets a removed host", async () => {
    const ctx = build();
    const host = await ctx.service.create(ORG, { label: "lab" });
    await ctx.service.applyHello(host.id, hello({ aiPrograms: look }));
    // A fresh process: nothing in memory until the row is read.
    const restarted = new HostAiFacts();
    const reader = new HostsService(
      ctx.hosts.asRepository(),
      new FakeRepository<HostService>().asRepository(),
      new FakeRepository<HostGitRoot>().asRepository(),
      new FleetSettingsService(new FakeRepository<FleetSetting>().asRepository()),
      fakeAgentReleases([]),
      fakeDataSource({}),
      undefined,
      restarted,
    );
    expect(restarted.programsOf(host.id)).toBeNull();
    await reader.getById(host.id);
    expect(restarted.programsOf(host.id)).toEqual(["claude", "codex", "opencode"]);
    await reader.remove(ORG, host.id);
    expect(restarted.programsOf(host.id)).toBeNull();
  });
});

describe("[TC-PDAUTO-008] the desktop's SQLite schema has the column", () => {
  const roots: string[] = [];
  afterEach(async () => {
    for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
  });

  it("[TC-PDAUTO-008] round-trips a look through entity synchronization", async () => {
    const root = await mkdtemp(join(tmpdir(), "pdmux-ai-programs-"));
    roots.push(root);
    const db = createAppDataSource({
      type: "better-sqlite3", driver: BunSqliteDatabaseAdapter, database: join(root, "desktop.sqlite"),
      entities: APP_ENTITIES, synchronize: true,
    });
    await db.initialize();
    try {
      const repo = db.getRepository(Host);
      await repo.insert({ id: "00000000-0000-4000-8000-000000000001", organizationId: ORG, label: "mac" });
      await repo.update({ id: "00000000-0000-4000-8000-000000000001" }, { aiPrograms: look });
      const row = await repo.findOneByOrFail({ id: "00000000-0000-4000-8000-000000000001" });
      expect(row.aiPrograms).toEqual(look);
    } finally {
      await db.destroy();
    }
  });
});
