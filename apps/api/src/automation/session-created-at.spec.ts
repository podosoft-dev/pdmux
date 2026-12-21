import { afterEach, describe, expect, it } from "bun:test";
import { agentDownstreamSchema, type MuxSession } from "@pdmux/protocol";

import { tmux } from "../claims/testing/claims-harness";
import { sessionSenderKey } from "../notes/note-session";
import { HOST_A, ORG, callsHarness, closeCalls, doing, person, targetOf, type CallsHarness, type CallsProcess } from "../notes/testing/note-calls-harness";
import { ref } from "../notes/testing/notes-harness";
import { KeepSessionCreationTime1797401100000 } from "../migrations/1797401100000-KeepSessionCreationTime";
import { outcomeOf, type DispatchSubmit } from "./session-dispatch.service";
import { AutomationSlot } from "./automation-slot.entity";

/** Every request that ends in typing says which session it is for: the one the host had when it was made. */

const open: CallsHarness[] = [];
afterEach(() => closeCalls(open));

const A3 = ref(HOST_A, "tmux", "$3");
const T3 = targetOf(A3);
const NATIVE = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const N1 = { backend: "native", sessionKey: NATIVE } as const;
/** Either kind of session can come back under its key as another one: after a restart of tmux, or of the machine. */
const KINDS = [["a tmux session", T3], ["a native session", N1]] as const;
const T1 = 1_797_000_000;
const T2 = T1 + 500;

const at = (session: MuxSession, createdAt?: number): MuxSession => (createdAt === undefined ? session : { ...session, createdAt });
async function harness(createdAt?: number): Promise<{ h: CallsHarness; beat(createdAt?: number, on?: CallsProcess): Promise<void>; submit(extra?: Partial<DispatchSubmit>): Promise<string> }> {
  const h = await callsHarness();
  open.push(h);
  const beat = (made?: number, on?: CallsProcess): Promise<void> => h.beat(HOST_A, [
    at(doing(tmux("$3", "w3"), "idle", h.clock.now - 60_000), made),
    at(doing({ name: "n1", backend: "native", sessionId: NATIVE, attached: 0, windows: 1 }, "idle", h.clock.now - 60_000), made),
  ], on);
  await beat(createdAt);
  const submit = async (extra: Partial<DispatchSubmit> = {}): Promise<string> =>
    (await h.dispatch.submit({ organizationId: ORG, hostId: HOST_A, target: T3, action: "send", request: { text: "Commit it", submit: true }, caller: { id: "u1", name: "Pat", via: "mcp" }, ...extra })).id;
  return { h, beat, submit };
}
const sent = (h: CallsHarness): (number | undefined)[] => h.frames.flatMap((frame) => (frame.type === "dispatch" ? [frame.dispatch.sessionCreatedAt] : []));
const endOf = async (h: CallsHarness, id: string): Promise<unknown[]> => {
  const row = await h.dispatch.get(ORG, id);
  return [row.status, row.code];
};

describe("[TC-PDAUTO-573] a request carries when the session it is for was created", () => {
  it("[TC-PDAUTO-573] as the host last said, for every action and caller, in tmux and in a native session; an older agent has none", async () => {
    const { h, beat, submit } = await harness(T1);
    const ids = [await submit(), await submit({ caller: person }), await submit({ action: "screen", request: {} }), await submit({ target: N1 })];
    for (const [index, id] of ids.entries()) {
      await h.drain();
      const row = await h.dispatch.get(ORG, id);
      expect([index, row.request?.sessionCreatedAt]).toEqual([index, T1]);
    }
    expect(sent(h)).toEqual([T1, T1, T1, T1]);
    // It is the frame the agent reads, by the contract.
    expect(h.frames.map((frame) => agentDownstreamSchema.parse(frame))).toHaveLength(4);

    const before = h.frames.length;
    await beat();
    await submit();
    await h.drain();
    expect(h.frames.slice(before).map((frame) => frame.type === "dispatch" && "sessionCreatedAt" in frame.dispatch)).toEqual([false]);
  });

  it("[TC-PDAUTO-573] a caller that chose the session earlier says which one, and nobody else can", async () => {
    const { h, submit } = await harness(T2);
    const chosen = await submit({ sessionCreatedAt: T1 });
    const claimed = await submit({ request: { text: "Commit it", submit: true, sessionCreatedAt: T1 } });
    expect([(await h.dispatch.get(ORG, chosen)).request?.sessionCreatedAt, (await h.dispatch.get(ORG, claimed)).request?.sessionCreatedAt]).toEqual([T1, T2]);
    // The text goes with the outcome; which session it was for stays.
    await h.drain();
    expect((await h.dispatch.get(ORG, chosen)).request).toMatchObject({ sessionCreatedAt: T1 });
  });

  it("[TC-PDAUTO-573] refused by the agent it ends there, once, with nothing typed", async () => {
    const { h, submit } = await harness(T1);
    const id = await submit();
    // tmux restarted, and the next report has not come yet.
    h.made.set(sessionSenderKey(A3), T2);
    await h.drain();
    for (let minute = 0; minute < 5; minute++) {
      h.clock.now += 60_000;
      await h.dispatch.sweep();
      await h.drain();
    }
    expect([h.typed, sent(h), await endOf(h, id)]).toEqual([[], [T1], ["refused", "SESSION_MAY_BE_ANOTHER"]]);
  });

  it("[TC-PDAUTO-573] one whose session went away on the way is no refusal: some of the text may have gone in", () => {
    expect((["send", "start", "keys", "interrupt"] as const).map((action) => outcomeOf(action, "SESSION_NOT_FOUND"))).toEqual(["failed", "failed", "failed", "failed"]);
    expect([outcomeOf("send", "SESSION_MAY_BE_ANOTHER"), outcomeOf("screen", "SESSION_MAY_BE_ANOTHER")]).toEqual(["refused", "refused"]);
  });
});

