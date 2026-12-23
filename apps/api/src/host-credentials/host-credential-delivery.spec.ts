import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import type { HostCredentialKind } from "@pdmux/core";
import { JUDGED_EARLIER } from "../fleet/credential-grant";
import { Host } from "../hosts/host.entity";
import { ProductLogger } from "../logging/product-logger";
import { CREDENTIAL_ANSWER_MS, CREDENTIAL_DELIVERIES_AT_ONCE } from "./host-credential-delivery";
import { deliveryHarness, FakeAgent, type DeliveryHarness } from "./host-credential-delivery.fixture";
import { HostCredential, HostCredentialStateRow } from "./host-credential.entity";
import { databaseBytes, leaksOf, ORG, SENTINEL } from "./host-credentials.fixture";

/** What a host is sent, when, and what its answers do to the rows. */

const MINUTE = 60_000;
let h: DeliveryHarness;
beforeEach(async () => { h = await deliveryHarness(); });
afterEach(async () => { await h.close(); });

const make = async (name: string, targets: { tag?: string; hostId?: string }[], more: { kind?: HostCredentialKind; target?: string; value?: string } = {}): Promise<string> => {
  const { id } = await h.service.create(ORG, { name, kind: "env", target: name.toUpperCase(), value: `value of ${name}`, targets, ...more }, "u1");
  await h.settle();
  return id;
};
const audited = (name: string): string[] => h.audits.filter(({ targetLabel }) => targetLabel === name).map(({ metadata }) => `${String(metadata?.state)} ${String(metadata?.code ?? "-")}`);

