import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { HOST_CREDENTIAL_LIMITS } from "@pdmux/core";
import { setAuditRecorder, type AuditEntry } from "../audit/audit-events";
import { JUDGED_EARLIER } from "../fleet/credential-grant";
import type { FleetSettingsService } from "../fleet/fleet-settings.service";
import { Host } from "../hosts/host.entity";
import { StaleHostsService } from "../hosts/stale-hosts.service";
import { CREDENTIAL_LEAVE_MS } from "./host-credential-delivery";
import { deliveryHarness, FakeAgent, type DeliveryHarness } from "./host-credential-delivery.fixture";
import { credentialsLeftOn } from "./held-credentials";
import { ORG, refusal } from "./host-credentials.fixture";

/** Taking a credential back from the hosts, and what a host leaves behind when it is deleted. */

const MINUTE = 60_000;
let h: DeliveryHarness;
beforeEach(async () => { h = await deliveryHarness(); });
afterEach(async () => { await h.close(); });

const make = async (name: string, targets: { tag?: string; hostId?: string }[], target = name.toUpperCase()): Promise<string> => {
  const { id } = await h.service.create(ORG, { name, kind: "env", target, value: `value of ${name}`, targets }, "u1");
  await h.settle();
  return id;
};
const values = (agent: { kept: Map<string, { value: string }> }): string[] => [...agent.kept.values()].map(({ value }) => value).sort();
const withdrawing = async (): Promise<string[]> => (await h.service.list(ORG)).withdrawing.map(({ name, hosts }) => `${name} ${hosts.map(({ state, code }) => `${state} ${code ?? "-"}`).join()}`);

describe("taking a credential back", () => {
  it("[TC-PDHOST-107] a deleted credential, an assignment that is gone and a tag that is gone all take it from the host", async () => {
    const host = await h.host(["build", "extra"]);
    const deleted = await make("deleted", [{ hostId: host }]);
    const unassigned = await make("unassigned", [{ hostId: host }]);
    await make("untagged", [{ tag: "build" }]);
    await make("covered", [{ tag: "build" }, { tag: "extra" }]);
    const agent = await h.up(host);
    expect(agent.kept.size).toBe(4);
    await h.service.remove(ORG, deleted);
    await h.settle();
    expect(values(agent)).toEqual(["value of covered", "value of unassigned", "value of untagged"]);
    await h.service.update(ORG, unassigned, { targets: [] });
    await h.settle();
    expect(values(agent)).toEqual(["value of covered", "value of untagged"]);
    await h.hosts.update(ORG, host, { tags: ["extra"] }, { granter: JUDGED_EARLIER });
    await h.settle();
    expect(values(agent)).toEqual(["value of covered"]);
    expect((await h.states()).map(({ credentialName, state }) => `${credentialName} ${state}`)).toEqual(["covered applied"]);
    expect(h.audits.filter(({ metadata }) => metadata?.state === "withdrawn").map(({ targetLabel }) => targetLabel)).toEqual(["deleted", "unassigned", "untagged"]);
  });

  it("[TC-PDHOST-107] what the host did not take away stays, says why, and is asked for again", async () => {
    const host = await h.host();
    const id = await make("one", [{ hostId: host }]);
    const agent = await h.up(host);
    agent.keeps.set(id, "CREDENTIAL_FILE_CHANGED");
    await h.service.remove(ORG, id);
    await h.settle();
    expect(await withdrawing()).toEqual(["one withdrawing CREDENTIAL_FILE_CHANGED"]);
    await h.pass(36 * MINUTE);
    expect([agent.lists.length, await withdrawing()]).toEqual([5, ["one withdrawing CREDENTIAL_FILE_CHANGED"]]);
    agent.keeps.clear();
    // A person asks for it, though the credential is no longer in the list of credentials.
    expect((await h.service.apply(ORG, id)).hosts).toMatchObject([{ hostId: host, state: "withdrawing", code: null }]);
    await h.settle();
    expect([await withdrawing(), await h.states()]).toEqual([[], []]);
    expect((await refusal(h.service.apply(ORG, id))).code).toBe("CREDENTIAL_NOT_FOUND");
  });

  it("[TC-PDHOST-107] a file is gone only when the host says so by name; a variable it does not name is gone", async () => {
    const host = await h.host();
    const file = (name: string) => h.service.create(ORG, { name, kind: "file", target: `.${name}`, value: `value of ${name}`, targets: [{ hostId: host }] }, "u1");
    const [kept, variable] = [await file("kept"), await make("variable", [{ hostId: host }])];
    const agent = await h.up(host);
    agent.forgetful = true;
    await h.service.remove(ORG, kept.id);
    await h.service.remove(ORG, variable);
    await h.settle();
    expect(await withdrawing()).toEqual(["kept withdrawing CREDENTIAL_NO_ANSWER"]);
    expect((await h.service.list(ORG)).withdrawing).toMatchObject([{ id: kept.id, kind: "file" }]);
    expect((await h.service.onHost(ORG, host)).credentials).toMatchObject([{ name: "kept", kind: "file" }]);
    // The next connection's answer names it, as the agent's notes do.
    agent.forgetful = false;
    agent.kept.set(kept.id, { revision: kept.revision, value: "x" });
    await h.down(host);
    await h.up(host, undefined, agent);
    expect(await withdrawing()).toEqual([]);
  });

  it("[TC-PDHOST-107] a file the host refused to write leaves nothing to wait for; one it could not write does", async () => {
    const host = await h.host();
    const agent = await h.up(host);
    for (const [name, code, left] of [["there", "CREDENTIAL_FILE_EXISTS", []], ["disk", "CREDENTIAL_WRITE_FAILED", ["disk withdrawing CREDENTIAL_NO_ANSWER"]]] as const) {
      agent.silent = true;
      const { id } = await h.service.create(ORG, { name, kind: "file", target: `.${name}`, value: `value of ${name}`, targets: [{ hostId: host }] }, "u1");
      agent.fails.set(id, code);
      agent.silent = false;
      await h.settle();
      h.deliveries.again([host], id);
      await h.settle();
      expect(await h.stands(host, name)).toBe(`failed ${code}`);
      await h.service.remove(ORG, id);
      await h.settle();
      expect(await withdrawing()).toEqual([...left]);
    }
  });

  it("[TC-PDHOST-107] assigned again while it was being taken away, it is delivered again", async () => {
    const host = await h.host();
    const id = await make("one", [{ hostId: host }]);
    const agent = await h.up(host);
    agent.silent = true;
    await h.service.update(ORG, id, { targets: [] });
    await h.settle();
    const taking = agent.lists.at(-1)!;
    // Assigned again before the answer, and the new list has not left.
    h.service.setDelivery({ changed: () => {}, again: () => {}, reaches: () => true });
    await h.service.update(ORG, id, { targets: [{ hostId: host }] });
    h.answer(host, { syncId: taking.syncId, items: [] });
    await h.settle();
    expect(await h.row(host, "one")).toMatchObject({ wanted: true, state: "waiting", appliedRevision: null });
    agent.silent = false;
    h.deliveries.changed([host]);
    await h.settle();
    expect([values(agent), await h.stands(host, "one")]).toEqual([["value of one"], "applied -"]);
  });
});

