import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { AiCliId, AiCliInstallList } from "@pdmux/core";
import { deliveryHarness, type DeliveryHarness } from "../host-credentials/host-credential-delivery.fixture";
import { leaksOf, SENTINEL } from "../host-credentials/host-credentials.fixture";
import { AiCliInstallStateRow } from "./ai-cli-install.entity";

/** What the list of installs says of the sign-ins, over the real questions to a CLI. */

let h: DeliveryHarness;
beforeEach(async () => { h = await deliveryHarness(); });
afterEach(async () => { await h.close(); });

const listOf = (programId: AiCliId, ...hostIds: string[]): AiCliInstallList => ({
  installs: [{
    programId, version: "1.0.0", checkedBy: "digest", revision: "r", files: [], targets: [], createdAt: "", updatedAt: "",
    hosts: hostIds.map((hostId) => ({ hostId, label: hostId, by: "tag", state: "installed", code: null, version: "1.0.0", inUse: null, tries: 1, nextTryAt: null, changedAt: null })),
  }],
  removing: [],
});
const said = (programId: AiCliId, ...hostIds: string[]): unknown[] => h.readiness.withSignIns(listOf(programId, ...hostIds)).installs[0]!.hosts.map(({ signedIn }) => signedIn);
async function arrives(hostId: string, programId: AiCliId): Promise<void> {
  await h.db.getRepository(AiCliInstallStateRow).insert({ hostId, programId, wantedRevision: crypto.randomUUID(), appliedVersion: "1.0.0", state: "installed", code: null, tries: 1, inUse: null, changedAt: new Date(h.clock.now()) });
  h.readiness.installed(hostId, programId);
  await h.settle();
}

describe("the sign-ins in the list", () => {
  it("[TC-PDWEB-594] are yes, no, or unknown for one that was not asked, cannot say or is away, and nothing of the account", async () => {
    const [host, other] = [await h.host(), await h.host()];
    await h.up(host);
    expect(said("claude", host, other)).toEqual([null, null]);
    h.clis.signedIn.set("claude", SENTINEL);
    for (const programId of ["claude", "codex", "opencode"] as const) await arrives(host, programId);
    const calls = h.clis.calls.length;
    expect([said("claude", host, other), said("codex", host), said("opencode", host)]).toEqual([[true, null], [false], [null]]);
    expect(leaksOf(JSON.stringify(h.readiness.withSignIns(listOf("claude", host))))).toEqual([]);
    expect([h.readiness.lastSaid(host, "claude"), h.readiness.lastSaid(host, "codex"), h.readiness.lastSaid(host, "opencode"), h.readiness.lastSaid(other, "claude")]).toEqual([true, false, null, null]);
    await h.settle();
    // Reading runs nothing on a host.
    expect(h.clis.calls.length).toBe(calls);
    await h.down(host);
    expect(said("claude", host)).toEqual([null]);
  });
});