describe("[TC-PDAUTO-573] a session that was replaced under its number, with no report in between", () => {
  it("[TC-PDAUTO-573] takes its hold and what was queued for it along; where the host does not say the time, nothing shows it", async () => {
    for (const [before, now, ended] of [[T1, T2, true], [T1, T1, false], [undefined, undefined, false], [undefined, T1, false], [T1, undefined, false]] as const) {
      const { h, beat, submit } = await harness(before);
      const { leaseId } = await h.dispatch.lease(ORG, HOST_A, T3, { id: "u1", name: "Pat", via: "mcp" });
      const id = await submit({ leaseId });
      await beat(now);
      const held = await h.db.getRepository(AutomationSlot).count({ where: { holderId: leaseId } });
      expect([before, now, held, ...(await endOf(h, id))]).toEqual([before, now, ended ? 0 : 1, ended ? "refused" : "queued", ended ? "SESSION_GONE" : null]);
      await h.drain();
      expect([before, now, h.typed.length]).toEqual([before, now, ended ? 0 : 1]);
    }
  });

  it("[TC-PDAUTO-573] a report that could not say the time once does not hide that", async () => {
    const { h, beat } = await harness(T1);
    const { leaseId } = await h.dispatch.lease(ORG, HOST_A, T3, { id: "u1", name: "Pat", via: "mcp" });
    const held = (): Promise<number> => h.db.getRepository(AutomationSlot).count({ where: { holderId: leaseId } });
    await beat();
    expect(await held()).toBe(1);
    await beat(T2);
    expect(await held()).toBe(0);
  });

  it("[TC-PDAUTO-573] after a restart of pdmux what was queued for the former one still ends", async () => {
    const { h, submit } = await harness(T1);
    const id = await submit();
    const later = h.process();
    await h.beat(HOST_A, [at(doing(tmux("$3", "w3"), "idle", h.clock.now), T2)], later);
    expect(await endOf(h, id)).toEqual(["refused", "SESSION_GONE"]);
  });
});

