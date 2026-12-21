import { afterEach, describe, expect, it } from "bun:test";
import { agentDownstreamSchema, type MuxSession } from "@pdmux/protocol";

import { tmux } from "../claims/testing/claims-harness";
import { sessionSenderKey } from "../notes/note-session";
import { HOST_A, ORG, callsHarness, closeCalls, doing, person, targetOf, type CallsHarness } from "../notes/testing/note-calls-harness";
import { ref } from "../notes/testing/notes-harness";
import { outcomeOf, type DispatchSubmit } from "./session-dispatch.service";
import { AutomationSlot } from "./automation-slot.entity";

/** Every request that ends in typing says which tmux session it is for: the one the host had when it was made. */

const open: CallsHarness[] = [];
afterEach(() => closeCalls(open));

const A3 = ref(HOST_A, "tmux", "$3");
const T3 = targetOf(A3);
const NATIVE = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const T1 = 1_797_000_000;
const T2 = T1 + 500;

const at = (session: MuxSession, createdAt?: number): MuxSession => (createdAt === undefined ? session : { ...session, createdAt });
async function harness(createdAt?: number): Promise<{ h: CallsHarness; beat(createdAt?: number): Promise<void>; submit(extra?: Partial<DispatchSubmit>): Promise<string> }> {
  const h = await callsHarness();
  open.push(h);
  const beat = (made?: number): Promise<void> => h.beat(HOST_A, [
    at(doing(tmux("$3", "w3"), "idle", h.clock.now - 60_000), made),
    doing({ name: "n1", backend: "native", sessionId: NATIVE, attached: 0, windows: 1 }, "idle", h.clock.now - 60_000),
  ]);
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

describe("[TC-PDAUTO-573] a request carries when tmux made the session it is for", () => {
  it("[TC-PDAUTO-573] as the host last said, for every action and caller; a native session and an older agent have none", async () => {
    const { h, beat, submit } = await harness(T1);
    const ids = [await submit(), await submit({ caller: person }), await submit({ action: "screen", request: {} }), await submit({ target: { backend: "native", sessionKey: NATIVE } })];
    for (const [index, id] of ids.entries()) {
      await h.drain();
      const row = await h.dispatch.get(ORG, id);
      expect([index, row.request?.sessionCreatedAt]).toEqual([index, index === 3 ? undefined : T1]);
    }
    expect(sent(h).filter((time) => time !== undefined).length).toBe(3);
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