describe("when a host is sent its credentials", () => {
  it("[TC-PDHOST-099] everything at its connection, and everything again when a value, a target or a tag changes", async () => {
    const host = await h.host(["build"]);
    const plain = await h.host();
    const id = await make("one", [{ tag: "build" }], { value: SENTINEL });
    const agent = await h.up(host);
    const other = await h.up(plain);
    const sent = (): string[][] => agent.lists.map(({ items }) => items.map((item) => `${item.kind === "env" ? item.name : item.path} ${String(item.value)}`).sort());
    expect(sent()).toEqual([[`ONE ${SENTINEL}`]]);
    expect(await h.stands(host, "one")).toBe("applied -");
    // One without credentials gets its empty list too: its agent waits for one, and it may have some from before.
    expect(other.lists.map(({ items }) => items)).toEqual([[]]);

    await h.service.update(ORG, id, { value: "another value", targets: [{ tag: "build" }] });
    await h.settle();
    await make("two", [{ hostId: host }], { kind: "file", target: ".config/two" });
    await h.hosts.update(ORG, host, { tags: [] }, { granter: JUDGED_EARLIER });
    await h.settle();
    expect(sent().slice(1)).toEqual([["ONE another value"], [".config/two value of two", "ONE another value"], [".config/two value of two"]]);
    expect([...agent.kept.values()].map(({ value }) => value)).toEqual(["value of two"]);
    expect(other.lists).toHaveLength(1);
    expect(new Set(agent.lists.map(({ syncId }) => syncId)).size).toBe(4);
  });

  it("[TC-PDHOST-100] an agent that knows of none is sent nothing, and each credential says that it has to be updated", async () => {
    const host = await h.host();
    await make("one", [{ hostId: host }]);
    const agent = await h.up(host, null);
    expect([agent.lists, await h.stands(host, "one"), (await h.row(host, "one"))?.tries]).toEqual([[], "failed AGENT_UPDATE_REQUIRED", 0]);
    expect(h.changed).toEqual([host]);
    // Updated, it is sent them like any other, and until it answers they are on their way and not refused.
    await h.down(host);
    const quiet = new FakeAgent(host, { env: true, file: true });
    quiet.silent = true;
    await h.up(host, undefined, quiet);
    expect(await h.stands(host, "one")).toBe("waiting -");
    await h.down(host);
    const updated = await h.up(host);
    expect([updated.lists.length, await h.stands(host, "one")]).toEqual([1, "applied -"]);
  });

  it("[TC-PDHOST-100] a kind the agent does not keep is not sent, the others are, and a file without a path goes by its name", async () => {
    const host = await h.host();
    await make("env", [{ hostId: host }]);
    await make("file", [{ hostId: host }], { kind: "file", target: ".x" });
    const agent = await h.up(host, { env: true, file: false });
    expect(agent.lists[0]?.items.map(({ kind }) => kind)).toEqual(["env"]);
    expect([await h.stands(host, "env"), await h.stands(host, "file")]).toEqual(["applied -", "failed CREDENTIAL_KIND_UNSUPPORTED"]);
    await make("own", [{ hostId: host }], { kind: "file", target: "" });
    await h.down(host);
    const newer = await h.up(host);
    expect(newer.lists[0]?.items).toHaveLength(3);
    expect(newer.lists[0]?.items.find((item) => item.kind === "file" && item.path === undefined)).toMatchObject({ name: "own", value: "value of own", replace: false });
    expect([await h.stands(host, "file"), await h.stands(host, "own")]).toEqual(["applied -", "applied -"]);
  });

  it("[TC-PDHOST-101] a value that cannot be read is named without it, the rest arrives, and the host keeps what it had", async () => {
    const host = await h.host();
    const bad = await make("bad", [{ hostId: host }]);
    await make("good", [{ hostId: host }]);
    const agent = await h.up(host);
    await h.down(host);
    // As after a change of the server's key.
    await h.db.getRepository(HostCredential).update({ id: bad }, { secret: "v1:not:a:secret" });
    await h.up(host, undefined, agent);
    expect(agent.lists[1]?.items.map(({ id, value, unreadable }) => [id === bad, value === undefined, unreadable ?? false]).sort()).toEqual([[false, false, false], [true, true, true]]);
    expect(agent.kept.get(bad)?.value).toBe("value of bad");
    expect([await h.stands(host, "bad"), await h.stands(host, "good")]).toEqual(["failed CREDENTIAL_UNREADABLE", "applied -"]);
    // Sending it again would not make it readable.
    await h.pass(60 * MINUTE);
    expect(agent.lists).toHaveLength(2);
    // Written anew, it is.
    await h.service.update(ORG, bad, { value: "written again", targets: [{ hostId: host }] });
    await h.settle();
    expect([agent.kept.get(bad)?.value, await h.stands(host, "bad")]).toEqual(["written again", "applied -"]);
  });

  it("[TC-PDHOST-101] a host that has nothing of an unreadable one says removed, which is no withdrawal: the value is to be entered again", async () => {
    const host = await h.host();
    const id = await make("one", [{ hostId: host }]);
    await h.db.getRepository(HostCredential).update({ id }, { secret: "v1:not:a:secret" });
    const agent = await h.up(host);
    expect([agent.lists[0]?.items.map(({ unreadable }) => unreadable), agent.kept.size]).toEqual([[true], 0]);
    expect([await h.stands(host, "one"), (await h.row(host, "one"))?.wanted]).toEqual(["failed CREDENTIAL_UNREADABLE", true]);
    expect(audited("one")).toEqual(["failed CREDENTIAL_UNREADABLE"]);
  });

  it("[TC-PDHOST-104] the names of files taken away long ago, in every answer, change nothing", async () => {
    const host = await h.host();
    const id = await make("one", [{ hostId: host }], { kind: "file", target: ".one" });
    const agent = await h.up(host);
    await h.service.remove(ORG, id);
    await h.settle();
    await make("two", [{ hostId: host }]);
    const trail = h.audits.length;
    await h.down(host);
    await h.up(host, undefined, agent);
    expect([[...agent.gone.keys()], (await h.states()).map(({ credentialName, state }) => [credentialName, state])]).toEqual([[id], [["two", "applied"]]]);
    expect(h.audits).toHaveLength(trail);
  });

  it("[TC-PDHOST-101] the key of the server is another one: every credential says so, and none is taken from the host", async () => {
    const host = await h.host();
    await make("one", [{ hostId: host }]);
    const agent = await h.up(host);
    const key = process.env.BETTER_AUTH_SECRET;
    process.env.BETTER_AUTH_SECRET = "another-test-secret-of-at-least-32-characters";
    try {
      await h.restart();
      await h.up(host, undefined, agent);
    } finally {
      process.env.BETTER_AUTH_SECRET = key;
    }
    expect([agent.kept.size, await h.stands(host, "one")]).toEqual([1, "failed CREDENTIAL_UNREADABLE"]);
    await h.restart();
    await h.up(host, undefined, agent);
    expect(await h.stands(host, "one")).toBe("applied -");
  });

  it("[TC-PDHOST-102] a host that is away keeps it waiting, and has it once it is back", async () => {
    const host = await h.host();
    await make("one", [{ hostId: host }]);
    expect([await h.stands(host, "one"), (await h.row(host, "one"))?.tries, h.clock.waiting]).toEqual(["waiting -", 0, 0]);
    const agent = await h.up(host);
    const row = await h.row(host, "one");
    expect([row?.state, row?.appliedRevision, row?.tries]).toEqual(["applied", row!.wantedRevision, 1]);
    expect(agent.kept.size).toBe(1);
  });
});

