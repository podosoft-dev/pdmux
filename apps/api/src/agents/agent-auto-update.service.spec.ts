import { beforeEach, describe, expect, it } from "bun:test";
import type { UpdateStatus } from "@pdmux/protocol";
import { FleetSetting } from "../fleet/fleet-setting.entity";
import { FleetSettingsService } from "../fleet/fleet-settings.service";
import { HostGitRoot } from "../hosts/host-git-root.entity";
import { HostService } from "../hosts/host-service.entity";
import { Host } from "../hosts/host.entity";
import { HostsService } from "../hosts/hosts.service";
import { fakeAgentReleases } from "../testing/fake-agent-releases";
import { fakeDataSource } from "../testing/fake-data-source";
import { FakeRepository } from "../testing/fake-repository";
import { AUTO_UPDATE_TIMEOUT_MS, DOWNLOAD_RETRY_MS, AgentAutoUpdateService } from "./agent-auto-update.service";
import { AgentRegistryService, type AgentSocket } from "./agent-registry.service";
import type { PublishedRelease } from "./agent-release.service";
import { AgentUpdateService } from "./agent-update.service";

const ORG = "org-a";
const LATEST = "1.2.0";

function release(version: string): PublishedRelease {
  return {
    version,
    artifacts: [{ os: "linux", arch: "amd64", path: `/agent/${version}/pdmux-agent-linux-amd64`, sha256: "a".repeat(64), bytes: 9_000_000 }],
  };
}

async function build(): Promise<{
  auto: AgentAutoUpdateService;
  hosts: HostsService;
  hostRepo: FakeRepository<Host>;
  settings: FleetSettingsService;
  frames: Map<string, { type: string; update: { version: string; commandId: string } }[]>;
  connect: (hostId: string) => void;
  clock: { now: number };
  registry: AgentRegistryService;
  updates: AgentUpdateService;
}> {
  const hostRepo = new FakeRepository<Host>({ tags: [], capabilities: [], sortOrder: 0, enabled: true });
  const settings = new FleetSettingsService(new FakeRepository<FleetSetting>().asRepository());
  const releases = fakeAgentReleases([release(LATEST), release("1.1.0")]);
  const hosts = new HostsService(
    hostRepo.asRepository(),
    new FakeRepository<HostService>().asRepository(),
    new FakeRepository<HostGitRoot>().asRepository(),
    settings,
    releases,
    fakeDataSource(),
  );
  const registry = new AgentRegistryService();
  const frames = new Map<string, { type: string; update: { version: string; commandId: string } }[]>();
  const connect = (hostId: string): void => {
    const socket: AgentSocket = {
      send: (data: string) => {
        frames.set(hostId, [...(frames.get(hostId) ?? []), JSON.parse(data)]);
      },
      close: () => undefined,
    };
    registry.register(hostId, socket, `token-${hostId}`);
  };
  const clock = { now: 1_000_000 };
  const updates = new AgentUpdateService(hosts, registry, releases);
  const auto = new AgentAutoUpdateService(hosts, registry, releases, updates, settings, () => clock.now);
  return { auto, hosts, hostRepo, settings, frames, connect, clock, registry, updates };
}

