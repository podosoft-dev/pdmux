import { afterEach, describe, expect, it } from "bun:test";
import type { AgentLocalRequest, AgentLocalResult } from "@pdmux/protocol";
import { getMetadataArgsStorage, type QueryRunner } from "typeorm";

import { AgentLocalService } from "../agents/agent-local.service";
import { claimsHarness, HOST_A, HOST_B, HOST_X, ORG, type ClaimsHarness } from "../claims/testing/claims-harness";
import { Host } from "../hosts/host.entity";
import { AutomationSlot } from "./automation-slot.entity";
import { AutomationSlots, leaseResource } from "./automation-slots";
import { registerGrantOperations } from "./lease-grants-local";
import { AddLeaseGrants1792790000000 } from "../migrations/1792790000000-AddLeaseGrants";

const open: ClaimsHarness[] = [];

afterEach(async () => {
  for (const harness of open.splice(0)) await harness.close();
});

let sequence = 0;
const requestId = (): string => `00000000-0000-4000-8000-${String(++sequence).padStart(12, "0")}`;
const LEASE = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const by = { id: "person-1", name: "Reviewer" };

/** The local service with the grant operation, over a real slots table and real hosts. */
async function harness(): Promise<{ h: ClaimsHarness; slots: AutomationSlots; ask(hostId: string, session: AgentLocalRequest["session"], grant: string): Promise<AgentLocalResult> }> {
  const h = await claimsHarness();
  open.push(h);
  const hosts = h.db.getRepository(Host);
  const slots = new AutomationSlots(h.db, h.db.getRepository(AutomationSlot), () => h.clock.now, () => undefined);
  const local = new AgentLocalService({ getById: (id) => hosts.findOne({ where: { id } }) }, () => true, undefined, () => h.clock.now);
  registerGrantOperations(local, slots);
  return { h, slots, ask: (hostId, session, grant) => local.handle(hostId, { requestId: requestId(), op: "grantCheck", session, grantCheck: { grant } }) };
}

async function leased(slots: AutomationSlots, h: ClaimsHarness, hostId: string, organizationId: string, tmuxId: string, holderId = LEASE): Promise<void> {
  await slots.claim([{ resource: leaseResource(hostId, "tmux", tmuxId), organizationId, hostId, kind: "lease", holderId, expiresAt: new Date(h.clock.now + 60_000) }]);
}

describe("[TC-PDCOORD-035] a session asks whether the lease on it holds a grant, and hears only about itself", () => {
  it("[TC-PDCOORD-035] held, not held, and no lease at all", async () => {
    const { h, slots, ask } = await harness();
    const me = { backend: "tmux", tmuxId: "$3" } as const;
    expect(await ask(HOST_A, me, "push-main")).toMatchObject({ op: "grantCheck", code: "ok", grantCheck: { held: false }, message: "No workflow run holds a lease on this session." });
    await leased(slots, h, HOST_A, ORG, "$3");
    expect((await ask(HOST_A, me, "push-main")).grantCheck).toEqual({ held: false });
    await slots.attachGrants(LEASE, { runId: "run-1", names: ["push-main"], by });
    expect((await ask(HOST_A, me, "push-main")).grantCheck).toEqual({ held: true });
    expect(await ask(HOST_A, me, "deploy")).toMatchObject({ grantCheck: { held: false }, message: "The lease on this session does not hold deploy." });
  });

  it("[TC-PDCOORD-035] another session, another host and another organization's lease answer as no grant", async () => {
    const { h, slots, ask } = await harness();
    await leased(slots, h, HOST_A, ORG, "$3");
    await slots.attachGrants(LEASE, { runId: "run-1", names: ["push-main"], by });
    // The same tmux id on another host, and another session on the same host, hold nothing.
    expect((await ask(HOST_B, { backend: "tmux", tmuxId: "$3" }, "push-main")).grantCheck).toEqual({ held: false });
    expect((await ask(HOST_A, { backend: "tmux", tmuxId: "$4" }, "push-main")).grantCheck).toEqual({ held: false });
    // A lease row filed under another organization than the asking host's is not read.
    await leased(slots, h, HOST_X, ORG, "$9", "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb");
    await slots.attachGrants("bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", { runId: "run-2", names: ["push-main"], by });
    expect((await ask(HOST_X, { backend: "tmux", tmuxId: "$9" }, "push-main")).grantCheck).toEqual({ held: false });
  });

  it("[TC-PDCOORD-035] after the lease ends the next question hears not held: nothing is kept", async () => {
    const { h, slots, ask } = await harness();
    const me = { backend: "tmux", tmuxId: "$3" } as const;
    await leased(slots, h, HOST_A, ORG, "$3");
    await slots.attachGrants(LEASE, { runId: "run-1", names: ["push-main"], by });
    expect((await ask(HOST_A, me, "push-main")).grantCheck).toEqual({ held: true });
    await slots.release(LEASE);
    expect((await ask(HOST_A, me, "push-main")).grantCheck).toEqual({ held: false });
    await leased(slots, h, HOST_A, ORG, "$3");
    await slots.attachGrants(LEASE, { runId: "run-1", names: ["push-main"], by });
    h.clock.now += 61_000;
    expect((await ask(HOST_A, me, "push-main")).grantCheck).toEqual({ held: false });
  });
});

describe("[TC-PDCOORD-036] the migration adds the column the entity declares, and nothing else", () => {
  it("[TC-PDCOORD-036] adds a nullable grants column to the slots table, and drops it on the way down", async () => {
    const queries: string[] = [];
    const runner = { query: (sql: string): Promise<unknown[]> => (queries.push(sql), Promise.resolve([])) } as unknown as QueryRunner;
    await new AddLeaseGrants1792790000000().up(runner);
    expect(queries).toEqual(['ALTER TABLE "automation_slots" ADD COLUMN "grants" jsonb']);
    const column = getMetadataArgsStorage().columns.find((entry) => entry.target === AutomationSlot && entry.propertyName === "grants");
    expect(column?.options).toMatchObject({ type: "jsonb", nullable: true });
    await new AddLeaseGrants1792790000000().down(runner);
    expect(queries.at(-1)).toBe('ALTER TABLE "automation_slots" DROP COLUMN "grants"');
  });
});
