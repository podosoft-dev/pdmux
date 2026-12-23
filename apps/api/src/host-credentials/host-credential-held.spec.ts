import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import { HOST_CREDENTIAL_LIMITS, type HostCredentialKind } from "@pdmux/core";
import { CREDENTIAL_ANSWER_MS, CREDENTIAL_DELIVERIES_AT_ONCE } from "./host-credential-delivery";
import { deliveryHarness, FakeAgent, type DeliveryHarness } from "./host-credential-delivery.fixture";
import { HostCredential, HostCredentialStateRow, HostCredentialTargetRow } from "./host-credential.entity";
import { ORG, OTHER_ORG } from "./host-credentials.fixture";

/** What a host says it has before it is sent anything, compared with what this server gave it. */

const STOPPED = "CREDENTIAL_HELD_UNKNOWN";
let h: DeliveryHarness;
beforeEach(async () => { h = await deliveryHarness(); });
afterEach(async () => { await h.close(); });

const make = async (name: string, hostId: string, more: { kind?: HostCredentialKind; target?: string } = {}): Promise<string> => {
  const { id } = await h.service.create(ORG, { name, kind: "env", target: name.toUpperCase(), value: `value of ${name}`, targets: [{ hostId }], ...more }, "u1");
  await h.settle();
  return id;
};
const replace = async (id: string, host: string, value: string): Promise<void> => {
  await h.service.update(ORG, id, { value, targets: [{ hostId: host }] });
  await h.settle();
};
/** The three tables as they are now; what it returns brings them back, as a restored backup does. */
const backup = async (): Promise<() => Promise<void>> => {
  const kept = [HostCredential, HostCredentialTargetRow, HostCredentialStateRow] as const;
  const rows = await Promise.all(kept.map((entity) => h.db.getRepository<object>(entity).find()));
  return async () => {
    for (const entity of [...kept].reverse()) await h.db.getRepository<object>(entity).createQueryBuilder().delete().execute();
    for (const [i, entity] of kept.entries()) if (rows[i]!.length > 0) await h.db.getRepository<object>(entity).insert(rows[i]!);
    await h.restart();
  };
};
const back = (host: string, agent: FakeAgent): Promise<FakeAgent> => h.up(host, undefined, agent);