describe("a host that is away", () => {
  it("[TC-PDHOST-108] is still named after the deletion, counts to its limit, and is done with its next connection", async () => {
    const host = await h.host();
    const agent = await h.up(host);
    const ids: string[] = [];
    for (let i = 0; i < HOST_CREDENTIAL_LIMITS.perHost; i += 1) ids.push(await make(`c${i}`, [{ hostId: host }]));
    await h.down(host);
    await h.service.remove(ORG, ids[0]!);
    await h.restart();
    expect(await withdrawing()).toEqual(["c0 withdrawing -"]);
    expect((await refusal(make("more", [{ hostId: host }]))).status).toBe(409);
    // The agent process started again too, and knows of nothing it had: not named is gone.
    agent.forgetful = true;
    await h.up(host, undefined, agent);
    expect([await withdrawing(), (await h.states()).length, agent.kept.size]).toEqual([[], 15, 15]);
    await make("more", [{ hostId: host }]);
    expect(await h.stands(host, "more")).toBe("applied -");
  });

  it("[TC-PDHOST-108] gets the new one of the same name and variable, and not the deleted one's state", async () => {
    const host = await h.host();
    const agent = await h.up(host);
    const old = await make("one", [{ hostId: host }]);
    await h.down(host);
    await h.service.remove(ORG, old);
    const { id } = await h.service.create(ORG, { name: "one", kind: "env", target: "ONE", value: "the new value", targets: [{ hostId: host }] }, "u1");
    expect((await h.states()).map(({ credentialId, state }) => `${credentialId === id ? "new" : "old"} ${state}`).sort()).toEqual(["new waiting", "old withdrawing"]);
    await h.up(host, undefined, agent);
    expect([values(agent), (await h.states()).map(({ credentialId, state }) => [credentialId, state])]).toEqual([["the new value"], [[id, "applied"]]]);
  });

  it("[TC-PDHOST-108] a withdrawal that an old agent cannot do says so", async () => {
    const host = await h.host();
    const id = await make("one", [{ hostId: host }]);
    await h.up(host);
    await h.down(host);
    await h.service.remove(ORG, id);
    await h.up(host, null);
    expect(await withdrawing()).toEqual(["one withdrawing AGENT_UPDATE_REQUIRED"]);
  });
});

