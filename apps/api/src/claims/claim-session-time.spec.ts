import { afterEach, describe, expect, it } from "bun:test";
import type { MuxSession } from "@pdmux/protocol";

import { claimsHarness, HOST_A, native, NATIVE_1, ORG, tmux, type ClaimsHarness } from "./testing/claims-harness";
import type { WorkClaim } from "./work-claim.entity";

/**
 * A claim is kept by the session that set it. tmux numbers its sessions from `$0` again when its server starts again, and a
 * native session comes back after a restart of its machine with a new shell: when a session was made tells the two apart.
 */
const T1 = 1_797_000_000;
const T2 = T1 + 500;
const REF = { hostId: HOST_A, backend: "tmux" as const, sessionKey: "$3" };
const NATIVE_REF = { hostId: HOST_A, backend: "native" as const, sessionKey: NATIVE_1 };
const CLAIM = { repo: "org/app", stage: "implement" as const };

const made = (session: MuxSession, createdAt: number | null): MuxSession => ({ ...session, ...(createdAt === null ? {} : { createdAt }) });
const three = (createdAt: number | null, name = "w3"): MuxSession => made(tmux("$3", name), createdAt);

const open: ClaimsHarness[] = [];
afterEach(async () => {
  for (const one of open.splice(0)) await one.close();
});

interface Told extends ClaimsHarness {
  /** A report as the server handles it: stored first, and then told, with the sessions of the report before it. */
  beat(sessions: MuxSession[]): Promise<void>;
  /** The report is stored, and the claims have not heard of it yet. */
  stored(sessions: MuxSession[]): Promise<void>;
  /** The server starts again: what it kept in memory is gone, and what the database has is not. */
  restart(): Promise<void>;
  owners(): Promise<string[]>;
}

async function harness(): Promise<Told> {
  const h = await claimsHarness();
  open.push(h);
  let before: MuxSession[] | undefined;
  let last: MuxSession[] | undefined;
  let service = h.service;
  const stored = async (sessions: MuxSession[]): Promise<void> => {
    [before, last] = [last, sessions];
    await h.report(HOST_A, sessions);
  };
  return {
    ...h,
    get service() { return service; },
    stored,
    async beat(sessions) {
      await stored(sessions);
      await service.noteHeartbeat(HOST_A, sessions, undefined, before);
    },
    async restart() {
      service = h.again();
    },
    owners: async () => (await h.rows()).map((row: WorkClaim) => row.ownerName),
  };
}

describe("[TC-PDAUTO-638] a claim stays with the session that set it", () => {
  it("[TC-PDAUTO-638] a new session with the number does not get the claim of the old one, when no report was without it", async () => {
    for (const [now, owners] of [[T1, ["w3"]], [T2, []]] as const) {
      const h = await harness();
      await h.beat([three(T1)]);
      await h.service.set(ORG, REF, CLAIM);
      await h.beat([three(T1)]);
      expect(await h.owners()).toEqual(["w3"]);
      h.published.length = 0;
      await h.beat([three(now)]);
      expect([now, await h.owners(), h.published]).toEqual([now, [...owners], now === T2 ? [ORG] : []]);
    }
  });

  it("[TC-PDAUTO-638] nor under the new one's name, nor with a longer life because the new one works", async () => {
    const h = await harness();
    await h.beat([three(T1)]);
    await h.service.set(ORG, REF, CLAIM);
    h.clock.now += 3_600_000;
    await h.beat([{ ...three(T2, "someone-else"), activity: { state: "busy", source: "hook" } }]);
    expect(await h.owners()).toEqual([]);
  });

  it("[TC-PDAUTO-638] also when the server started again together with tmux, by the report it had stored", async () => {
    for (const [now, owners] of [[T1, ["w3"]], [T2, []]] as const) {
      const h = await harness();
      await h.beat([three(T1)]);
      await h.service.set(ORG, REF, CLAIM);
      await h.restart();
      await h.beat([three(now)]);
      expect([now, await h.owners()]).toEqual([now, [...owners]]);
    }
  });

  it("[TC-PDAUTO-638] a claim from before this was known is kept, and is the session's from the next report on", async () => {
    const h = await harness();
    // Set while the host's agent reported no time, as every claim of the version before was.
    await h.beat([three(null)]);
    await h.service.set(ORG, REF, CLAIM);
    await h.restart();
    await h.beat([three(T1)]);
    // A time that could not be read this once is the one read before.
    await h.beat([three(null)]);
    expect(await h.owners()).toEqual(["w3"]);
    await h.beat([three(T2)]);
    expect(await h.owners()).toEqual([]);
  });

  it("[TC-PDAUTO-638] an agent that reports no time keeps the claim by the number, and one report without it changes nothing", async () => {
    const older = await harness();
    await older.beat([three(null)]);
    await older.service.set(ORG, REF, CLAIM);
    await older.beat([three(null, "renamed")]);
    expect(await older.owners()).toEqual(["renamed"]);

    const h = await harness();
    await h.beat([three(T1)]);
    await h.service.set(ORG, REF, CLAIM);
    await h.beat([three(null)]);
    expect(await h.owners()).toEqual(["w3"]);
    await h.beat([three(T2)]);
    expect(await h.owners()).toEqual([]);
  });

  it("[TC-PDAUTO-638] a claim the new session sets before the claims heard of its report is its own, and stays", async () => {
    for (const own of [{ repo: "org/app" }, { repo: "org/other" }]) {
      const h = await harness();
      await h.beat([three(T1)]);
      const old = await h.service.set(ORG, REF, CLAIM);
      // A run that the report wakes picks the new session and claims for it while the report is still handled.
      await h.stored([three(T2, "new")]);
      const set = await h.service.set(ORG, REF, { ...own, stage: "review" });
      expect([own.repo, set.created, set.claim.revision, set.claim.id === old.claim.id]).toEqual([own.repo, true, 1, false]);
      await h.service.noteHeartbeat(HOST_A, [three(T2, "new")], undefined, [three(T1)]);
      expect((await h.rows()).map((row) => [row.repoKey, row.stage])).toEqual([[own.repo, "review"]]);
      await h.beat([three(T2, "new")]);
      expect(await h.owners()).toEqual(["new"]);
    }
  });

  it("[TC-PDAUTO-638] a list that may have been cut still says whose number it is now", async () => {
    const full = (createdAt: number): MuxSession[] => [three(createdAt), ...Array.from({ length: 255 }, (_, index) => tmux(`$${index + 10}`))];
    const h = await harness();
    await h.beat(full(T1));
    await h.service.set(ORG, REF, CLAIM);
    await h.beat(full(T1));
    expect(await h.owners()).toEqual(["w3"]);
    await h.beat(full(T2));
    expect(await h.owners()).toEqual([]);
  });

  it("[TC-PDAUTO-638] a native session that came back with a new shell does not keep the claim of the one before", async () => {
    for (const [now, owners] of [[T1, ["agent"]], [T2, []]] as const) {
      const h = await harness();
      await h.beat([made(native(NATIVE_1), T1)]);
      await h.service.set(ORG, NATIVE_REF, CLAIM);
      await h.beat([made(native(NATIVE_1), now)]);
      expect([now, await h.owners()]).toEqual([now, [...owners]]);
    }
  });
});
