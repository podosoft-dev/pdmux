import { describe, expect, it } from "bun:test";
import type { Heartbeat } from "@pdmux/protocol";

import type { HostClock } from "../hosts/host-clock";
import { HostsService } from "../hosts/hosts.service";
import { AgentIngestService } from "./agent-ingest.service";

const HOST = { id: "11111111-1111-4111-8111-111111111111", organizationId: "org-a", label: "lab", lastHeartbeat: null, lastSeenAt: null };

describe("[TC-PDAUTO-556] a report is handed on with the clock it was written by", () => {
  it.each([["3 minutes behind", 180_000], ["3 minutes ahead", -180_000]])("[TC-PDAUTO-556] a host %s: the leases get its clock, the notices its own now", async (_name, behind) => {
    const rows = { update: async () => ({ affected: 1 }), findOne: async () => HOST } as never;
    const hosts = new HostsService(rows, {} as never, {} as never, {} as never, {} as never, {} as never);
    const ingest = new AgentIngestService(
      hosts, { recordHeartbeat: async () => null } as never, {} as never, { resolve: async () => ({ metricStepSec: 10 }) } as never,
      { publish: () => undefined } as never, {} as never, {} as never, {} as never, {} as never,
    );
    const clocks: HostClock[] = [];
    const told: number[] = [];
    ingest.setDispatches({ settle: async () => undefined, noteHeartbeat: async (_host, _sessions, clock) => { clocks.push(clock); } });
    ingest.setNotices({ noteHeartbeat: async (host) => { told.push(host.reportedAt); } });
    const receivedAt = Date.parse("2026-12-19T00:00:00Z");
    const ts = (receivedAt - behind) / 1000;
    expect(await ingest.handle(HOST.id, { type: "heartbeat", heartbeat: { ts, resource: {} } as unknown as Heartbeat }, receivedAt)).toMatchObject({ ok: true });
    expect(clocks.map((clock) => clock.toHost(receivedAt))).toEqual([ts * 1000]);
    expect(told).toEqual([ts]);
  });
});
