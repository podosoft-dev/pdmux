import { afterEach, describe, expect, it } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agentUpstreamSchema, type AgentHello, type AiPrograms, type Heartbeat } from "@pdmux/protocol";
import { accountKey, groupAccounts } from "@pdmux/core";
import { plainToInstance } from "class-transformer";
import { validateSync } from "class-validator";
import { createAppDataSource } from "../database/app-data-source";
import { APP_ENTITIES } from "../database/entities";
import { BunSqliteDatabaseAdapter } from "../database/sqlite-driver";
import { FleetSetting } from "../fleet/fleet-setting.entity";
import { FleetSettingsService } from "../fleet/fleet-settings.service";
import { fakeAgentReleases } from "../testing/fake-agent-releases";
import { fakeDataSource } from "../testing/fake-data-source";
import { FakeRepository } from "../testing/fake-repository";
import { AccountUsage } from "../workflows/host-usage";
import { UpdateHostDto } from "./dto/update-host.dto";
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

describe("[TC-PDAUTO-008] [TC-PDAUTO-019] the desktop's SQLite schema has the columns", () => {
  const roots: string[] = [];
  afterEach(async () => {
    for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
  });

  it("[TC-PDAUTO-008] [TC-PDAUTO-019] round-trips a look and labels through entity synchronization", async () => {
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
      // [TC-PDAUTO-019] the labels column too: empty by default, a map once set.
      expect(row.accountLabels).toEqual({});
      await repo.update({ id: row.id }, { accountLabels: { claude: "work" } });
      expect((await repo.findOneByOrFail({ id: row.id })).accountLabels).toEqual({ claude: "work" });
    } finally {
      await db.destroy();
    }
  });
});

describe("[TC-PDAUTO-019] each host keeps a label per provider for the account it bills to", () => {
  it("[TC-PDAUTO-019] stores labels from an update and answers accountOf from them", async () => {
    const ctx = build();
    const host = await ctx.service.create(ORG, { label: "lab" });
    expect(ctx.facts.accountOf(host.id, "claude")).toBeNull();

    await ctx.service.update(ORG, host.id, { accountLabels: { claude: " work ", codex: "" } });
    const view = await ctx.service.getView(ORG, host.id);
    expect(view.accountLabels).toEqual({ claude: "work" });
    expect(ctx.facts.accountOf(host.id, "claude")).toBe("work");
    expect(ctx.facts.accountOf(host.id, "codex")).toBeNull();

    // Clearing the field removes it; a later update without the key keeps them.
    await ctx.service.update(ORG, host.id, { description: "x" });
    expect((await ctx.service.getView(ORG, host.id)).accountLabels).toEqual({ claude: "work" });
    await ctx.service.update(ORG, host.id, { accountLabels: { claude: "" } });
    expect(ctx.facts.accountOf(host.id, "claude")).toBeNull();
  });

  it("[TC-PDAUTO-019] lets the usage report's own label win, and fills the view's rows from the host otherwise", async () => {
    const ctx = build();
    const host = await ctx.service.create(ORG, { label: "lab" });
    await ctx.service.update(ORG, host.id, { accountLabels: { claude: "work", codex: "home" } });
    await ctx.service.applyHeartbeat(host.id, beat({
      usage: [
        { provider: "claude", processes: 1, ts: 1, windows: [] },
        { provider: "codex", account: "team", processes: 1, ts: 1, windows: [] },
      ],
    }));
    expect(ctx.facts.accountOf(host.id, "claude")).toBe("work");
    expect(ctx.facts.accountOf(host.id, "codex")).toBe("team");
    const usage = (await ctx.service.getView(ORG, host.id)).usage;
    expect(usage.map((row) => [row.provider, row.account])).toEqual([["claude", "work"], ["codex", "team"]]);
  });

  it("[TC-PDAUTO-617] keeps when an account's last limit reset, from the agent's frame to the view a pick reads", async () => {
    const ctx = build();
    const now = Date.now();
    const sec = Math.floor(now / 1000);
    const [a, b] = [await ctx.service.create(ORG, { label: "a" }), await ctx.service.create(ORG, { label: "b" })];
    for (const { id } of [a, b]) await ctx.service.update(ORG, id, { accountLabels: { codex: "work" } });
    const sent = { type: "heartbeat", heartbeat: { ts: sec, usage: [{ provider: "codex", processes: 0, ts: sec - 600, windows: [], resetAt: sec - 60 }] } };
    const frame = agentUpstreamSchema.parse(JSON.parse(JSON.stringify(sent)));
    if (frame.type !== "heartbeat") throw new Error("not a heartbeat");
    await ctx.service.applyHeartbeat(a.id, frame.heartbeat);
    await ctx.service.applyHeartbeat(b.id, { ...frame.heartbeat, usage: [] });
    const views = await ctx.service.list(ORG);
    expect(views.find(({ id }) => id === a.id)?.usage).toEqual([{ provider: "codex", account: "work", processes: 0, ts: sec - 600, windows: [], resetAt: sec - 60 }]);
    const left = new AccountUsage(views, "codex", now);
    for (const { id } of [a, b]) expect(left.leftOn(id)).toMatchObject({ remainingPct: 100, window: null });
  });

  it("[TC-PDAUTO-019] makes the same provider and label on two hosts one account", async () => {
    const ctx = build();
    const a = await ctx.service.create(ORG, { label: "a" });
    const b = await ctx.service.create(ORG, { label: "b" });
    await ctx.service.update(ORG, a.id, { accountLabels: { claude: "Work" } });
    await ctx.service.update(ORG, b.id, { accountLabels: { claude: "work", codex: "work" } });
    const groups = groupAccounts(await ctx.service.list(ORG));
    expect(groups.map((group) => [group.provider, group.hostIds.length])).toEqual([["claude", 2], ["codex", 1]]);
    expect(accountKey("claude", ctx.facts.accountOf(a.id, "claude")!)).toBe(accountKey("claude", ctx.facts.accountOf(b.id, "claude")!));
  });

  it("[TC-PDAUTO-019] refuses a label that is not one, and a key that is not a provider", () => {
    const errors = (accountLabels: unknown) =>
      validateSync(plainToInstance(UpdateHostDto, { accountLabels }), { whitelist: true, forbidNonWhitelisted: true }).map((e) => e.property);
    expect(errors({ claude: "work", codex: "" })).toEqual([]);
    expect(errors({ claude: "w".repeat(65) })).toEqual(["accountLabels"]);
    expect(errors({ "Not A Provider": "x" })).toEqual(["accountLabels"]);
    expect(errors({ claude: 7 })).toEqual(["accountLabels"]);
    expect(errors(["claude"])).toEqual(["accountLabels"]);
  });
});