describe("a host that has what this server never gave it", () => {
  it("[TC-PDHOST-105] is sent nothing after an older database was restored, says so, and goes on when a person sends again", async () => {
    const host = await h.host();
    const id = await make("one", host);
    const agent = await h.up(host);
    const restore = await backup();
    await replace(id, host, "a newer value");
    const later = await make("later", host);
    await restore();
    const lists = agent.lists.length;
    await back(host, agent);
    expect([agent.lists.length, agent.kept.get(id)?.value, agent.kept.has(later)]).toEqual([lists, "a newer value", true]);
    const unknown = `unknown-${later.slice(0, 8)}`;
    expect([await h.stands(host, "one"), await h.stands(host, unknown)]).toEqual([`failed ${STOPPED}`, `withdrawing ${STOPPED}`]);
    expect((await h.service.list(ORG)).withdrawing).toMatchObject([{ id: later, name: unknown, kind: null, hosts: [{ hostId: host, code: STOPPED }] }]);
    expect([...await h.deliveries.notReady(ORG, [host])]).toEqual([[host, "CREDENTIALS_FAILED"]]);

    // Neither time, a change, nor another connection is a person's word.
    await h.pass(CREDENTIAL_ANSWER_MS * 60);
    await make("two", host);
    await h.restart();
    await back(host, agent);
    expect([agent.lists.length, await h.stands(host, "two"), (await h.states()).length]).toEqual([lists, `failed ${STOPPED}`, 3]);

    await h.service.apply(ORG, id, host);
    await h.settle();
    expect(agent.lists).toHaveLength(lists + 1);
    expect([...agent.kept.values()].map(({ value }) => value).sort()).toEqual(["value of one", "value of two"]);
    expect([await h.stands(host, "one"), await h.stands(host, "two"), await h.stands(host, unknown)]).toEqual(["applied -", "applied -", "-"]);
    await h.down(host);
    await back(host, agent);
    expect(agent.lists).toHaveLength(lists + 2);
  });

  it("[TC-PDHOST-105] stays stopped though its value is replaced, and a person may send again while it is away", async () => {
    const host = await h.host();
    const id = await make("one", host);
    const agent = await h.up(host);
    const restore = await backup();
    await replace(id, host, "a newer value");
    await restore();
    const lists = agent.lists.length;
    await back(host, agent);
    await replace(id, host, "written after the restore");
    await h.down(host);
    await back(host, agent);
    expect([agent.lists.length, await h.stands(host, "one")]).toEqual([lists, `failed ${STOPPED}`]);
    await h.down(host);
    await h.service.apply(ORG, id);
    expect(await h.stands(host, "one")).toBe("waiting -");
    await back(host, agent);
    expect([agent.kept.get(id)?.value, await h.stands(host, "one")]).toEqual(["written after the restore", "applied -"]);
  });

  it("[TC-PDHOST-105] has nothing assigned here: what it has is shown, and taken away only when a person says so", async () => {
    const host = await h.host();
    const agent = new FakeAgent(host, { env: true, file: true });
    const id = randomUUID();
    agent.kept.set(id, { revision: randomUUID(), value: "from elsewhere" });
    await back(host, agent);
    expect([agent.lists.length, agent.kept.size]).toEqual([0, 1]);
    await h.service.apply(ORG, id, host);
    await h.settle();
    expect([agent.lists.length, agent.kept.size, await h.states()]).toEqual([1, 0, []]);
  });

  it("[TC-PDHOST-105] whose answer to the removal was lost is asked no more once it says that it has nothing", async () => {
    const host = await h.host();
    const agent = new FakeAgent(host, { env: true, file: true });
    const id = randomUUID();
    agent.kept.set(id, { revision: randomUUID(), value: "from elsewhere" });
    await back(host, agent);
    agent.silent = true;
    await h.service.apply(ORG, id, host);
    await h.settle();
    expect([agent.kept.size, (await h.states()).length]).toEqual([0, 1]);
    await h.down(host);
    agent.silent = false;
    await back(host, agent);
    expect(await h.states()).toEqual([]);
  });

  it("[TC-PDHOST-105] has one of the scope that it was never given: the copy is from before it was assigned", async () => {
    const [host, other] = [await h.host(), await h.host()];
    const id = await make("one", other);
    const agent = new FakeAgent(host, { env: true, file: true });
    const { revision } = await h.db.getRepository(HostCredential).findOneByOrFail({ id });
    agent.kept.set(id, { revision, value: "value of one" });
    await back(host, agent);
    expect([agent.lists.length, await h.stands(host, "one")]).toEqual([0, `withdrawing ${STOPPED}`]);
  });

  it("[TC-PDHOST-105] is not signed in either, and is once a person sends again", async () => {
    const host = await h.host();
    const agent = new FakeAgent(host, { env: true, file: true });
    agent.kept.set(randomUUID(), { revision: randomUUID(), value: "from elsewhere" });
    const id = await make("codex", host, { kind: "login", target: "codex-api-key" });
    await back(host, agent);
    expect([h.clis.calls.length, await h.stands(host, "codex")]).toEqual([0, `failed ${STOPPED}`]);
    await h.service.apply(ORG, id, host);
    await h.settle();
    expect([h.clis.lines(), await h.stands(host, "codex")]).toEqual([["codex login --with-api-key"], "applied -"]);
  });

  it("[TC-PDHOST-105] is signed in again where it was signed in, once a person sends again and not before", async () => {
    const host = await h.host();
    const id = await make("one", host);
    const codex = await make("codex", host, { kind: "login", target: "codex-api-key" });
    const agent = await h.up(host);
    const restore = await backup();
    await replace(id, host, "a newer value");
    await replace(codex, host, "a newer key");
    await restore();
    const calls = h.clis.calls.length;
    await back(host, agent);
    // The host cannot say whose key it has, so its row is as the backup left it.
    expect([h.clis.calls.length, h.clis.signedIn.get("codex")]).toEqual([calls, "a newer key"]);
    // Asked for of another credential: whatever the host has is replaced.
    await h.service.apply(ORG, id, host);
    await h.settle();
    expect([h.clis.calls.length, h.clis.signedIn.get("codex"), await h.stands(host, "codex")]).toEqual([calls + 1, "value of codex", "applied -"]);
    // Of a host that nothing stops, sending one again leaves the sign-ins alone.
    await h.service.apply(ORG, id, host);
    await h.settle();
    expect(h.clis.calls).toHaveLength(calls + 1);
  });

  it("[TC-PDHOST-105] is not signed in before what it has was looked at, however long that takes", async () => {
    const busy = await Promise.all(Array.from({ length: CREDENTIAL_DELIVERIES_AT_ONCE }, () => h.host([], OTHER_ORG)));
    let release!: () => void;
    const held = h.service.writing([OTHER_ORG], () => new Promise<void>((resolve) => { release = resolve; }));
    for (const other of busy) h.letIn(other);
    const host = await h.host();
    await make("codex", host, { kind: "login", target: "codex-api-key" });
    await h.up(host);
    // Nor by a change meanwhile.
    await make("gh", host, { kind: "login", target: "gh-token" });
    expect(h.clis.calls).toEqual([]);
    release();
    await held;
    await h.settle();
    expect(h.clis.lines()).toHaveLength(2);
  });

  it("[TC-PDHOST-105] lets no session wait for it, and says which variable it lacks, though every row was applied", async () => {
    const host = await h.host();
    await make("file", host, { kind: "file", target: ".file" });
    const agent = await h.up(host);
    await h.down(host);
    agent.kept.set(randomUUID(), { revision: randomUUID(), value: "from elsewhere" });
    await back(host, agent);
    expect([await h.stands(host, "file"), ...await h.deliveries.notReady(ORG, [host])]).toEqual(["applied -", [host, "CREDENTIALS_FAILED"]]);
    // With a variable as well, which an agent that started again has no more.
    await h.service.apply(ORG, (await h.row(host, "file"))!.credentialId, host);
    const id = await make("one", host);
    await h.down(host);
    agent.kept.delete(id);
    agent.kept.set(randomUUID(), { revision: randomUUID(), value: "from elsewhere" });
    await back(host, agent);
    expect([await h.stands(host, "file"), await h.stands(host, "one")]).toEqual(["applied -", `failed ${STOPPED}`]);
  });

  it("[TC-PDHOST-105] does not have a file any more that was withdrawn after the backup, and its row says so", async () => {
    const host = await h.host();
    const gone = await make("gone", host, { kind: "file", target: ".gone" });
    const stays = await make("stays", host, { kind: "file", target: ".stays" });
    const agent = await h.up(host);
    const restore = await backup();
    await h.service.remove(ORG, gone);
    await make("later", host);
    await restore();
    await back(host, agent);
    expect([agent.kept.has(gone), await h.stands(host, "gone"), await h.stands(host, "stays")]).toEqual([false, `failed ${STOPPED}`, "applied -"]);
    const views = (await h.service.list(ORG)).credentials.map(({ name, hosts }) => [name, hosts[0]?.applied]);
    expect(views).toEqual([["gone", "none"], ["stays", "current"]]);
    await h.service.apply(ORG, stays, host);
    await h.settle();
    expect([agent.kept.get(gone)?.value, await h.stands(host, "gone")]).toEqual(["value of gone", "applied -"]);
  });

  it("[TC-PDHOST-105] whose stopped credential clashes says the clash again afterwards", async () => {
    const host = await h.host();
    const first = await make("first", host, { target: "SAME" });
    const agent = await h.up(host);
    await make("second", host, { target: "SAME" });
    await h.down(host);
    agent.kept.set(first, { revision: randomUUID(), value: "from elsewhere" });
    await back(host, agent);
    expect(await h.stands(host, "first")).toBe(`failed ${STOPPED}`);
    await h.service.apply(ORG, first, host);
    await h.settle();
    expect(await h.stands(host, "first")).toBe("conflict CREDENTIAL_CONFLICT");
    expect(agent.kept.get(first)?.value).toBe("from elsewhere");
  });
});