describe("credentials that clash", () => {
  it("[TC-PDHOST-099] stay on the host as they were, and a new one is not sent", async () => {
    const host = await h.host(["build"]);
    const first = await make("first", [{ tag: "build" }], { target: "SAME" });
    const agent = await h.up(host);
    const second = await make("second", [{ tag: "build" }], { target: "SAME" });
    expect(agent.lists.at(-1)?.items.map(({ id, value }) => [id, value])).toEqual([[first, undefined]]);
    expect([agent.kept.has(first), agent.kept.has(second)]).toEqual([true, false]);
    expect([await h.stands(host, "first"), await h.stands(host, "second")]).toEqual(["conflict CREDENTIAL_CONFLICT", "conflict CREDENTIAL_CONFLICT"]);
    await h.service.remove(ORG, first);
    await h.settle();
    expect([[...agent.kept.keys()], await h.stands(host, "second")]).toEqual([[second], "applied -"]);
  });
});

/** Runs when `PDMUX_TEST_POSTGRES_URL` names a server, as `bun run test:migrations` does in CI. */
const SERVER = process.env.PDMUX_TEST_POSTGRES_URL ?? "";
if (process.env.PDMUX_MIGRATION_TEST_ISOLATED && !SERVER) throw new Error("bun run test:migrations has to name its server: these cases would be skipped");
describe("on PostgreSQL", () => {
  it.skipIf(!SERVER)("[TC-PDHOST-099] a credential is delivered, replaced and taken back, and its host is deleted", async () => {
    await h.close();
    h = await deliveryHarness(SERVER);
    const host = await h.host();
    const id = await make("one", [{ hostId: host }]);
    const agent = await h.up(host);
    await h.service.update(ORG, id, { value: "another value", targets: [{ hostId: host }] });
    await h.settle();
    expect([agent.kept.get(id)?.value, await h.stands(host, "one"), (await h.deliveries.notReady(ORG, [host])).size]).toEqual(["another value", "applied -", 0]);
    await h.service.remove(ORG, id);
    await h.settle();
    expect([agent.kept.size, await h.states()]).toEqual([0, []]);
    await make("two", [{ hostId: host }]);
    await h.down(host);
    expect(await h.hosts.remove(ORG, host)).toMatchObject({ credentialsLeft: ["two"] });
  }, 30_000);
});

