import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { ORG, OTHER_ORG } from "../host-credentials/host-credentials.fixture";
import { Host } from "../hosts/host.entity";
import { AI_CLI_ANSWER_MS, AI_CLI_INSTALL_MS, AI_CLI_SPREAD_MS } from "./ai-cli-delivery";
import { AiCliInstall } from "./ai-cli-install.entity";
import { aiCliHarness, FakeAgent, type AiCliHarness } from "./ai-cli-installs.fixture";
import { AI_CLI_RETRY_MS } from "./ai-cli-schedule";
import { VERSIONS } from "./vendor-answers.fixture";

const HOUR = 60 * 60_000;
const SERVER = process.env.PDMUX_TEST_POSTGRES_URL ?? "";
const { claude: V, opencode: O } = VERSIONS;

describe.each(SERVER ? ["SQLite", "PostgreSQL"] : ["SQLite"])("AI CLIs on their way to the hosts, on %s", (database) => {
  let h: AiCliHarness;
  beforeEach(async () => { h = await aiCliHarness(database === "PostgreSQL" ? SERVER : undefined); });
  afterEach(async () => { await h.close(); });
  /** Another version, without a vendor that would have to have it. */
  const upgrade = async (version: string): Promise<void> => {
    await h.db.getRepository(AiCliInstall).update({ programId: "claude" }, { version, revision: crypto.randomUUID() });
    await h.service.settled(ORG);
    await h.settle();
  };
  const audited = (): string[] => h.audits.map(({ metadata }) => { const { state, code, version } = metadata as Record<string, string | null>; return `${state} ${code ?? "-"} ${version ?? "-"}`; });

  it("[TC-PDHOST-121] a host is sent its whole list when it connects and at every change, and its answer is kept", async () => {
    const [a, b] = [await h.host(["build"]), await h.host(["other"])];
    await h.set("claude", V, { tag: "build" });
    const agent = await h.up(a);
    const other = await h.up(b);
    expect(other.lists.map(({ items }) => items.length)).toEqual([0]);
    expect(agent.lists.map(({ items }) => items.map(({ programId, version }) => `${programId} ${version}`))).toEqual([[`claude ${V}`]]);
    expect(await h.stands(a, "claude")).toBe(`installed - ${V} 1`);
    await h.set("opencode", O, { tag: "build" }, { hostId: b });
    expect(agent.lists.at(-1)!.items.map(({ programId }) => programId)).toEqual(["claude", "opencode"]);
    expect(await h.stands(b, "opencode")).toBe(`installed - ${O} 1`);
    await h.hosts.update(ORG, b, { tags: ["build"] });
    await h.settle();
    expect(await h.stands(b, "claude")).toBe(`installed - ${V} 1`);
    // Each was fetched once.
    expect([agent.fetched, other.fetched]).toEqual([[`claude ${V}`, `opencode ${O}`], [`opencode ${O}`, `claude ${V}`]]);
    expect(h.audits[0]).toMatchObject({ action: "ai-cli.state", targetId: "claude", metadata: { hostId: a, state: "installed", version: V } });
    expect(new Set(h.changed)).toEqual(new Set([a, b]));
  });

  it("[TC-PDHOST-121] one that was away comes right when it is back, after a restart of the server too", async () => {
    const a = await h.host(["build"]);
    const agent = await h.up(a);
    await h.set("claude", V, { tag: "build" });
    await h.down(a);
    await h.service.remove(ORG, "claude");
    expect(await h.stands(a, "claude")).toBe(`removing - ${V} 1`);
    expect(await h.service.list(ORG)).toMatchObject({ installs: [], removing: [{ programId: "claude", hosts: [{ hostId: a, by: null, state: "removing" }] }] });
    await h.restart();
    await h.up(a, { again: agent });
    expect([agent.has.size, await h.stands(a, "claude"), audited().at(-1)]).toEqual([0, "-", "removed - -"]);
    expect(await h.service.list(ORG)).toEqual({ installs: [], removing: [] });
  });

  it("[TC-PDHOST-121] an agent from before them is sent nothing and says so, until it is updated", async () => {
    const a = await h.host(["build"]);
    await h.set("claude", V, { tag: "build" });
    const old = await h.up(a, { installs: false });
    expect([old.lists.length, await h.stands(a, "claude")]).toEqual([0, "failed AGENT_UPDATE_REQUIRED - 0"]);
    await h.pass(24 * HOUR);
    expect(old.lists.length).toBe(0);
    await h.down(a);
    await h.up(a);
    expect(await h.stands(a, "claude")).toBe(`installed - ${V} 1`);
    // And back again: what it has is not lost from sight.
    await h.down(a);
    await h.up(a, { installs: false });
    expect(await h.stands(a, "claude")).toBe(`failed AGENT_UPDATE_REQUIRED ${V} 1`);
  });

  it("[TC-PDHOST-121] a failure is tried five times and then left, with one row and no more", async () => {
    const a = await h.host(["build"]);
    const agent = await h.up(a);
    agent.fails.set("claude", "AI_CLI_DOWNLOAD");
    await h.set("claude", V, { tag: "build" });
    for (const [at, ms] of AI_CLI_RETRY_MS.entries()) {
      expect([at, agent.fetched.length, await h.stands(a, "claude")]).toEqual([at, at + 1, `failed AI_CLI_DOWNLOAD - ${at + 1}`]);
      expect((await h.service.list(ORG)).installs[0]!.hosts[0]!.nextTryAt).toBe(new Date(h.clock.time + ms).toISOString());
      await h.pass(ms - 1);
      expect(agent.fetched.length).toBe(at + 1);
      await h.pass(1);
    }
    await h.pass(7 * 24 * HOUR);
    expect([agent.fetched.length, await h.stands(a, "claude"), (await h.rows()).length, h.clock.waiting]).toEqual([5, "failed AI_CLI_DOWNLOAD - 5", 1, 0]);
    expect((await h.service.list(ORG)).installs[0]!.hosts[0]!.nextTryAt).toBeNull();
    // It stays in the list, or the host would remove the version it has.
    await h.set("opencode", O, { tag: "build" });
    expect(agent.lists.at(-1)!.items.map(({ programId, hold }) => [programId, hold === true])).toEqual([["claude", true], ["opencode", false]]);
    expect(await h.stands(a, "claude")).toBe("failed AI_CLI_DOWNLOAD - 5");
    agent.fails.clear();
    await h.service.apply(ORG, "claude");
    await h.settle();
    expect(await h.stands(a, "claude")).toBe(`installed - ${V} 1`);
  });

  it("[TC-PDHOST-121] a new connection neither starts the tries over nor brings the next one forward", async () => {
    const a = await h.host(["build"]);
    const agent = await h.up(a);
    agent.fails.set("claude", "AI_CLI_DISK");
    await h.set("claude", V, { tag: "build" });
    for (let round = 0; round < 6; round += 1) {
      await h.down(a);
      if (round === 3) await h.restart();
      await h.up(a, { again: agent });
    }
    expect([agent.fetched.length, await h.stands(a, "claude")]).toEqual([1, "failed AI_CLI_DISK - 1"]);
    await h.pass(AI_CLI_RETRY_MS[0]);
    expect([agent.fetched.length, await h.stands(a, "claude")]).toEqual([2, "failed AI_CLI_DISK - 2"]);
  });

  it("[TC-PDHOST-118] a file that is not the pinned one stops the install, whoever connects, and is never pinned anew", async () => {
    const a = await h.host(["build"]);
    const agent = await h.up(a);
    for (const code of ["AI_CLI_DIGEST", "AI_CLI_PLATFORM"]) {
      agent.fails.set("claude", code);
      await h.set("claude", V, { tag: "build" });
      const [{ files, revision }] = (await h.db.getRepository(AiCliInstall).find()) as [AiCliInstall];
      const [fetched, asked] = [agent.fetched.length, h.vendor.asked.length];
      await h.pass(24 * HOUR);
      await h.down(a);
      await h.up(a, { again: agent });
      await h.set("claude", V, { tag: "build" }, { hostId: a });
      expect([code, agent.fetched.length - fetched, h.vendor.asked.length - asked, await h.stands(a, "claude")]).toEqual([code, 0, 0, `failed ${code} - 1`]);
      expect(await h.db.getRepository(AiCliInstall).find()).toMatchObject([{ files, revision }]);
      await h.service.remove(ORG, "claude");
      await h.settle();
    }
  });

  it("[TC-PDHOST-121] another version starts the tries over, and the one before stays in use while it fails", async () => {
    const a = await h.host(["build"]);
    const agent = await h.up(a);
    await h.set("claude", V, { tag: "build" });
    agent.fails.set("claude", "AI_CLI_START");
    await upgrade("2.1.400");
    expect(await h.stands(a, "claude")).toBe(`failed AI_CLI_START ${V} 1`);
    agent.fails.clear();
    await upgrade("2.1.401");
    expect(await h.stands(a, "claude")).toBe("installed - 2.1.401 1");
    expect(audited()).toEqual([`installed - ${V}`, `failed AI_CLI_START ${V}`, "installed - 2.1.401"]);
  });

  it("[TC-PDHOST-121] an install takes as long as it takes: the host speaks again when it ends", async () => {
    const a = await h.host(["build"]);
    const agent = await h.up(a);
    agent.slow.add("claude");
    await h.set("claude", V, { tag: "build" });
    expect(await h.stands(a, "claude")).toBe("downloading - - 1");
    await h.pass(HOUR);
    // Something else changes meanwhile: that is no other try.
    await h.set("opencode", O, { tag: "build" });
    expect([await h.stands(a, "claude"), agent.lists.at(-1)!.items[0]!.hold]).toEqual(["downloading - - 1", undefined]);
    const list = agent.lists.at(-1)!;
    const said = (state: string, extra: object = {}) => ({ syncId: list.syncId, items: list.items.map(({ programId, revision, version }) => (programId === "claude" ? { programId, revision, state, ...extra } : { programId, revision, state: "installed", version })) });
    h.answer(a, said("installed", { version: V }));
    await h.settle();
    expect(await h.stands(a, "claude")).toBe(`installed - ${V} 1`);
    // An answer to an earlier list is not read.
    h.answer(a, { ...said("failed", { code: "AI_CLI_DISK" }), syncId: agent.lists[0]!.syncId });
    await h.settle();
    expect(await h.stands(a, "claude")).toBe(`installed - ${V} 1`);
  });

  it("[TC-PDHOST-121] a host that never answers, or never ends, has failed", async () => {
    const [a, b] = [await h.host(["build"]), await h.host(["build"])];
    const [silent, slow] = [await h.up(a), await h.up(b)];
    silent.silent = true;
    slow.slow.add("claude");
    await h.set("claude", V, { tag: "build" });
    await h.pass(AI_CLI_ANSWER_MS - 1);
    expect(await h.stands(a, "claude")).toBe("waiting - - 0");
    await h.pass(1);
    expect([await h.stands(a, "claude"), await h.stands(b, "claude")]).toEqual(["failed AI_CLI_NO_ANSWER - 0", "downloading - - 1"]);
    await h.pass(24 * HOUR);
    expect([await h.stands(a, "claude"), await h.stands(b, "claude")]).toEqual(["failed AI_CLI_NO_ANSWER - 0", "failed AI_CLI_NO_ANSWER - 5"]);
    expect(AI_CLI_INSTALL_MS).toBeGreaterThan(HOUR);
    // It was sent the list and never began: it is not sent it over and over, but anew at each connection, with every try left.
    expect(silent.lists.length).toBe(1 + 1);
    for (let round = 0; round < 6; round += 1) {
      await h.down(a);
      await h.up(a, { again: silent });
      await h.pass(HOUR);
    }
    expect([silent.lists.length, silent.lists.at(-1)!.items[0]!.hold]).toEqual([1 + 1 + 6, undefined]);
    silent.silent = false;
    await h.down(a);
    await h.up(a, { again: silent });
    expect(await h.stands(a, "claude")).toBe(`installed - ${V} 1`);
  });

  it("[TC-PDHOST-121] connections that drop in the middle of an install are tries too", async () => {
    const a = await h.host(["build"]);
    const agent = await h.up(a);
    agent.slow.add("claude");
    await h.set("claude", V, { tag: "build" });
    for (let round = 0; round < 8; round += 1) {
      await h.down(a);
      await h.up(a, { again: agent });
    }
    expect([agent.fetched.length, await h.stands(a, "claude"), agent.lists.at(-1)!.items[0]!.hold]).toEqual([5, "failed AI_CLI_NO_ANSWER - 5", true]);
    // The one that was still running is let finish.
    const { syncId, items } = agent.lists.at(-1)!;
    h.answer(a, { syncId, items: [{ programId: "claude", revision: items[0]!.revision, state: "installed", version: V }] });
    await h.settle();
    expect(await h.stands(a, "claude")).toBe(`installed - ${V} 1`);
  });

  it("[TC-PDHOST-121] a version somebody still runs is removed later, and until then says how many", async () => {
    const a = await h.host(["build"]);
    const agent = await h.up(a);
    await h.set("claude", V, { tag: "build" });
    agent.inUse.set("claude", 2);
    await h.hosts.update(ORG, a, { tags: [] });
    await h.settle();
    expect(await h.stands(a, "claude")).toBe(`removing - ${V} 1`);
    expect((await h.service.list(ORG)).installs[0]!.hosts).toMatchObject([{ hostId: a, by: null, state: "removing", inUse: 2 }]);
    h.answer(a, { syncId: agent.lists.at(-1)!.syncId, items: [] });
    await h.settle();
    expect(await h.stands(a, "claude")).toBe("-");
  });

  it("[TC-PDHOST-121] a host in another account gets that account's list, and loses this one's", async () => {
    const a = await h.host(["build"]);
    const agent = await h.up(a);
    await h.set("claude", V, { tag: "build" }, { hostId: a });
    await h.db.getRepository(Host).update({ id: a }, { organizationId: OTHER_ORG });
    await h.service.settled(OTHER_ORG);
    await h.settle();
    expect([agent.has.size, await h.stands(a, "claude")]).toEqual([0, "-"]);
    expect((await h.service.list(ORG)).installs).toMatchObject([{ targets: [{ tag: "build" }], hosts: [] }]);
  });

  it("[TC-PDHOST-121] an agent's words are kept only in the shape of ours", async () => {
    const a = await h.host(["build"]);
    const agent = await h.up(a);
    agent.silent = true;
    await h.set("claude", V, { tag: "build" });
    const { syncId, items } = agent.lists.at(-1)!;
    const say = async (item: object): Promise<string> => {
      h.answer(a, { syncId, items: [{ programId: "claude", revision: items[0]!.revision, state: "failed", ...item }] });
      await h.settle();
      return h.stands(a, "claude");
    };
    expect(await say({ state: "<b>x</b>", version: "../../x" })).toBe("waiting - - 0");
    expect(await say({ state: "unpacking" })).toBe("unpacking - - 1");
    expect(await say({ code: "no space: /home/somebody" })).toBe("failed AI_CLI_FAILED - 1");
  });

  it("[TC-PDHOST-127] a host that stops answering after a try is not sent the list over and over", async () => {
    const a = await h.host(["build"]);
    const agent = await h.up(a);
    agent.slow.add("claude");
    await h.set("claude", V, { tag: "build" });
    const { syncId, items: [item] } = agent.lists.at(-1)!;
    agent.silent = true;
    h.answer(a, { syncId, items: [{ programId: "claude", revision: item!.revision, state: "failed", code: "AI_CLI_DOWNLOAD" }] });
    await h.settle();
    const sent = agent.lists.length;
    await h.pass(24 * HOUR);
    expect([agent.lists.length - sent, await h.stands(a, "claude")]).toEqual([1, "failed AI_CLI_NO_ANSWER - 1"]);
  });

  it("[TC-PDHOST-127] waiting for sessions to end is no try and has no end, over connections and an agent's update too", async () => {
    const a = await h.host(["build"]);
    const old = await h.up(a, { installs: false });
    await h.set("claude", V, { tag: "build" });
    expect([old.lists.length, await h.stands(a, "claude")]).toEqual([0, "failed AGENT_UPDATE_REQUIRED - 0"]);
    await h.down(a);
    const agent = new FakeAgent(a, true);
    agent.waits.set("claude", 2);
    await h.up(a, { again: agent });
    for (let round = 0; round < 7; round += 1) {
      await h.pass(5 * HOUR);
      expect([round, await h.stands(a, "claude"), agent.lists.at(-1)!.items[0]!.hold]).toEqual([round, "waiting - - 0", undefined]);
      await h.down(a);
      await h.up(a, { again: agent });
    }
    expect((await h.service.list(ORG)).installs[0]!.hosts).toMatchObject([{ state: "waiting", inUse: 2, nextTryAt: null }]);
    expect([agent.fetched, audited()]).toEqual([[], ["failed AGENT_UPDATE_REQUIRED -"]]);
    // The sessions ended: the host goes on by itself, with all its tries.
    const { syncId, items: [item] } = agent.lists.at(-1)!;
    const say = async (state: string, extra: object = {}): Promise<string> => {
      h.answer(a, { syncId, items: [{ programId: "claude", revision: item!.revision, state, ...extra }] });
      await h.settle();
      return h.stands(a, "claude");
    };
    expect(await say("downloading")).toBe("downloading - - 1");
    expect(await say("failed", { code: "AI_CLI_DOWNLOAD" })).toBe("failed AI_CLI_DOWNLOAD - 1");
    agent.waits.clear();
    await h.pass(AI_CLI_RETRY_MS[0]);
    expect(await h.stands(a, "claude")).toBe(`installed - ${V} 1`);
  });

  it("[TC-PDHOST-127] one that waits behind a slow download loses no try when the connection drops", async () => {
    const a = await h.host(["build"]);
    const agent = await h.up(a);
    agent.slow.add("claude");
    await h.set("claude", V, { tag: "build" });
    await h.set("opencode", O, { tag: "build" });
    for (let round = 0; round < 7; round += 1) {
      await h.down(a);
      await h.up(a, { again: agent });
    }
    // The downloads that dropped were tries; when they are used up, the next one's turn has come, with all of its own.
    expect(await h.stands(a, "claude")).toBe("failed AI_CLI_NO_ANSWER - 5");
    expect([await h.stands(a, "opencode"), agent.fetched.at(-1)]).toEqual([`installed - ${O} 1`, `opencode ${O}`]);
  });

  it("[TC-PDHOST-127] a download is one try, however often it is told of and whatever else changes meanwhile", async () => {
    const a = await h.host(["build"]);
    const agent = await h.up(a);
    agent.slow.add("claude");
    await h.set("claude", V, { tag: "build" });
    await h.set("opencode", O, { tag: "build" });
    const { syncId, items } = agent.lists.at(-1)!;
    const say = async (state: string, code?: string): Promise<string> => {
      h.answer(a, { syncId, items: [{ programId: "claude", revision: items[0]!.revision, state, ...(code ? { code } : {}) }, { programId: "opencode", revision: items[1]!.revision, state: "waiting" }] });
      await h.settle();
      return `${await h.stands(a, "claude")}, ${await h.stands(a, "opencode")}`;
    };
    expect(await say("downloading")).toBe("downloading - - 1, waiting - - 0");
    expect(await say("failed", "AI_CLI_DOWNLOAD")).toBe("failed AI_CLI_DOWNLOAD - 1, waiting - - 0");
    expect(await say("failed", "AI_CLI_DOWNLOAD")).toBe("failed AI_CLI_DOWNLOAD - 1, waiting - - 0");
  });

  it("[TC-PDHOST-127] answers are read in the order they came, though the first takes longer to look up", async () => {
    const a = await h.host(["build"]);
    const agent = await h.up(a);
    agent.silent = true;
    await h.set("claude", V, { tag: "build" });
    const { syncId, items: [item] } = agent.lists.at(-1)!;
    const find = h.db.manager.findOne.bind(h.db.manager);
    let first = true;
    h.db.manager.findOne = (async (...args: Parameters<typeof find>) => {
      if (first) { first = false; await Bun.sleep(30); }
      return find(...args);
    }) as typeof h.db.manager.findOne;
    for (const state of ["downloading", "installed"]) h.answer(a, { syncId, items: [{ programId: "claude", revision: item!.revision, state, version: V }] });
    await h.settle();
    expect(await h.stands(a, "claude")).toBe(`installed - ${V} 1`);
  });

  it("[TC-PDHOST-121] a list that could not be made is sent a minute later, whatever the host says meanwhile", async () => {
    const a = await h.host(["build"]);
    const agent = await h.up(a);
    await h.set("claude", V, { tag: "build" });
    const last = agent.lists.at(-1)!;
    const forHost = h.service.forHost.bind(h.service);
    h.service.forHost = async () => { throw new Error("the database is away"); };
    await h.set("opencode", O, { tag: "build" });
    h.service.forHost = forHost;
    expect(agent.lists.at(-1)).toBe(last);
    // Its row is made with the list that is owed: the host's word on the last one asks for nothing itself.
    h.answer(a, { syncId: last.syncId, items: [{ programId: "claude", revision: last.items[0]!.revision, state: "installed", version: V }] });
    await h.settle();
    await h.pass(60_000);
    expect([agent.lists.at(-1)!.items.length, await h.stands(a, "opencode")]).toEqual([2, `installed - ${O} 1`]);
  });

  it("[TC-PDHOST-120] many hosts are told of a change at moments of their own within half a minute, a single one at once", async () => {
    const [a, b] = [await h.host(["build"]), await h.host(["build", "gpu"])];
    const [one, two] = [await h.up(a), await h.up(b)];
    h.random.next = 0.5;
    await h.set("claude", V, { tag: "build" });
    expect([one.fetched, two.fetched]).toEqual([[], []]);
    await h.pass(AI_CLI_SPREAD_MS / 2 - 1);
    expect([one.fetched, two.fetched]).toEqual([[], []]);
    await h.pass(1);
    expect([one.fetched, two.fetched]).toEqual([[`claude ${V}`], [`claude ${V}`]]);
    await h.set("opencode", O, { tag: "gpu" });
    expect(two.fetched.at(-1)).toBe(`opencode ${O}`);
    expect(AI_CLI_SPREAD_MS).toBe(30_000);
  });

  describe("answers that came too late", () => {
    /** Holds the scope while `work` queues what the scope's lock then lets through in that order. */
    const inTurn = async (...work: (() => unknown)[]): Promise<void> => {
      await h.service.writing(ORG, async () => {
        for (const one of work) { void one(); await Bun.sleep(15); }
      });
      await h.settle();
    };

    it("[TC-PDHOST-121] one to the list before is not read, though that was the last list when it came", async () => {
      const a = await h.host(["build"]);
      const agent = await h.up(a);
      await h.set("claude", V, { tag: "build" });
      const { syncId, items: [item] } = agent.lists.at(-1)!;
      await inTurn(() => h.deliveries.changed([a]), () => h.answer(a, { syncId, items: [{ programId: "claude", revision: item!.revision, state: "failed", code: "AI_CLI_DISK" }] }));
      expect(await h.stands(a, "claude")).toBe(`installed - ${V} 1`);
      expect(audited()).toEqual([`installed - ${V}`]);
    });

    it("[TC-PDHOST-121] one that names nothing does not confirm a removal the host was not told of yet", async () => {
      const a = await h.host(["build"]);
      const agent = await h.up(a);
      await h.set("claude", V, { tag: "build" });
      agent.inUse.set("claude", 1);
      const { syncId } = agent.lists.at(-1)!;
      await inTurn(() => h.service.remove(ORG, "claude"), () => h.answer(a, { syncId, items: [] }));
      expect(await h.stands(a, "claude")).toBe(`removing - ${V} 1`);
      expect(audited()).toEqual([`installed - ${V}`]);
    });

    it("[TC-PDHOST-121] a word on another revision is none on this one", async () => {
      const a = await h.host(["build"]);
      const agent = await h.up(a);
      agent.silent = true;
      await h.set("claude", V, { tag: "build" });
      h.answer(a, { syncId: agent.lists.at(-1)!.syncId, items: [{ programId: "claude", revision: crypto.randomUUID(), state: "installed", version: "2.1.300" }] });
      await h.settle();
      expect(await h.stands(a, "claude")).toBe("failed AI_CLI_NO_ANSWER 2.1.300 1");
    });
  });
});