describe("[TC-PDHOST-037] automatic agent updates", () => {
  let ctx: Awaited<ReturnType<typeof build>>;

  beforeEach(async () => {
    ctx = await build();
  });

  async function host(label: string, agentVersion: string, connected = true): Promise<string> {
    const created = await ctx.hosts.create(ORG, { label });
    await ctx.hostRepo.update({ id: created.id }, { os: "linux", arch: "amd64", agentVersion });
    if (connected) ctx.connect(created.id);
    return created.id;
  }

  async function hello(hostId: string): Promise<void> {
    ctx.auto.handleEvent({ type: "host.hello", hostId });
    await ctx.auto.idle();
  }

  async function report(hostId: string, phase: UpdateStatus["phase"], agentVersion?: string, why: { code: string | null; message: string } = { code: null, message: "" }): Promise<void> {
    const sent = ctx.frames.get(hostId)?.at(-1);
    await ctx.hostRepo.update(
      { id: hostId },
      {
        ...(agentVersion ? { agentVersion } : {}),
        lastUpdate: { commandId: sent?.update.commandId ?? crypto.randomUUID(), phase, progressPct: null, currentVersion: agentVersion ?? "1.1.0", targetVersion: LATEST, ...why, shellPanes: 0, sessionPanes: 0 },
      },
    );
    ctx.auto.handleEvent({ type: "host.update", hostId });
    await ctx.auto.idle();
  }

  const sent = (hostId: string): string[] => (ctx.frames.get(hostId) ?? []).filter((f) => f.type === "update").map((f) => f.update.version);

  it("sends an outdated agent the newest build when it says hello, and leaves a current one alone", async () => {
    const old = await host("old", "1.1.0");
    const current = await host("current", LATEST);
    await hello(old);
    await hello(current);
    expect(sent(old)).toEqual([LATEST]);
    expect(sent(current)).toEqual([]);
  });

  it("updates a machine that was offline as soon as it connects", async () => {
    const away = await host("away", "1.1.0", false);
    await hello(away);
    expect(sent(away)).toEqual([]);
    ctx.connect(away);
    await hello(away);
    expect(sent(away)).toEqual([LATEST]);
  });

  it("[TC-PDDESKTOP-041] leaves a desktop-shared row's agent alone and refuses to update it by hand", async () => {
    const shared = await host("shared", "1.1.0");
    const ordinary = await host("ordinary", "1.1.0");
    const linked = new Set([shared]);
    ctx.hosts.setDesktopLinkPolicy({ admit: async () => undefined, revoked: async () => false, shared: async (ids) => new Set(ids.filter((id) => linked.has(id))) });
    // The check does not even ask: a refused request would be logged as a failed update every hello.
    const asked: string[] = [];
    const updateHost = ctx.updates.updateHost.bind(ctx.updates);
    ctx.updates.updateHost = async (...args) => { asked.push(args[1]); return updateHost(...args); };
    await hello(shared);
    await hello(ordinary);
    expect(asked).toEqual([ordinary]);
    expect(sent(shared)).toEqual([]);
    expect(sent(ordinary)).toEqual([LATEST]);
    const updates = new AgentUpdateService(ctx.hosts, ctx.registry, fakeAgentReleases([release(LATEST)]));
    await expect(updates.updateHost(ORG, shared, {})).rejects.toMatchObject({ code: "AGENT_UPDATE_DESKTOP_MANAGED", statusCode: 409 });
  });

  it("does nothing when the fleet turned automatic updates off", async () => {
    await ctx.settings.update(ORG, { agentAutoUpdate: false });
    const old = await host("old", "1.1.0");
    await hello(old);
    expect(sent(old)).toEqual([]);
  });

  it("updates one host first, then up to three once one runs the new version", async () => {
    const ids = await Promise.all(["a", "b", "c", "d", "e"].map((label) => host(label, "1.1.0")));
    for (const id of ids) await hello(id);
    expect(ids.filter((id) => sent(id).length > 0)).toHaveLength(1);
    const canary = ids.find((id) => sent(id).length > 0) as string;

    await report(canary, "done", LATEST);
    // The canary finished; the rest go three at a time.
    expect(ids.filter((id) => id !== canary && sent(id).length > 0)).toHaveLength(3);
  });

  it("does not send a hello twice an update while one is on its way", async () => {
    const old = await host("old", "1.1.0");
    await hello(old);
    await report(old, "downloading");
    await hello(old);
    expect(sent(old)).toEqual([LATEST]);
  });

  it("a host updated by hand is not sent the version again when its report is stored before its hello", async () => {
    const id = await host("by-hand", "1.1.0");
    const why = { code: "SESSIONS_AT_RISK", message: "kept" };
    await hello(id);
    await report(id, "failed", undefined, why);
    await ctx.updates.updateHost(ORG, id, { version: LATEST });
    expect(sent(id)).toEqual([LATEST, LATEST]);
    // The new process says hello and reports `done` at once; the report is stored first.
    await report(id, "done");
    expect(sent(id)).toEqual([LATEST, LATEST]);
    await ctx.hostRepo.update({ id }, { agentVersion: LATEST });
    await hello(id);
    expect(sent(id)).toHaveLength(2);
    // One put back on an older build since is outdated like any other, and its hello says so.
    await ctx.hostRepo.update({ id }, { agentVersion: "1.1.0" });
    await hello(id);
    expect(sent(id)).toHaveLength(3);
  });

  it("never sends a host again the version it rolled back from", async () => {
    const old = await host("old", "1.1.0");
    await hello(old);
    await report(old, "rolledBack");
    await hello(old);
    expect(sent(old)).toEqual([LATEST]);
  });

  it("stops sending a version after two hosts fail it", async () => {
    const ids = await Promise.all(["a", "b", "c"].map((label) => host(label, "1.1.0")));
    for (const id of ids) await hello(id);
    const first = ids.find((id) => sent(id).length > 0) as string;
    await report(first, "rolledBack");
    const second = ids.find((id) => id !== first && sent(id).length > 0) as string;
    expect(second).toBeDefined();
    await report(second, "failed");
    const third = ids.find((id) => id !== first && id !== second) as string;
    await hello(third);
    expect(sent(third)).toEqual([]);
  });

  it("[TC-PDAGENT-485][TC-PDAGENT-540][TC-PDHOST-072] hosts that kept their sessions do not hold the version back from the others, and are not sent it again", async () => {
    const line =
      "the new binary failed its connection check (exit 1): This update would end the sessions that are open on this host (service.sudo_refused). " +
      "The agent cannot change that itself: sudo asks for a password or does not allow it. pdmux-agent.service needs OOMPolicy=continue and KillMode=process.";
    // And from a service that the installer did not name.
    const notOurs =
      "the new binary failed its connection check (exit 1): This update would end the sessions that are open on this host (service.not_ours). " +
      'pdmux did not install this service and does not change it. Open it with "sudo systemctl edit my-pdmux.service". my-pdmux.service needs KillMode=process.';
    const ids = await Promise.all(["a", "b", "c"].map((label) => host(label, "1.1.0")));
    for (const id of ids) await hello(id);
    const refused: string[] = [];
    while (refused.length < 2) {
      const next = ids.find((id) => !refused.includes(id) && sent(id).length > 0) as string;
      expect(next).toBeDefined();
      refused.push(next);
      await report(next, "failed", undefined, { code: "VERIFY_FAILED", message: refused.length === 1 ? line : notOurs });
    }
    const third = ids.find((id) => !refused.includes(id)) as string;
    expect(sent(third)).toEqual([LATEST]);
    for (const id of refused) {
      await hello(id);
      expect(sent(id)).toEqual([LATEST]);
    }
    // Any other failure of the trial still counts.
    const more = await Promise.all(["d", "e", "f"].map((label) => host(label, "1.1.0")));
    await report(third, "failed", undefined, { code: "VERIFY_FAILED", message: line.replace("KillMode", "patience") });
    for (const id of more) await hello(id);
    const fourth = more.find((id) => sent(id).length > 0) as string;
    await report(fourth, "failed", undefined, { code: "VERIFY_FAILED", message: "the new binary failed its connection check (exit 1): verify failed: no connection within 8000ms" });
    expect(more.filter((id) => sent(id).length > 0)).toEqual([fourth]);
  });

  it("[TC-PDHOST-137] hosts whose own files or service stopped the update do not hold the version back, and are not sent it again", async () => {
    const faults = [
      { code: "SWAP_FAILED", message: "cannot back up the current binary: link /usr/local/bin/pdmux-agent /usr/local/bin/pdmux-agent.bak: operation not permitted" },
      { code: "EXE_NOT_WRITABLE", message: "/usr/local/bin is not writable by this account" },
      { code: "NO_RESTART_SOURCE", message: "no service manager would start this agent again after it exits" },
      { code: "STATE_UNWRITABLE", message: "open /var/lib/pdmux/update.json: permission denied" },
    ];
    const ids = await Promise.all(["a", "b", "c", "d", "e"].map((label) => host(label, "1.1.0")));
    for (const id of ids) await hello(id);
    const stopped: string[] = [];
    for (const fault of faults) {
      const next = ids.find((id) => !stopped.includes(id) && sent(id).length > 0) as string;
      expect(next, fault.code).toBeDefined();
      stopped.push(next);
      await report(next, "failed", undefined, fault);
    }
    const last = ids.find((id) => !stopped.includes(id)) as string;
    expect(sent(last)).toEqual([LATEST]);
    ctx.clock.now += 24 * 60 * 60_000;
    for (const id of stopped) {
      await hello(id);
      expect(sent(id)).toEqual([LATEST]);
    }
  });

  it("[TC-PDHOST-137] a build that was taken back still counts, whatever the code beside it", async () => {
    const ids = await Promise.all(["a", "b", "c"].map((label) => host(label, "1.1.0")));
    for (const id of ids) await hello(id);
    const back: string[] = [];
    while (back.length < 2) {
      const next = ids.find((id) => !back.includes(id) && sent(id).length > 0) as string;
      back.push(next);
      await report(next, "rolledBack", undefined, { code: "SWAP_FAILED", message: "" });
    }
    const third = ids.find((id) => !back.includes(id)) as string;
    await hello(third);
    expect(sent(third)).toEqual([]);
  });

  // What an agent says of a download that failed (its internal/update/download.go).
  const badGateway = { code: "DOWNLOAD_FAILED", message: "the server answered 502 Bad Gateway for the artifact" };
  const brokenOff = { code: "DOWNLOAD_FAILED", message: "unexpected EOF" };
  const refused = { code: "DOWNLOAD_FAILED", message: 'Get "https://pdmux.example.com/agent/1.2.0/pdmux-agent-linux-amd64": dial tcp 192.0.2.1:443: connect: connection refused' };

  it("[TC-PDHOST-070] hosts that could not download a version do not hold it back from the others, and get it later", async () => {
    const ids = await Promise.all(["a", "b", "c", "d"].map((label) => host(label, "1.1.0")));
    for (const id of ids) await hello(id);
    const failed: string[] = [];
    for (const why of [badGateway, brokenOff, refused]) {
      const next = ids.find((id) => !failed.includes(id) && sent(id).length > 0) as string;
      expect(next).toBeDefined();
      failed.push(next);
      await report(next, "downloading");
      await report(next, "failed", undefined, why);
    }
    const last = ids.find((id) => !failed.includes(id)) as string;
    expect(sent(last)).toEqual([LATEST]);
    await report(last, "done", LATEST);
    for (const id of failed) await hello(id);
    expect(failed.map((id) => sent(id).length)).toEqual([1, 1, 1]);
    ctx.clock.now += DOWNLOAD_RETRY_MS[0]!;
    for (const id of failed) await hello(id);
    expect(failed.map((id) => sent(id).length)).toEqual([2, 2, 2]);
  });

  it("[TC-PDHOST-070] waits longer before each further try, and stops after the last", async () => {
    const old = await host("old", "1.1.0");
    await hello(old);
    for (const [index, pause] of DOWNLOAD_RETRY_MS.entries()) {
      expect(pause).toBeGreaterThan(DOWNLOAD_RETRY_MS[index - 1] ?? 0);
      await report(old, "failed", undefined, index % 2 === 0 ? badGateway : { code: "RATE_LIMITED", message: "3 attempts at 1.2.0 in the last 30m0s; not trying again until 2026-12-17T03:30:00Z" });
      ctx.clock.now += pause - 1;
      await hello(old);
      expect(sent(old)).toHaveLength(index + 1);
      ctx.clock.now += 1;
      await hello(old);
      expect(sent(old)).toHaveLength(index + 2);
      // Until the agent answers, the row still holds the failure before: it is not this update's.
      await hello(old);
      await hello(old);
      expect(sent(old)).toHaveLength(index + 2);
    }
    await report(old, "failed", undefined, badGateway);
    ctx.clock.now += 24 * 60 * 60_000;
    await hello(old);
    expect(sent(old)).toHaveLength(DOWNLOAD_RETRY_MS.length + 1);
    // All of it was one host's way to the server, so another host is still sent the version.
    const other = await host("other", "1.1.0");
    await hello(other);
    expect(sent(other)).toEqual([LATEST]);
  });

  it("[TC-PDHOST-070] a server that starts again takes up a host whose download failed before", async () => {
    const old = await host("old", "1.1.0");
    await report(old, "failed", undefined, badGateway);
    expect(sent(old)).toEqual([]);
    ctx.clock.now += DOWNLOAD_RETRY_MS[0]!;
    await hello(old);
    expect(sent(old)).toEqual([LATEST]);
  });

  it("[TC-PDHOST-071] a wrong file and a build that does not start still hold the version back, and are not sent again", async () => {
    const cases = [
      ["failed", { code: "SHA_MISMATCH", message: "the artifact hashes to 00, the update promised aa" }],
      ["failed", { code: "SIZE_MISMATCH", message: "the artifact is 512 bytes, the update promised 9000000" }],
      ["failed", { code: "VERIFY_FAILED", message: "the new binary failed its connection check (exit 2): not found" }],
      ["rolledBack", { code: "PROBATION_EXPIRED", message: "no connection within 300s" }],
      // The agent's own limit, where no download failed before it: something else was tried too often.
      ["failed", { code: "RATE_LIMITED", message: "3 attempts at 1.2.0 in the last 30m0s" }],
    ] as const;
    for (const [phase, why] of cases) {
      ctx = await build();
      const ids = await Promise.all(["a", "b", "c"].map((label) => host(label, "1.1.0")));
      for (const id of ids) await hello(id);
      for (let round = 0; round < 2; round += 1) {
        const next = ids.find((id) => sent(id).length > 0 && !ctx.hostRepo.rows.find((row) => row.id === id)?.lastUpdate) as string;
        await report(next, phase, undefined, why);
      }
      ctx.clock.now += 24 * 60 * 60_000;
      for (const id of ids) await hello(id);
      expect(ids.map((id) => sent(id).length).sort(), why.code).toEqual([0, 1, 1]);
    }
  });

  it("frees the slot of an update that never reported back", async () => {
    const [a, b] = await Promise.all([host("a", "1.1.0"), host("b", "1.1.0")]);
    await hello(a);
    await hello(b);
    const first = sent(a).length > 0 ? a : b;
    const other = first === a ? b : a;
    expect(sent(other)).toEqual([]);
    ctx.clock.now += AUTO_UPDATE_TIMEOUT_MS + 1;
    await hello(first);
    expect(sent(other)).toEqual([LATEST]);
  });
});