describe("a delivery that fails", () => {
  it("[TC-PDHOST-103] is tried after 1, 5 and 30 minutes and then left alone; five failures are one row and one audit entry", async () => {
    const host = await h.host();
    const id = await make("one", [{ hostId: host }]);
    const agent = await h.up(host).then(async (first) => { await h.down(host); return first; });
    agent.fails.set(id, "CREDENTIAL_FILE_EXISTS");
    await h.up(host, undefined, agent);
    const since = (await h.row(host, "one"))?.changedAt;
    const lists = (): number => agent.lists.length - 1;
    expect(lists()).toBe(1);
    for (const [ms, count] of [[MINUTE - 1, 1], [1, 2], [5 * MINUTE - 1, 2], [1, 3], [30 * MINUTE - 1, 3], [1, 4], [600 * MINUTE, 4]] as const) {
      await h.pass(ms);
      expect([ms, lists()]).toEqual([ms, count]);
    }
    expect(h.clock.waiting).toBe(0);
    // The fifth, asked for by a person, starts the ladder again.
    await h.service.apply(ORG, id, host);
    await h.settle();
    expect(lists()).toBe(5);
    expect(await h.states()).toHaveLength(1);
    expect(await h.row(host, "one")).toMatchObject({ state: "failed", code: "CREDENTIAL_FILE_EXISTS", tries: 1, wanted: true });
    expect(audited("one").slice(0, 2)).toEqual(["applied -", "failed CREDENTIAL_FILE_EXISTS"]);
    expect((await h.row(host, "one"))!.changedAt.getTime()).toBeGreaterThanOrEqual(since!.getTime());
    await h.pass(MINUTE);
    expect(lists()).toBe(6);
    // A new connection is a reason of its own.
    agent.fails.clear();
    await h.down(host);
    expect(h.clock.waiting).toBe(0);
    await h.up(host, undefined, agent);
    expect(await h.stands(host, "one")).toBe("applied -");
    await h.pass(600 * MINUTE);
    expect(lists()).toBe(7);
  });

  it("[TC-PDHOST-103] the same failure again changes neither the row's time nor the trail", async () => {
    const host = await h.host();
    const id = await make("one", [{ hostId: host }]);
    const agent = await h.up(host);
    agent.fails.set(id, "CREDENTIAL_WRITE_FAILED");
    await h.service.update(ORG, id, { value: "another value", targets: [{ hostId: host }] });
    await h.settle();
    const first = await h.row(host, "one");
    const trail = h.audits.length;
    await h.pass(36 * MINUTE);
    const last = await h.row(host, "one");
    expect([agent.lists.length, h.audits.length, last?.tries]).toEqual([5, trail, 4]);
    expect([last?.changedAt, last?.appliedRevision]).toEqual([first!.changedAt, first!.appliedRevision]);
  });

  it("[TC-PDHOST-103] no answer in a minute is a failure too, and one that comes late still counts", async () => {
    const host = await h.host();
    await make("one", [{ hostId: host }]);
    const agent = await h.up(host).then(async (first) => { await h.down(host); return first; });
    agent.silent = true;
    await h.up(host, undefined, agent);
    await h.pass(CREDENTIAL_ANSWER_MS);
    expect(await h.stands(host, "one")).toBe("failed CREDENTIAL_NO_ANSWER");
    const [item] = agent.lists[1]!.items;
    h.answer(host, { syncId: agent.lists[1]!.syncId, items: [{ id: item!.id, revision: item!.revision, state: "applied" }] });
    await h.settle();
    expect(await h.stands(host, "one")).toBe("applied -");
    await h.pass(60 * MINUTE);
    expect(agent.lists).toHaveLength(2);
  });

  it("[TC-PDHOST-103] an agent's own words are kept only when they are words, and never as one of the server's", async () => {
    const host = await h.host();
    await make("one", [{ hostId: host }]);
    const agent = await h.up(host);
    const { id } = agent.lists[0]!.items[0]!;
    for (const [state, code, reads] of [
      [SENTINEL.slice(0, 30), SENTINEL, "failed CREDENTIAL_FAILED"], ["waiting", "A1", "failed CREDENTIAL_FAILED"],
      ["withdrawing", "SOME_CODE", "failed SOME_CODE"], ["half-done", "LATER_AGENT", "half-done LATER_AGENT"],
    ] as const) {
      agent.silent = true;
      await h.service.apply(ORG, id);
      await h.service.update(ORG, id, { value: `value ${code}`, targets: [{ hostId: host }] });
      await h.settle();
      const list = agent.lists.at(-1)!;
      h.answer(host, { syncId: list.syncId, items: [{ id, revision: list.items[0]!.revision, state, code }] });
      await h.settle();
      expect(await h.stands(host, "one")).toBe(reads);
    }
    expect(leaksOf(JSON.stringify([h.audits, await h.states()]))).toEqual([]);
  });
});