describe("[TC-PDAUTO-598] a lease is the session's it was taken for", () => {
  const holder = { id: "key-1", name: "Pat's tool", via: "mcp" } as const;
  const heldBy = (h: CallsHarness, leaseId: string): Promise<number> => h.db.getRepository(AutomationSlot).count({ where: { holderId: leaseId } });
  const codeOf = (work: Promise<unknown>): Promise<string> => work.then(() => "accepted", (error: { code?: string }) => error.code ?? String(error));

  it.each(KINDS)("[TC-PDAUTO-598] %s: pdmux and its host restart together, and what its holder sends is typed nowhere, before the first report and after it", async (_kind, target) => {
    const { h, beat } = await harness(T1);
    const { leaseId } = await h.dispatch.lease(ORG, HOST_A, target, holder);
    const send = (on: CallsProcess, withLease: boolean) =>
      on.dispatch.submit({ organizationId: ORG, hostId: HOST_A, target, action: "send", request: { text: "Commit it", submit: true }, caller: holder, ...(withLease ? { leaseId } : {}) });

    // The server knows no report but the stored one, which is from before: only the agent can tell.
    const later = h.process();
    h.made.set(sessionSenderKey({ hostId: HOST_A, ...target }), T2);
    const early = await send(later, true);
    await h.drain(later);
    expect([h.typed, await endOf(h, early.id)]).toEqual([[], ["refused", "SESSION_MAY_BE_ANOTHER"]]);

    h.made.clear();
    await beat(T2, later);
    expect(await heldBy(h, leaseId)).toBe(0);
    expect(await codeOf(send(later, true))).toBe("LEASE_NOT_FOUND");
    // It is in nobody's way either.
    expect(await codeOf(later.dispatch.lease(ORG, HOST_A, target, { ...holder, id: "key-2" }))).toBe("accepted");
    expect(h.typed).toEqual([]);
  });

  it.each(KINDS)("[TC-PDAUTO-598] %s: while the report of the new one is stored and not read yet, the old hold lets nothing in and keeps nobody out", async (_kind, target) => {
    const { h, beat } = await harness(T1);
    const { leaseId } = await h.dispatch.lease(ORG, HOST_A, target, holder);
    const waits = await h.dispatch.submit({ organizationId: ORG, hostId: HOST_A, target, action: "send", request: { text: "Commit it", submit: true }, caller: holder, leaseId });
    const unread = { ...h.process(), dispatch: { noteHeartbeat: async () => undefined } } as unknown as CallsProcess;
    await beat(T2, unread);
    h.made.set(sessionSenderKey({ hostId: HOST_A, ...target }), T2);
    expect(await heldBy(h, leaseId)).toBe(1);
    await h.drain();
    expect([h.typed, await endOf(h, waits.id)]).toEqual([[], ["refused", "SESSION_MAY_BE_ANOTHER"]]);
    const mine = await h.dispatch.submit({ organizationId: ORG, hostId: HOST_A, target, action: "send", request: { text: "Mine", submit: true }, caller: person });
    await h.drain();
    expect([h.typed.map((one) => one.text), (await h.dispatch.get(ORG, mine.id)).status]).toEqual([["Mine"], "done"]);
  });

  it.each(KINDS)("[TC-PDAUTO-598] %s: the same session keeps its lease over a restart of pdmux, and so does one nobody knows the time of", async (_kind, target) => {
    for (const [before, now, kept] of [[T1, T1, T1], [T1, undefined, T1], [undefined, undefined, null], [undefined, T1, T1]] as const) {
      const { h, beat } = await harness(before);
      const { leaseId } = await h.dispatch.lease(ORG, HOST_A, target, holder);
      const later = h.process();
      await beat(now, later);
      const slot = await h.db.getRepository(AutomationSlot).findOneBy({ holderId: leaseId });
      expect([before, now, slot?.sessionCreatedAt]).toEqual([before, now, kept]);
      const { id } = await later.dispatch.submit({ organizationId: ORG, hostId: HOST_A, target, action: "send", request: { text: "Commit it", submit: true }, caller: holder, leaseId });
      await h.drain(later);
      expect([before, now, h.typed.length, sent(h).at(-1) ?? null, (await h.dispatch.get(ORG, id)).status]).toEqual([before, now, 1, kept, "done"]);
      // The time it has by now is the proof at the next restart.
      const again = h.process();
      await beat(T2, again);
      expect([before, now, await heldBy(h, leaseId)]).toEqual([before, now, kept === null ? 1 : 0]);
    }
  });

  it("[TC-PDAUTO-598] what somebody switched off for a native session stays off when it comes back with a new shell", async () => {
    const { h, beat } = await harness(T1);
    await h.dispatch.setEnabled(ORG, HOST_A, N1, false, { id: "u1", name: "Pat", by: "person" });
    await beat(T2);
    expect(await h.dispatch.switches(ORG, HOST_A, N1)).toMatchObject({ enabled: false, enabledFrom: "session" });
    await expect(h.dispatch.setEnabled(ORG, HOST_A, N1, true, { id: "key-1", name: "Key", by: "key" })).rejects.toMatchObject({ code: "AUTOMATION_OFF_BY_PERSON" });
  });

  it("[TC-PDAUTO-598] the columns are added to rows that are there, go again, and are the entities'", async () => {
    const { h } = await harness(T1);
    const { leaseId } = await h.dispatch.lease(ORG, HOST_A, T3, holder);
    await h.dispatch.setEnabled(ORG, HOST_A, T3, false, { id: "u1", name: "Pat", by: "person" });
    const { leaseId: other } = await h.dispatch.lease(ORG, HOST_A, N1, holder);
    const migration = new KeepSessionCreationTime1797401100000();
    const runner = h.db.createQueryRunner();
    const columns = async (table: string): Promise<string[]> => ((await runner.query(`PRAGMA table_info("${table}")`)) as { name: string }[]).map(({ name }) => name).sort();
    const tables = ["automation_slots", "session_automation_choices"];
    const before = await Promise.all(tables.map(columns));
    await migration.down(runner);
    expect(await Promise.all(tables.map(columns))).toEqual(before.map((names) => names.filter((name) => name !== "sessionCreatedAt")));
    await migration.up(runner);
    expect(await Promise.all(tables.map(columns))).toEqual(before);
    await runner.release();
    const slots = await h.db.getRepository(AutomationSlot).find({ where: { kind: "lease" } });
    expect(slots.map((slot) => [slot.holderId, slot.sessionCreatedAt])).toEqual([[other, null]]);
    expect(leaseId).not.toBe(other);
    expect(await h.dispatch.switches(ORG, HOST_A, T3)).toMatchObject({ enabled: false, enabledFrom: "session" });
  });
});