describe("a host that has only what this server gave it", () => {
  it("[TC-PDHOST-105] is not stopped by a value replaced, a credential deleted or one added while it was away", async () => {
    const host = await h.host();
    const [one, two] = [await make("one", host), await make("two", host, { kind: "file", target: ".two" })];
    const agent = await h.up(host);
    await h.down(host);
    await replace(one, host, "second value");
    await replace(one, host, "third value");
    await h.service.remove(ORG, two);
    await make("three", host);
    await back(host, agent);
    expect([...agent.kept.values()].map(({ value }) => value).sort()).toEqual(["third value", "value of three"]);
    expect((await h.states()).map(({ state }) => state)).toEqual(["applied", "applied"]);
  });

  it("[TC-PDHOST-105] is not stopped by any value whose answer never came, however often it was replaced since", async () => {
    const host = await h.host();
    const id = await make("one", host);
    const agent = await h.up(host);
    agent.silent = true;
    await replace(id, host, "second value");
    const second = { ...agent.kept.get(id)! };
    await replace(id, host, "third value");
    await h.down(host);
    await replace(id, host, "fourth value");
    // The list with the third was lost on its way.
    agent.kept.set(id, second);
    await back(host, agent);
    expect([agent.kept.get(id)?.value, (await h.row(host, "one"))?.unknownRevision, (await h.row(host, "one"))?.appliedRevision]).toEqual(["fourth value", null, second.revision]);
    // Nor by one that was then deleted.
    await h.down(host);
    await h.service.remove(ORG, id);
    agent.silent = false;
    await back(host, agent);
    expect([agent.kept.size, await h.states()]).toEqual([0, []]);
  });

  it("[TC-PDHOST-105] is not stopped when it cannot say what it has, or has nothing any more", async () => {
    const host = await h.host();
    const id = await make("one", host);
    const agent = await h.up(host);
    await h.down(host);
    agent.unsure = true;
    agent.kept.set(id, { revision: randomUUID(), value: "from elsewhere" });
    await back(host, agent);
    expect([agent.kept.get(id)?.value, await h.stands(host, "one")]).toEqual(["value of one", "applied -"]);
    // An agent that started again has no variable.
    await h.down(host);
    const again = await h.up(host);
    expect([again.kept.get(id)?.value, await h.stands(host, "one")]).toEqual(["value of one", "applied -"]);
  });

  it("[TC-PDHOST-105] is not taken to have a file that it does not name, until it has answered the list", async () => {
    const host = await h.host();
    const file = await make("file", host, { kind: "file", target: ".file" });
    await make("one", host);
    const agent = await h.up(host);
    await h.down(host);
    // Its state directory was removed, and the agent started again.
    agent.kept.clear();
    agent.silent = true;
    await back(host, agent);
    // Of a variable that is ordinary: it is in the agent's memory alone.
    expect([await h.stands(host, "file"), (await h.row(host, "file"))?.appliedRevision, await h.stands(host, "one")]).toEqual(["waiting -", null, "applied -"]);
    agent.silent = false;
    await h.down(host);
    await back(host, agent);
    expect([agent.kept.get(file)?.value, await h.stands(host, "file")]).toEqual(["value of file", "applied -"]);
    // One that cannot say what it has says nothing of the file either.
    await h.down(host);
    agent.unsure = true;
    agent.silent = true;
    agent.kept.clear();
    await back(host, agent);
    expect(await h.stands(host, "file")).toBe("applied -");
  });

  it("[TC-PDHOST-103] what may have been sent does not grow without end", async () => {
    const host = await h.host();
    const id = await make("one", host);
    const agent = await h.up(host);
    agent.silent = true;
    for (let i = 0; i < 40; i += 1) await h.service.update(ORG, id, { value: `value number ${i}`, targets: [{ hostId: host }] });
    for (let i = 0; i < 5; i += 1) { await replace(id, host, `later value ${i}`); }
    const sent = (await h.row(host, "one"))!.sentRevisions.split(" ");
    expect([sent.length <= 32, sent.at(-1)]).toEqual([true, agent.kept.get(id)!.revision]);
    agent.silent = false;
    await replace(id, host, "the last value");
    expect((await h.row(host, "one"))?.sentRevisions).toBe("");
  });
});