describe("deleting a host", () => {
  const left = (): unknown[] => h.audits.filter(({ action }) => action === "host-credential.left").map(({ targetId, metadata }) => [targetId, metadata]);

  it("[TC-PDHOST-109] a connected one gives everything up before its row goes", async () => {
    const host = await h.host();
    await make("one", [{ hostId: host }]);
    const agent = await h.up(host);
    const order: string[] = [];
    h.hosts.setRemovedListener(() => { order.push(`gone with ${agent.kept.size}`); });
    expect((await h.service.onHost(ORG, host)).leftBehind).toEqual([]);
    expect(await h.hosts.remove(ORG, host)).toEqual({ id: host, label: "host-1" });
    expect([order, agent.lists.at(-1)?.items, left()]).toEqual([["gone with 0"], [], []]);
    expect(await h.states()).toEqual([]);
  });

  it("[TC-PDHOST-109] one that is away names what stays there, before it is deleted and in the trail", async () => {
    const host = await h.host();
    await make("two", [{ hostId: host }]);
    const one = await make("one", [{ hostId: host }]);
    await h.up(host);
    await h.down(host);
    await h.service.remove(ORG, one);
    // Never sent: nothing of it can be there.
    await make("three", [{ hostId: host }]);
    const before = await h.service.onHost(ORG, host);
    expect([before.leftBehind, before.credentials.map(({ name, kind, state }) => `${name} ${kind} ${state}`)]).toEqual([["one", "two"], ["one env withdrawing", "three env waiting", "two env applied"]]);
    expect(await h.hosts.remove(ORG, host)).toMatchObject({ credentialsLeft: ["one", "two"] });
    expect(left()).toEqual([[host, { credentials: ["one", "two"] }]]);
  });

  it("[TC-PDHOST-109] one that does not answer is waited for ten seconds, and one that goes away meanwhile no longer", async () => {
    for (const ends of ["time", "connection"] as const) {
      const host = await h.host();
      await make(ends, [{ hostId: host }]);
      const agent = await h.up(host);
      agent.silent = true;
      let done: unknown = null;
      const removal = h.hosts.remove(ORG, host).then((result) => { done = result; });
      await h.settle();
      if (ends === "time") {
        await h.pass(CREDENTIAL_LEAVE_MS - 1);
        expect(done).toBeNull();
        await h.pass(1);
      } else await h.down(host);
      await removal;
      expect(done).toMatchObject({ credentialsLeft: [ends] });
    }
  });

  it("[TC-PDHOST-109] a host that could not be deleted gets its credentials back", async () => {
    const host = await h.host();
    await make("one", [{ hostId: host }]);
    const agent = await h.up(host);
    h.hosts.addRemovingListener(() => { throw new Error("the row stays"); });
    await expect(h.hosts.remove(ORG, host)).rejects.toThrow("the row stays");
    await h.settle();
    expect([values(agent), await h.stands(host, "one"), left()]).toEqual([["value of one"], "applied -", []]);
  });

  it("[TC-PDHOST-109] a removing listener that fails first keeps the host's credentials where they are", async () => {
    const host = await h.host();
    await make("one", [{ hostId: host }]);
    const agent = await h.up(host);
    (h.hosts as unknown as { removingListeners: unknown[] }).removingListeners.unshift(() => { throw new Error("the tunnel is still there"); });
    await expect(h.hosts.remove(ORG, host)).rejects.toThrow("the tunnel is still there");
    expect([agent.lists.length, agent.kept.size]).toEqual([1, 1]);
  });

  it("[TC-PDHOST-109] one that is deleted for being away too long names them in the trail as well", async () => {
    const host = await h.host();
    await make("one", [{ hostId: host }]);
    await h.up(host);
    await h.down(host);
    await h.db.getRepository(Host).update({ id: host }, { lastSeenAt: new Date(h.clock.now() - 90 * 24 * 60 * MINUTE) });
    const trail: AuditEntry[] = [];
    const restore = setAuditRecorder({ record: async (entry) => { trail.push(entry); }, recordLater: (entry) => { trail.push(entry); } });
    try {
      const settings = { resolve: async () => ({ staleHostRetentionDays: 30 }) } as unknown as FleetSettingsService;
      const sweep = new StaleHostsService(h.db.getRepository(Host), settings, (id) => credentialsLeftOn(h.db.manager, id));
      expect((await sweep.runOnce(new Date(h.clock.now()))).removed).toBe(1);
    } finally { restore(); }
    expect(trail).toMatchObject([{ action: "host.prune", metadata: { credentialsLeft: ["one"] } }]);
  });

  it("[TC-PDHOST-110] a host cannot move to another organization before the last withdrawal is confirmed", async () => {
    const host = await h.host();
    const id = await make("one", [{ hostId: host }]);
    const agent = await h.up(host);
    await h.down(host);
    await h.service.remove(ORG, id);
    spyOn(h.hosts as unknown as { resolveUserScope(): Promise<string> }, "resolveUserScope").mockResolvedValue("org-b");
    const move = (): Promise<unknown> => h.hosts.move(ORG, host, "somebody@example.com", { granter: JUDGED_EARLIER });
    expect((await refusal(move())).code).toBe("HOST_HOLDS_CREDENTIALS");
    await h.up(host, undefined, agent);
    await move();
    expect((await h.db.getRepository(Host).findOneByOrFail({ id: host })).organizationId).toBe("org-b");
  });

  it("[TC-PDHOST-124] one that connects again while it is deleted is sent nothing, and what stays there is in the trail", async () => {
    for (const present of [true, false]) {
      const host = await h.host();
      const name = present ? "present" : "away";
      await make(name, [{ hostId: host }]);
      await h.service.create(ORG, { name: `${name}-login`, kind: "login", target: "codex-api-key", value: "a login value", targets: [{ hostId: host }] }, "u1");
      const agent = await h.up(host);
      if (!present) await h.down(host);
      agent.silent = true;
      // The row goes only after the host is back: another listener takes its time.
      let go!: () => void;
      const listeners = (h.hosts as unknown as { removingListeners: ((hostId: string) => unknown)[] }).removingListeners;
      const slow = (): Promise<void> => new Promise((resolve) => { go = resolve; });
      listeners.push(slow);
      const removal = h.hosts.remove(ORG, host);
      await h.settle();
      if (present) await h.down(host);
      const [lists, calls] = [agent.lists.length, h.clis.calls.length];
      agent.silent = false;
      await h.up(host, undefined, agent);
      h.deliveries.again([host], (await h.row(host, name))!.credentialId);
      await h.settle();
      expect([name, agent.lists.length, h.clis.calls.length]).toEqual([name, lists, calls]);
      go();
      const names = present ? [name] : [name, `${name}-login`];
      expect(await removal).toMatchObject({ credentialsLeft: names });
      expect(left().at(-1)).toEqual([host, { credentials: names }]);
      listeners.splice(listeners.indexOf(slow), 1);
      await h.down(host);
    }
  });

  it("[TC-PDHOST-124] one that connects again and is not deleted after all is sent what it should have", async () => {
    const host = await h.host();
    await make("one", [{ hostId: host }]);
    const agent = await h.up(host);
    await h.down(host);
    let fail!: () => void;
    h.hosts.addRemovingListener(() => new Promise((_resolve, reject) => { fail = () => reject(new Error("the row stays")); }));
    const removal = h.hosts.remove(ORG, host).then(() => "deleted", (error: Error) => error.message);
    await h.settle();
    const again = await h.up(host);
    expect(again.kept.size).toBe(0);
    fail();
    expect(await removal).toBe("the row stays");
    await h.settle();
    expect([values(again), agent.lists.length, await h.stands(host, "one")]).toEqual([["value of one"], 1, "applied -"]);
  });

  it("[TC-PDHOST-124] an answer to the list before the last is not taken for having given everything up", async () => {
    const host = await h.host();
    await make("one", [{ hostId: host }]);
    const agent = new FakeAgent(host, { env: true, file: true });
    agent.silent = true;
    await h.up(host, undefined, agent);
    const { syncId, items } = agent.lists.at(-1)!;
    // The host begins to leave while that answer is being written down.
    let done = false;
    let leaving: Promise<unknown> | undefined;
    const push = h.changed.push.bind(h.changed);
    h.changed.push = (...hosts) => {
      leaving ??= h.deliveries.leave(host, ORG).then((result) => { done = true; return result; });
      return push(...hosts);
    };
    h.answer(host, { syncId, items: items.map(({ id, revision }) => ({ id, revision, state: "applied" })) });
    await h.settle();
    expect([leaving !== undefined, done, agent.lists.at(-1)?.items]).toEqual([true, false, []]);
    await h.pass(CREDENTIAL_LEAVE_MS);
    expect(await leaving).toMatchObject({ credentialsLeft: ["one"] });
  });
});