describe("answers and restarts", () => {
  it("[TC-PDHOST-104] an answer to an earlier list does not touch what was asked for since", async () => {
    const host = await h.host();
    const id = await make("one", [{ hostId: host }]);
    const agent = await h.up(host).then(async (first) => { await h.down(host); return first; });
    agent.silent = true;
    await h.up(host, undefined, agent);
    const old = agent.lists[1]!;
    await h.service.update(ORG, id, { value: "another value", targets: [{ hostId: host }] });
    await h.settle();
    const { revision } = agent.lists[2]!.items[0]!;
    h.answer(host, { syncId: old.syncId, items: [{ id, revision: old.items[0]!.revision, state: "failed", code: "CREDENTIAL_WRITE_FAILED" }] });
    h.answer(host, { syncId: old.syncId, items: [{ id, revision, state: "applied" }] });
    await h.settle();
    expect(await h.row(host, "one")).toMatchObject({ state: "waiting", code: null, wantedRevision: revision, appliedRevision: old.items[0]!.revision });
    h.answer(host, { syncId: agent.lists[2]!.syncId, items: [{ id, revision, state: "applied" }] });
    await h.settle();
    expect(await h.row(host, "one")).toMatchObject({ state: "applied", appliedRevision: revision });
  });

  it("[TC-PDHOST-104] an answer that crosses the change itself says what the host has, not how the new value stands", async () => {
    const host = await h.host();
    const id = await make("one", [{ hostId: host }]);
    const agent = await h.up(host).then(async (first) => { await h.down(host); return first; });
    await h.db.getRepository(HostCredentialStateRow).update({ hostId: host }, { appliedRevision: null, state: "waiting" });
    agent.silent = true;
    await h.up(host, undefined, agent);
    const list = agent.lists[1]!;
    // The new value is written and its list has not left yet.
    h.service.setDelivery({ changed: () => {}, again: () => {}, reaches: () => true });
    await h.service.update(ORG, id, { value: "another value", targets: [{ hostId: host }] });
    h.answer(host, { syncId: list.syncId, items: [{ id, revision: list.items[0]!.revision, state: "applied" }] });
    await h.settle();
    expect(await h.row(host, "one")).toMatchObject({ state: "waiting", appliedRevision: list.items[0]!.revision });
  });

  it("[TC-PDHOST-104] two restarts in the middle of a delivery end with the host as it should be, and one row", async () => {
    const host = await h.host();
    const id = await make("one", [{ hostId: host }]);
    const agent = await h.up(host);
    agent.silent = true;
    await h.service.update(ORG, id, { value: "second value", targets: [{ hostId: host }] });
    await h.settle();
    await h.restart();
    expect(await h.stands(host, "one")).toBe("waiting -");
    await h.up(host, undefined, agent);
    // The second one comes after the list was sent and before its answer.
    const unanswered = agent.lists.at(-1)!;
    await h.restart();
    h.answer(host, { syncId: unanswered.syncId, items: [{ id, revision: unanswered.items[0]!.revision, state: "failed", code: "CREDENTIAL_WRITE_FAILED" }] });
    await h.settle();
    expect(await h.stands(host, "one")).toBe("waiting -");
    agent.silent = false;
    await h.up(host, undefined, agent);
    expect([agent.kept.get(id)?.value, await h.stands(host, "one"), (await h.states()).length]).toEqual(["second value", "applied -", 1]);
  });

  it("[TC-PDHOST-104] a credential replaced again and again while its delivery fails starts anew each time", async () => {
    const host = await h.host();
    const id = await make("one", [{ hostId: host }]);
    const agent = await h.up(host);
    agent.fails.set(id, "CREDENTIAL_WRITE_FAILED");
    for (let round = 0; round < 3; round += 1) {
      await h.service.update(ORG, id, { value: `value in round ${round}`, targets: [{ hostId: host }] });
      await h.settle();
      expect(await h.row(host, "one")).toMatchObject({ state: "failed", tries: 1 });
      await h.pass(6 * MINUTE);
      expect(await h.row(host, "one")).toMatchObject({ state: "failed", tries: 3 });
    }
    agent.fails.clear();
    await h.pass(30 * MINUTE);
    expect([agent.kept.get(id)?.value, await h.stands(host, "one")]).toEqual(["value in round 2", "applied -"]);
  });
});

describe("the sessions that keep an earlier value", () => {
  it("[TC-PDHOST-099] are counted from the host's report, by the server's clock, for a variable alone", async () => {
    const host = await h.host();
    // The host's clock is two hours behind.
    h.hosts.clockBehind = () => 120 * MINUTE;
    const id = await make("one", [{ hostId: host }]);
    await make("file", [{ hostId: host }], { kind: "file", target: ".x" });
    await h.up(host);
    const at = (row: { changedAt: Date } | undefined, ms: number): number => Math.floor((row!.changedAt.getTime() + ms - 120 * MINUTE) / 1000);
    const row = await h.row(host, "one");
    // The credential is older than its delivery by an hour.
    await h.db.getRepository(HostCredential).update({ id }, { createdAt: new Date(row!.changedAt.getTime() - 60 * MINUTE) });
    const session = (name: string, more: object): object => ({ name, windows: 1, attached: 0, state: "idle", ...more });
    const report = [
      session("before-it-was-made", { backend: "native", createdAt: at(row, -90 * MINUTE) }),
      session("old", { backend: "native", createdAt: at(row, -10 * MINUTE) }),
      session("new", { backend: "native", createdAt: at(row, 10 * MINUTE) }),
      session("tmux", { createdAt: at(row, 10 * MINUTE) }),
      session("old-engine", { backend: "native" }),
    ];
    await h.db.getRepository(Host).update({ id: host }, { lastHeartbeat: { sessions: report } as never });
    const counts = async (): Promise<unknown[]> => (await h.service.list(ORG)).credentials.map(({ name, hosts }) => [name, hosts[0]?.sessions]).sort();
    expect(await counts()).toEqual([["file", undefined], ["one", { old: 1, current: 1 }]]);
    // Replaced and not there yet: every one of them has an earlier value, if any.
    await h.down(host);
    await h.service.update(ORG, id, { value: "another value", targets: [{ hostId: host }] });
    expect(await counts()).toEqual([["file", undefined], ["one", { old: 2, current: 0 }]]);
  });
});