describe("a host that names values nobody gave it", () => {
  /** Another process at each connection: it names `count` ids that it never named before. */
  const names = async (host: string, count = 32): Promise<FakeAgent> => {
    const agent = new FakeAgent(host, { env: true, file: true });
    for (let i = 0; i < count; i += 1) agent.kept.set(randomUUID(), { revision: randomUUID(), value: "made up" });
    await h.down(host);
    return back(host, agent);
  };

  it("[TC-PDHOST-123] has the rows of its last connection only, and one entry in the trail, however often it comes back", async () => {
    const host = await h.host();
    let agent!: FakeAgent;
    for (let i = 0; i < 3; i += 1) agent = await names(host, 8);
    expect((await h.states()).map(({ credentialId }) => credentialId).sort()).toEqual([...agent.kept.keys()].sort());
    expect(h.audits.map(({ metadata }) => metadata)).toEqual([{ hostId: host, state: "withdrawing", code: STOPPED, count: "8" }]);
    expect((await h.service.list(ORG)).withdrawing).toHaveLength(8);
  });

  it("[TC-PDHOST-123] keeps no credential from the other hosts of its tag, also once a person accepted what it has", async () => {
    const [host, other] = [await h.host(["build"]), await h.host(["build"])];
    const good = await h.up(other);
    const agent = await names(host);
    const add = (name: string): Promise<unknown> => h.service.create(ORG, { name, kind: "env", target: name.toUpperCase(), value: `value of ${name}`, targets: [{ tag: "build" }] }, "u1");
    await add("one");
    await h.settle();
    expect([good.kept.size, await h.stands(host, "one")]).toEqual([1, `failed ${STOPPED}`]);
    agent.silent = true;
    await h.service.apply(ORG, [...agent.kept.keys()][0]!, host);
    await h.settle();
    await add("two");
    // What this server itself gives still counts.
    for (let i = 2; i < HOST_CREDENTIAL_LIMITS.perHost; i += 1) await add(`more${i}`);
    await expect(add("last")).rejects.toMatchObject({ code: "CREDENTIAL_LIMIT" });
    await h.settle();
    expect(good.kept.size).toBe(HOST_CREDENTIAL_LIMITS.perHost);
  });

  it("[TC-PDHOST-123] is sent its credentials once it names nothing of the kind any more", async () => {
    const host = await h.host();
    await make("one", host);
    await make("codex", host, { kind: "login", target: "codex-api-key" });
    await names(host);
    expect([await h.stands(host, "one"), await h.stands(host, "codex")]).toEqual([`failed ${STOPPED}`, `failed ${STOPPED}`]);
    // It is on its way, and no longer refused, before the host has answered.
    const agent = new FakeAgent(host, { env: true, file: true });
    agent.silent = true;
    await h.down(host);
    await back(host, agent);
    expect([await h.stands(host, "one"), agent.lists.length]).toEqual(["waiting -", 1]);
    agent.silent = false;
    await h.down(host);
    await back(host, agent);
    expect([agent.kept.size, (await h.states()).map(({ state }) => state)]).toEqual([1, ["applied", "applied"]]);
  });

  it("[TC-PDHOST-123] is not told the name, the kind or the path of another organization's credential", async () => {
    const [host, theirs] = [await h.host(), await h.host([], OTHER_ORG)];
    const { id } = await h.service.create(OTHER_ORG, { name: "their-key", kind: "file", target: ".their/path", value: "their value", targets: [{ hostId: theirs }] }, "u2");
    const agent = new FakeAgent(host, { env: true, file: true });
    agent.kept.set(id, { revision: randomUUID(), value: "made up" });
    await back(host, agent);
    expect(await h.row(host, `unknown-${id.slice(0, 8)}`)).toMatchObject({ credentialId: id, kind: "", target: "" });
    const seen = JSON.stringify([await h.service.list(ORG), await h.service.onHost(ORG, host), h.audits]);
    for (const part of ["their-key", ".their"]) expect(seen).not.toContain(part);
  });
});
