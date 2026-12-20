import { describe, expect, it } from "bun:test";
import type { Heartbeat } from "@pdmux/protocol";

import { FleetSettingsService } from "../fleet/fleet-settings.service";
import type { FleetSetting } from "../fleet/fleet-setting.entity";
import { fakeAgentReleases } from "../testing/fake-agent-releases";
import { fakeDataSource } from "../testing/fake-data-source";
import { FakeRepository } from "../testing/fake-repository";
import { clockBehind, hostClock, HostClocks, SAME_CLOCK_MS, viewClock } from "./host-clock";
import type { HostGitRoot } from "./host-git-root.entity";
import type { HostService } from "./host-service.entity";
import type { Host } from "./host.entity";
import { HostsService } from "./hosts.service";

const MINUTE = 60_000;
/** The server's time of a report that its host writes as `SEC` by a clock that is right. */
const NOW = Date.parse("2026-12-19T00:00:00Z");
const SEC = NOW / 1000;

describe("[TC-PDAUTO-556] a host's time is moved to the server's clock, and back, by how far apart the two are", () => {
  it.each([["3 minutes behind", 3 * MINUTE], ["3 minutes ahead", -3 * MINUTE]])("[TC-PDAUTO-556] a host %s", (_name, behind) => {
    const clock = hostClock((NOW - behind) / 1000, NOW);
    expect(clock.now).toBe(NOW - behind);
    // Ten seconds before the report, by either clock.
    expect(clock.toServer(NOW - behind - 10_000)).toBe(NOW - 10_000);
    expect(clock.toHost(NOW - 10_000)).toBe(NOW - behind - 10_000);
  });

  it("[TC-PDAUTO-556] clocks that differ by no more than a report's whole second and its trip are one: nothing is moved", () => {
    for (const late of [0, 999, SAME_CLOCK_MS, -SAME_CLOCK_MS]) {
      const clock = hostClock(SEC, NOW + late);
      expect([clock.toServer(NOW), clock.toHost(NOW)]).toEqual([NOW, NOW]);
    }
    expect(clockBehind(SEC, NOW + SAME_CLOCK_MS + 1)).toBe(SAME_CLOCK_MS + 1);
    expect(clockBehind(SEC, NOW - SAME_CLOCK_MS - 1)).toBe(-SAME_CLOCK_MS - 1);
  });

  it("[TC-PDAUTO-556] a host whose clock nobody knows is taken to have the server's", () => {
    for (const view of [{}, { clockBehindMs: null }]) expect([viewClock(view).toServer(NOW), viewClock(view).toHost(NOW)]).toEqual([NOW, NOW]);
  });
});

describe("[TC-PDAUTO-556] how far a clock is off is read from a host's last few reports", () => {
  /** Reports 5 seconds apart: how late each arrived, and how far the host's clock was behind as it was made. */
  const after = (...reports: { late?: number; behind?: number }[]): number | null => {
    const clocks = new HostClocks();
    reports.forEach(({ late = 100, behind = 0 }, index) => clocks.note("h", (NOW + index * 5_000 - behind) / 1000, NOW + index * 5_000 + late));
    return clocks.behind("h");
  };

  it("[TC-PDAUTO-556] a report that was long on its way does not make a right clock look behind", () => {
    expect(after({}, { late: 30_000 })).toBe(0);
    expect(after({}, { late: 30_000 }, { late: 25_000 })).toBe(0);
    // With nothing else to go by, it is what it looks like.
    expect(after({ late: 30_000 })).toBe(30_000);
  });

  it("[TC-PDAUTO-556] a clock that is set anew is followed at the next report", () => {
    const behind = 3 * MINUTE;
    expect(after({ behind }, { behind })).toBe(behind + 100);
    // Set forward to the right time, and back to it.
    expect(after({ behind }, { behind }, { behind: 0 })).toBe(0);
    expect(after({ behind: -behind }, { behind: -behind }, { behind: 0 })).toBe(0);
    expect(after({}, {}, { behind })).toBe(behind + 100);
    expect(after({}, {}, { behind: -behind })).toBe(-behind + 100);
  });

  it("[TC-PDAUTO-556] a host that has not reported is not known", () => {
    expect(new HostClocks().behind("h")).toBeNull();
  });
});

describe("[TC-PDAUTO-556] a host's view says how far its clock is behind", () => {
  const hosts = new FakeRepository<Host>({ tags: [], capabilities: [], sortOrder: 0, enabled: true });
  /** A server process: what it keeps in memory is gone with it. */
  const started = (): HostsService => new HostsService(
    hosts.asRepository(), new FakeRepository<HostService>().asRepository(), new FakeRepository<HostGitRoot>().asRepository(),
    new FleetSettingsService(new FakeRepository<FleetSetting>().asRepository()), fakeAgentReleases(), fakeDataSource(),
  );
  const beat = (ts: number): Heartbeat => ({ ts, resource: {}, sessions: [], usage: [], services: [], diagnostics: [] }) as unknown as Heartbeat;

  it("[TC-PDAUTO-556] from its first report on, and after a restart from the next", async () => {
    const first = started();
    const host = await first.create("org-a", { label: "lab" });
    const behind = async (service: HostsService): Promise<number | null> => (await service.getView("org-a", host.id)).clockBehindMs;
    expect(await behind(first)).toBeNull();

    const sec = Math.floor(Date.now() / 1000);
    await first.applyHeartbeat(host.id, beat(sec - 180), sec * 1000);
    expect(await behind(first)).toBe(3 * MINUTE);
    expect((await first.list("org-a"))[0]?.clockBehindMs).toBe(3 * MINUTE);

    // The stored report does not say when it arrived: until the host reports, nobody knows.
    const restarted = started();
    expect(await behind(restarted)).toBeNull();
    await restarted.applyHeartbeat(host.id, beat(sec - 170), (sec + 10) * 1000);
    expect(await behind(restarted)).toBe(3 * MINUTE);
  });
});