describe("whether a new session may be opened on a host", () => {
  it("[TC-PDAUTO-806] waits until this connection has answered, says a failure as one, and leaves hosts without any alone", async () => {
    const [host, plain, away] = [await h.host(), await h.host(), await h.host()];
    const id = await make("one", [{ hostId: host }, { hostId: away }]);
    const ready = async (): Promise<unknown[]> => [...await h.deliveries.notReady(ORG, [host, plain, away])].sort();
    const pending = [away, "CREDENTIALS_PENDING"];
    expect(await ready()).toEqual([[host, "CREDENTIALS_PENDING"], pending].sort());
    const agent = await h.up(host);
    await h.up(plain);
    expect(await ready()).toEqual([pending]);
    // The row says `applied` after a restart, and an agent that started again has no variable yet.
    await h.restart();
    agent.silent = true;
    await h.up(host, undefined, agent);
    expect(await h.stands(host, "one")).toBe("applied -");
    expect(await ready()).toEqual([[host, "CREDENTIALS_PENDING"], pending].sort());
    const list = agent.lists.at(-1)!;
    h.changed.length = 0;
    h.answer(host, { syncId: list.syncId, items: [{ id, revision: list.items[0]!.revision, state: "applied" }] });
    await h.settle();
    // Whoever waits for it is told, though no row changed.
    expect([await ready(), h.changed]).toEqual([[pending], [host]]);
    agent.silent = false;
    agent.fails.set(id, "CREDENTIAL_CONFLICT");
    await h.service.apply(ORG, id, host);
    await h.settle();
    expect(await ready()).toEqual([[host, "CREDENTIALS_FAILED"], pending].sort());
  });
});

describe("many hosts at once", () => {
  it("[TC-PDHOST-099] thirty that connect together all get theirs, a few at a time, and no connection waits for it", async () => {
    const hosts = await Promise.all(Array.from({ length: 30 }, () => h.host(["build"])));
    await make("one", [{ tag: "build" }]);
    // Somebody's write holds the scope while they connect.
    let release!: () => void;
    const held = h.service.writing([ORG], () => new Promise<void>((resolve) => { release = resolve; }));
    const asked = spyOn(h.service, "writing");
    const agents = hosts.map((host) => h.letIn(host));
    await Bun.sleep(50);
    expect(asked).toHaveBeenCalledTimes(CREDENTIAL_DELIVERIES_AT_ONCE);
    expect(agents.every(({ lists }) => lists.length === 0)).toBe(true);
    release();
    await held;
    await h.settle();
    expect(agents.map(({ lists }) => lists.length)).toEqual(hosts.map(() => 1));
    expect((await h.states()).map(({ state }) => state)).toEqual(hosts.map(() => "applied"));
  });
});

describe("what is written down", () => {
  it("[TC-PDHOST-099] no row, audit entry, log line or answer has a value, also when the database refuses the write", async () => {
    const lines: string[] = [];
    const spies = (["log", "warn", "error", "debug"] as const).map((level) => spyOn(ProductLogger.prototype, level).mockImplementation((...said: unknown[]) => { lines.push(said.map(String).join(" ")); }));
    try {
      const host = await h.host();
      const id = await make("one", [{ hostId: host }], { value: SENTINEL });
      const spy = spyOn(h.service, "itemsFor").mockRejectedValueOnce(new Error(`refused: ${SENTINEL}`));
      const agent = await h.up(host);
      expect([agent.lists.length, lines.length]).toEqual([0, 1]);
      spy.mockRestore();
      await h.pass(MINUTE);
      expect([agent.lists.length, await h.stands(host, "one")]).toEqual([1, "applied -"]);
      const applied = await h.service.apply(ORG, id);
      const text = JSON.stringify([lines, h.audits, h.changed, applied, await h.service.list(ORG), await h.service.onHost(ORG, host)]);
      expect(leaksOf(text)).toEqual([]);
      expect(leaksOf(await databaseBytes(h.root))).toEqual([]);
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  });
});
