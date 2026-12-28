import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { randomUUID } from "node:crypto";
import type { MuxActivity, MuxAsk, MuxSession } from "@pdmux/protocol";

import type { AuthSession } from "../auth/auth.service";
import { AutomationSlots } from "../automation/automation-slots";
import { AutomationSlot } from "../automation/automation-slot.entity";
import { clearedRequest, INLET_ROW, inletKept, unclearedRequest } from "../automation/inlet";
import { SessionDispatch, type DispatchRequest } from "../automation/session-dispatch.entity";
import type { DispatchVia } from "../automation/session-dispatch.service";
import { NATIVE_1, native, tmux } from "../claims/testing/claims-harness";
import { AccessService, accessDependencies } from "../fleet/access";
import { Host } from "../hosts/host.entity";
import { HOST_A, ORG, callsHarness, closeCalls, doing, person, targetOf, writer, type CallsHarness, type CallsProcess } from "../notes/testing/note-calls-harness";
import { ref } from "../notes/testing/notes-harness";
import type { PdmuxServices } from "../pdmux/pdmux.services";
import { conversationActions, type ConversationActions, type Typed, type Typing } from "./actions";
import { ConversationRetention } from "./conversation.entity";
import { ConversationService } from "./conversations.service";
import { connectOutgoing, DELIVERED_SHOWN_MS, ENDED_SHOWN_MS, OUTGOING_ENDED_MAX, OUTGOING_WAITING_MAX, REPORT_WINDOW_MS, RESTED_MS, WAY_IN_GONE_MS, type ConversationOutgoing, type Outgoing } from "./outgoing";
import { sweepConversations } from "./retention";

const A3 = ref(HOST_A, "tmux", "$3");
const T3 = targetOf(A3);
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const TEXT = "please look at the build";
const who = { user: { id: "pat", role: "user" }, session: { activeOrganizationId: ORG } } as unknown as AuthSession;
const other = { ...who, user: { id: "sam", role: "user" } } as unknown as AuthSession;
const ask: MuxAsk = { id: "ask-1", kind: "permission", text: "read a file", questions: [] };

/** One server process over the harness's database. */
interface Server extends CallsProcess {
  chats: ConversationService;
  outgoing: ConversationOutgoing;
  actions: ConversationActions;
}

interface Rig {
  h: CallsHarness;
  on: Server;
  id: string;
  /** `since`: when the agent's socket was opened. `reported`: when it last sent a heartbeat. */
  link: { since: number; reported: number | null };
  /** Whether the writer still has their place, as `writerStands` answers. */
  standing: { is: boolean };
  /** Every `conversations.changed`. */
  changed: string[];
  server(): Server;
  /** One report of the session, five seconds after the one before. */
  beat(state: string, extra?: Partial<MuxActivity>, on?: Server): Promise<void>;
  send(text?: string, by?: AuthSession, on?: Server, requestId?: string): Promise<Typed>;
  shown(by?: AuthSession): Promise<Outgoing[]>;
  /** The CLI's own report of a prompt, as its hook brings it. */
  prompted(text: string, eventId?: string, on?: Server): Promise<boolean>;
  /** The CLI's own report of an answer. */
  answered(text: string, eventId?: string, on?: Server): Promise<boolean>;
}

const open: CallsHarness[] = [];
afterEach(() => closeCalls(open));

async function rig(state = "idle", extra: Partial<MuxActivity> = {}, backend: "tmux" | "native" = "tmux"): Promise<Rig> {
  const at = ref(HOST_A, backend, backend === "native" ? NATIVE_1 : "$3");
  const h = await callsHarness();
  open.push(h);
  const now = (): number => h.clock.now;
  const link: Rig["link"] = { since: now(), reported: null };
  const standing = { is: true };
  const changed: string[] = [];
  const events = { publishConversationsChanged: (scope: string, host: string): void => void changed.push(`${scope} ${host}`) };
  const registry = { isConnected: (): boolean => h.state.connected, connectedSince: (): number | null => (h.state.connected ? link.since : null), conversationAbility: (): boolean => true };
  const access = new AccessService(accessDependencies(h.db, () => undefined, async () => false));
  const wire = (made: CallsProcess): Server => {
    const chats = new ConversationService(h.db, access, registry, now, events);
    const outgoing = connectOutgoing({
      db: h.db, registry, hosts: { heartbeatReceivedAt: () => link.reported }, dispatches: made.dispatch,
      grants: (session, chat) => chats.grants(session, chat), standing: async () => standing.is, events, now,
    }, chats);
    made.dispatch.setChatActive((id) => chats.active(id));
    const services = { conversations: chats, conversationOutgoing: outgoing, sessionDispatch: made.dispatch, agentRegistry: registry, dataSource: h.db };
    return { ...made, chats, outgoing, actions: conversationActions(services as unknown as PdmuxServices) };
  };
  const first = wire(h);
  let since = now();
  let last = "";
  const beat: Rig["beat"] = async (next, more = {}, on = first) => {
    h.clock.now += 5_000;
    if (next !== last) since = h.clock.now;
    last = next;
    const session: MuxSession = { ...doing(backend === "native" ? native(NATIVE_1, "w3") : tmux("$3", "w3"), next, since, { takesPrompts: true, conversation: { id: "cli-1" }, ...more }), createdAt: 123 };
    link.reported = h.clock.now;
    await h.beat(HOST_A, [session], on);
    await on.chats.noteHeartbeat(HOST_A, [session]);
  };
  await h.db.getRepository(Host).update({ id: HOST_A }, { agentVersion: "9.9.9" });
  await beat(state, extra);
  const provider = (extra.profile ?? "claude") as "claude" | "codex" | "opencode";
  const { id } = await first.chats.connect(who, { ...at, provider });
  const report = async (role: "user" | "assistant", text: string, eventId: string, on: Server): Promise<boolean> => {
    const caller = { ...at, hostLabel: "host", organizationId: ORG };
    const event = { createdAt: 123, provider, conversationId: "cli-1", role, eventId } as const;
    return (await on.chats.probe(caller, event)) !== null && on.chats.append(caller, { ...event, id: r.id, text });
  };
  const r: Rig = {
    h, on: first, id, link, standing, changed, beat,
    server: () => wire(h.process()),
    send(text = TEXT, by = who, on = first, requestId = randomUUID()) {
      // Two messages of a person are never of one millisecond, and their time is their order.
      h.clock.now += 1;
      const typing: Typing = { session: by, caller: { id: by.user.id, name: by.user.id, via: "web" },
        // As the audited doors hand it back.
        recorded: async (_action, _host, submit) => JSON.parse(JSON.stringify(await submit())) as SessionDispatch };
      return on.actions.send(typing, r.id, { text, requestId });
    },
    shown: async (by = who) => (await first.chats.detail(by, r.id)).outgoing,
    prompted: (text, eventId = randomUUID(), on = first) => report("user", text, eventId, on),
    answered: (text, eventId = randomUUID(), on = first) => report("assistant", text, eventId, on),
  };
  return r;
}

/** Runs what is queued and leaves the agent's answers for later. */
async function hand(r: Rig, on: Server = r.on): Promise<void> {
  for (const id of on.queued.splice(0)) await on.dispatch.run({ id });
}
const idOf = ({ outgoing }: Typed): string => outgoing?.id ?? "";
const undelivered = async (r: Rig, by = who): Promise<number | undefined> => (await r.on.chats.list(by)).conversations[0]?.undelivered;
const texts = (r: Rig): string[] => r.h.handed.map(({ text }) => text);
const states = async (r: Rig): Promise<[string, string | null][]> => (await r.shown()).map(({ state, code }) => [state, code]);
/** The sweeper's minute, with what it wakes. */
async function minute(r: Rig, on: Server = r.on): Promise<void> {
  r.h.clock.now += MINUTE;
  await on.dispatch.sweep();
  await r.h.drain(on);
}

describe("[TC-PDCOORD-341] a message to an AI that takes prompts", () => {
  it("[TC-PDCOORD-341] is stored at once whatever the AI does, and goes in once it is free, as a prompt and not as keys", async () => {
    for (const [state, extra] of [["busy", {}], ["waiting", { ask }]] as const) {
      const r = await rig(state, extra);
      const { settled, outgoing } = await r.send();
      expect(settled).toBe(false);
      expect(outgoing).toMatchObject({ text: TEXT, state: "waiting", mine: true, until: new Date(r.h.clock.now + HOUR).toISOString() });
      await r.h.drain();
      expect([r.h.frames.filter(({ type }) => type === "dispatch"), await states(r)]).toEqual([[], [["waiting", "INLET_LATER"]]]);
      await r.beat(state, extra);
      await r.h.drain();
      expect(texts(r)).toEqual([]);
      await r.beat("idle");
      await r.h.drain();
      expect([texts(r), r.h.typed]).toEqual([[TEXT], []]);
      expect(await r.shown()).toMatchObject([{ id: outgoing?.id, state: "delivered", code: null, until: null }]);
    }
  });

  it("[TC-PDCOORD-341] is not kept back by a half-written draft", async () => {
    const r = await rig("draft");
    await r.send();
    await r.h.drain();
    expect(texts(r)).toEqual([TEXT]);
  });

  it("[TC-PDCOORD-341] keeps its order behind those that wait, also while the way in is gone for a moment", async () => {
    const r = await rig("busy");
    for (const text of ["one", "two"]) await r.send(text);
    await r.beat("idle", { takesPrompts: false });
    // Typed now, it would overtake the two.
    await r.send("three");
    await r.h.drain();
    expect([texts(r), r.h.typed]).toEqual([[], []]);
    for (const expected of [["one"], ["one", "two"], ["one", "two", "three"]]) {
      await r.beat("idle");
      await r.h.drain();
      expect(texts(r)).toEqual(expected);
      await r.beat("busy");
    }
  });

  it("[TC-PDCOORD-341] leaves the list when the record has it, one report for one message, also with two alike", async () => {
    const r = await rig();
    for (let round = 0; round < 2; round += 1) {
      await r.beat("idle");
      await r.send();
      await r.h.drain();
      await r.beat("busy");
    }
    expect((await r.shown()).map(({ state }) => state)).toEqual(["delivered", "delivered"]);
    const [older] = await r.shown();
    expect(await r.prompted(TEXT, "event-1")).toBe(true);
    // The CLI takes one at a time, so what it reports now is the last one handed over.
    expect((await r.shown()).map(({ id }) => id)).toEqual([older.id]);
    expect(await r.prompted(TEXT, "event-1")).toBe(false);
    expect(await r.shown()).toHaveLength(1);
    await r.prompted(`${TEXT}\r\n`, "event-2");
    expect(await r.shown()).toEqual([]);
    const { messages } = await r.on.chats.detail(who, r.id);
    expect(messages.map(({ role }) => role)).toEqual(["user", "user"]);
  });

  it("[TC-PDCOORD-341] a prompt a person typed with the words of one that still waits takes nothing away", async () => {
    const r = await rig("busy");
    await r.send();
    await r.prompted(TEXT);
    expect((await r.shown()).map(({ state }) => state)).toEqual(["waiting"]);
  });

  it("[TC-PDCOORD-341] its prompt is no person's at the terminal: a lease taken meanwhile goes on, and a person's own prompt stops it", async () => {
    for (const mine of [true, false]) {
      const r = await rig();
      const by = { source: "prompt", origin: "typed" } as const;
      if (mine) await r.send();
      for (const id of r.on.queued.splice(0)) await r.on.dispatch.run({ id });
      const at = Math.floor(r.h.clock.now / 1000);
      await r.on.dispatch.lease(ORG, HOST_A, T3, person);
      await r.beat("busy", { humanInputAt: at, humanInputBy: by });
      const slots = new AutomationSlots(r.h.db, r.h.db.getRepository(AutomationSlot), () => r.h.clock.now);
      const [slot] = await slots.forHosts([HOST_A], "lease");
      expect([mine, slot?.intervenedAt ?? null]).toEqual([mine, mine ? null : expect.any(Date)]);
    }
  });
});

describe("[TC-PDCOORD-344] what the server holds", () => {
  it("[TC-PDCOORD-344] an AI that took nothing gets it once more when it changed, and not with every report", async () => {
    const r = await rig();
    r.h.inletSays.push("INLET_LATER");
    await r.send();
    await r.h.drain();
    const sent = (): number => r.h.frames.filter(({ type }) => type === "dispatch").length;
    expect([sent(), await states(r)]).toEqual([1, [["waiting", "INLET_LATER"]]]);
    for (let beat = 0; beat < 5; beat += 1) {
      await r.beat("idle");
      await r.h.drain();
    }
    expect(sent()).toBe(1);
    await r.beat("busy");
    await r.beat("idle");
    await r.h.drain();
    expect([sent(), texts(r)]).toEqual([2, [TEXT]]);
  });

  it("[TC-PDCOORD-344] five refusals leave one row and one message, and the slow round tries again without a change", async () => {
    const r = await rig();
    r.h.inletSays.push(...Array.from({ length: 5 }, () => "INLET_LATER"));
    await r.send();
    await r.h.drain();
    for (let round = 0; round < 5; round += 1) {
      expect(texts(r)).toEqual([]);
      await minute(r);
    }
    expect([texts(r), await r.h.dispatchRows()]).toEqual([[TEXT], [expect.objectContaining({ status: "done" })]]);
    expect(await r.h.db.getRepository(AutomationSlot).count()).toBe(0);
  });

  it("[TC-PDCOORD-344] after an hour it says that it was not delivered, whatever the last answer was, and a new one goes", async () => {
    const r = await rig();
    r.h.inletSays.push("INLET_LATER");
    await r.send("late");
    await r.h.drain();
    await r.beat("busy");
    await r.send("later");
    r.h.clock.now += HOUR - 3 * MINUTE;
    await minute(r);
    expect((await states(r)).map(([state]) => state)).toEqual(["waiting", "waiting"]);
    r.h.clock.now += 3 * MINUTE;
    await minute(r);
    expect(await states(r)).toEqual([["failed", "QUEUE_EXPIRED"], ["failed", "QUEUE_EXPIRED"]]);
    expect((await r.shown())[0]).toMatchObject({ text: "late", until: null });
    await r.beat("idle");
    await r.send("new");
    await r.h.drain();
    expect(texts(r)).toEqual(["new"]);
  });

  it("[TC-PDCOORD-344] an answer that nothing was taken, come after the hour, ends it as expired", async () => {
    const r = await rig();
    r.h.inletSays.push("INLET_LATER");
    await r.send();
    for (const id of r.on.queued.splice(0)) await r.on.dispatch.run({ id });
    r.h.clock.now += HOUR + 1;
    await r.h.drain();
    expect(await states(r)).toEqual([["failed", "QUEUE_EXPIRED"]]);
  });

  it("[TC-PDCOORD-344] a send whose answer was lost is found by its request id, by its writer alone", async () => {
    const r = await rig("busy");
    const { outgoing } = await r.send();
    const [mine] = await r.shown();
    expect(mine.requestId).toMatch(/^[0-9a-f-]{36}$/);
    expect(mine.requestId).toBe(outgoing?.requestId ?? "");
    expect((await r.shown(other))[0]).not.toHaveProperty("requestId");
    await r.beat("idle");
    await r.h.drain();
    const frames = r.h.frames.flatMap((frame) => (frame.type === "dispatch" ? [frame.dispatch] : []));
    expect([frames.length, JSON.stringify(frames).includes(mine.requestId ?? "none")]).toEqual([1, false]);
  });

  it("[TC-PDCOORD-344] failed and uncertain ones are shown for a day, also before the clean-up; the dispatch's own row stays", async () => {
    const r = await rig();
    r.h.inletSays.push("INLET_UNSURE");
    await r.send("lost");
    await r.h.drain();
    await r.beat("busy");
    await r.send("refused");
    r.h.state.paused = true;
    await r.beat("idle");
    await r.h.drain();
    const both = [["uncertain", "INLET_UNSURE"], ["failed", "AUTOMATION_PAUSED"]] as [string, string][];
    expect(await states(r)).toEqual(both);
    r.h.clock.now += ENDED_SHOWN_MS - MINUTE;
    expect(await states(r)).toEqual(both);
    r.h.clock.now += MINUTE;
    expect(await r.shown()).toEqual([]);
    await sweepConversations(r.h.db, r.h.clock.now, () => undefined);
    expect((await r.h.dispatchRows()).map((row) => [row.status, row.code, row.request?.text])).toEqual([["needs-attention", "INLET_UNSURE", undefined], ["refused", "AUTOMATION_PAUSED", undefined]]);
  });

  it("[TC-PDCOORD-344] the way in that is gone: held while it may come back, and not typed instead", async () => {
    const r = await rig();
    r.h.inletSays.push("INLET_GONE");
    await r.send();
    await r.h.drain();
    await r.beat("idle", { takesPrompts: false });
    r.h.clock.now += WAY_IN_GONE_MS - 10_000;
    await r.beat("idle", { takesPrompts: false });
    await r.h.drain();
    expect([await states(r), r.h.typed, texts(r)]).toEqual([[["waiting", "INLET_GONE"]], [], []]);
    await r.beat("idle");
    await r.h.drain();
    expect(texts(r)).toEqual([TEXT]);
  });

  it("[TC-PDCOORD-344] a held one keeps nothing else out of the session, and holds it for nobody", async () => {
    const r = await rig("waiting", { ask });
    await r.send();
    await r.h.drain();
    const holding = async (): Promise<string[]> => [...(await r.on.dispatch.describe(ORG, [{ id: HOST_A, sessions: [] }])).values()].flatMap(({ pending }) => (pending ? [pending.action] : []));
    expect(await holding()).toEqual([]);
    r.h.clock.now += 1;
    const row = await r.on.dispatch.submit({ organizationId: ORG, hostId: HOST_A, target: T3, action: "keys", request: { keys: ["escape"], submit: false }, caller: person, leaseId: null });
    for (const id of r.on.queued.splice(0)) await r.on.dispatch.run({ id });
    expect((await r.on.dispatch.get(ORG, row.id)).status).toBe("sent");
    expect(await holding()).toEqual(["keys"]);
  });

  it("[TC-PDCOORD-344] waiting messages are limited, with a clear refusal; ended ones are not in the way and do not pile up", async () => {
    const r = await rig("busy");
    for (let n = 0; n < OUTGOING_WAITING_MAX; n += 1) await r.send(`message ${n}`);
    await expect(r.send("one more")).rejects.toMatchObject({ code: "CONVERSATION_QUEUE_FULL", statusCode: 409 });
    expect(await r.h.dispatchRows()).toHaveLength(OUTGOING_WAITING_MAX);
    r.h.clock.now += HOUR;
    await minute(r);
    await r.beat("busy");
    for (let n = 0; n < 3; n += 1) await r.send(`next ${n}`);
    const shown = await r.shown();
    expect([shown.filter(({ state }) => state === "failed").length, shown.filter(({ state }) => state === "waiting").length]).toEqual([OUTGOING_ENDED_MAX, 3]);
    r.h.clock.now += HOUR;
    await minute(r);
    await r.beat("busy");
    await r.send("last");
    expect((await r.shown()).map(({ text }) => text)).toEqual([...Array.from({ length: OUTGOING_ENDED_MAX - 3 }, (_, n) => `message ${n + 3}`), "next 0", "next 1", "next 2", "last"]);
  });

  it("[TC-PDCOORD-344] its writer takes a waiting one back or clears an ended one; nobody else, and not while it is handed over", async () => {
    const r = await rig("busy");
    const { outgoing } = await r.send();
    const id = outgoing?.id ?? "";
    expect(await r.shown(other)).toMatchObject([{ mine: false }]);
    await expect(r.on.chats.removeOutgoing(other, r.id, id)).rejects.toMatchObject({ code: "OUTGOING_NOT_YOURS", statusCode: 403 });
    await r.on.chats.removeOutgoing(who, r.id, id);
    expect(await r.shown()).toEqual([]);
    expect(await r.h.dispatchRows()).toMatchObject([{ status: "expired", code: "TAKEN_BACK" }]);
    expect((await r.h.dispatchRows())[0].request?.text).toBeUndefined();
    await expect(r.on.chats.removeOutgoing(who, r.id, id)).rejects.toMatchObject({ code: "OUTGOING_NOT_FOUND", statusCode: 404 });

    await r.beat("idle");
    r.h.inletSays.push("INLET_UNSURE");
    const second = (await r.send()).outgoing?.id ?? "";
    for (const queued of r.on.queued.splice(0)) await r.on.dispatch.run({ id: queued });
    await expect(r.on.chats.removeOutgoing(who, r.id, second)).rejects.toMatchObject({ code: "OUTGOING_SENDING", statusCode: 409 });
    await r.h.drain();
    expect(await states(r)).toEqual([["uncertain", "INLET_UNSURE"]]);
    await r.on.chats.removeOutgoing(who, r.id, second);
    expect(await r.shown()).toEqual([]);
  });

  it("[TC-PDCOORD-344] taking the first back lets the next go, and every change is told", async () => {
    const r = await rig("busy");
    const first = await r.send("one");
    await r.send("two");
    await r.h.drain();
    await r.beat("idle");
    r.changed.length = 0;
    await r.on.chats.removeOutgoing(who, r.id, first.outgoing?.id ?? "");
    expect(r.changed.length).toBeGreaterThan(0);
    await r.h.drain();
    expect(texts(r)).toEqual(["two"]);
  });

  it("[TC-PDCOORD-344] the clean-up takes the text of what nobody is shown any more, and of nothing else", async () => {
    const r = await rig();
    await r.send("went");
    await r.h.drain();
    r.h.inletSays.push("INLET_UNSURE");
    await r.beat("idle");
    await r.send("lost");
    await r.h.drain();
    await r.beat("busy");
    const kept = async (): Promise<(string | undefined)[]> => {
      await sweepConversations(r.h.db, r.h.clock.now, () => undefined);
      return (await r.h.dispatchRows()).map((row) => row.request?.text);
    };
    expect(await kept()).toEqual(["went", "lost"]);
    r.h.clock.now += DELIVERED_SHOWN_MS;
    expect(await kept()).toEqual([undefined, "lost"]);
    await r.send("waits");
    r.h.clock.now += ENDED_SHOWN_MS;
    expect(await kept()).toEqual([undefined, undefined, "waits"]);
  });
});

describe("[TC-PDCOORD-345] a restart loses nothing and sends nothing twice", () => {
  it("[TC-PDCOORD-345] another server process delivers what the first one stored", async () => {
    const r = await rig("busy");
    await r.send();
    r.on.queued.splice(0);
    const next = r.server();
    await r.beat("idle", {}, next);
    await r.h.drain(next);
    expect(texts(r)).toEqual([TEXT]);
    expect(await states(r)).toEqual([["delivered", null]]);
  });

  it("[TC-PDCOORD-345] two processes that try at the same moment hand it over once", async () => {
    const r = await rig("busy");
    const { outgoing } = await r.send();
    const second = r.server();
    await r.beat("idle");
    r.on.queued.splice(0);
    const id = outgoing?.id ?? "";
    await Promise.all([r.on.dispatch.run({ id }), second.dispatch.run({ id })]);
    await r.h.drain();
    expect(r.h.frames.filter(({ type }) => type === "dispatch")).toHaveLength(1);
    expect(texts(r)).toEqual([TEXT]);
  });

  it("[TC-PDCOORD-345] handed over with no answer: uncertain, never sent again, and gone once the record has it", async () => {
    const r = await rig();
    await r.send();
    for (const id of r.on.queued.splice(0)) await r.on.dispatch.run({ id });
    r.h.lost();
    const next = r.server();
    r.h.clock.now += 10 * MINUTE;
    await minute(r, next);
    expect((await states(r)).map(([state]) => state)).toEqual(["uncertain"]);
    await r.beat("busy", {}, next);
    await r.beat("idle", {}, next);
    await minute(r, next);
    expect(r.h.frames.filter(({ type }) => type === "dispatch")).toHaveLength(1);
  });

  it("[TC-PDCOORD-345] an uncertain one is gone once the CLI reports it, and stays for the same words said later", async () => {
    for (const [after, left] of [[REPORT_WINDOW_MS - 1, []], [REPORT_WINDOW_MS, [["uncertain", "INLET_UNSURE"]]], [5 * HOUR, [["uncertain", "INLET_UNSURE"]]]] as const) {
      const r = await rig();
      r.h.inletSays.push("INLET_UNSURE");
      await r.send("continue");
      const sent = r.h.clock.now;
      await r.h.drain();
      expect(await states(r)).toEqual([["uncertain", "INLET_UNSURE"]]);
      await r.beat("busy");
      r.h.clock.now = sent + after;
      expect(await r.prompted("continue")).toBe(true);
      expect([after, await states(r)]).toEqual([after, [...left]] as never);
    }
  });

  it("[TC-PDCOORD-345] one that was with the agent when the server ended is settled, also where another request took the lapsed slot", async () => {
    const r = await rig();
    const id = idOf(await r.send("one"));
    await hand(r);
    r.h.lost();
    r.on.dispatch.stop();
    const next = r.server();
    // The slot lapses with nobody looking, and the next claim on the session clears it away.
    r.h.clock.now += 2 * MINUTE;
    await r.h.db.getRepository(AutomationSlot).delete({ holderId: id });
    await expect(next.chats.removeOutgoing(who, r.id, id)).rejects.toMatchObject({ code: "OUTGOING_SENDING" });
    await next.dispatch.sweep();
    expect(await states(r)).toEqual([["uncertain", "AGENT_SILENT"]]);
    await next.chats.removeOutgoing(who, r.id, id);
    expect(await r.shown()).toEqual([]);
  });

  it("[TC-PDCOORD-345] the sweep leaves one alone whose agent still has time, by the time the request itself has", async () => {
    const r = await rig();
    await r.send();
    await hand(r);
    r.h.clock.now += 90_000;
    await r.on.dispatch.sweep();
    expect(await states(r)).toEqual([["waiting", null]]);
    const [row] = await r.h.dispatchRows();
    await r.h.db.getRepository(AutomationSlot).clear();
    await r.h.db.getRepository(SessionDispatch).update({ id: row.id }, { request: { ...row.request, timeoutMs: 300_000 } });
    r.h.clock.now += 4 * MINUTE;
    await r.on.dispatch.sweep();
    expect(await states(r)).toEqual([["waiting", null]]);
    r.h.clock.now += MINUTE;
    await r.on.dispatch.sweep();
    expect(await states(r)).toEqual([["uncertain", "AGENT_SILENT"]]);
  });

  it("[TC-PDCOORD-345] an agent that restarts: it waits for a report of the new connection, then goes in", async () => {
    const r = await rig("busy");
    await r.send();
    await r.h.drain();
    await r.beat("idle");
    r.h.state.connected = false;
    await r.on.chats.connectionChanged(HOST_A);
    await minute(r);
    expect(await states(r)).toEqual([["waiting", "HOST_OFFLINE"]]);
    r.h.state.connected = true;
    r.link.since = r.h.clock.now;
    // The last report is of the agent before: the one that came back may be older and would type.
    await minute(r);
    expect(texts(r)).toEqual([]);
    await r.beat("idle");
    await r.h.drain();
    expect(texts(r)).toEqual([TEXT]);
  });

  it("[TC-PDCOORD-345] the record that came before a lost answer wins: it is delivered and does not go again", async () => {
    for (const code of ["INLET_UNSURE", "AGENT_SILENT", "SESSION_NOT_FOUND", "ok"]) {
      const r = await rig();
      const id = idOf(await r.send());
      await hand(r);
      r.h.lost();
      await r.prompted(TEXT);
      expect(await r.shown()).toEqual([]);
      await r.on.dispatch.settle(HOST_A, { commandId: id, code, message: "", lines: [] });
      await r.beat("busy");
      await r.beat("idle");
      await r.h.drain();
      expect(await r.h.dispatchRows()).toMatchObject([{ status: "done", code: "ok", request: { cleared: true } }]);
      expect((await r.h.dispatchRows())[0].request).not.toHaveProperty("text");
      expect([code, await r.shown(), r.h.frames.filter(({ type }) => type === "dispatch").length]).toEqual([code, [], 1]);
    }
  });

  it("[TC-PDCOORD-345] an answer that nothing was handed over wins over the same words typed by a person: it goes in once more", async () => {
    const r = await rig();
    r.h.inletSays.push("INLET_LATER");
    await r.send();
    await hand(r);
    await r.prompted(TEXT);
    await r.h.drain();
    expect(await r.shown()).toMatchObject([{ state: "waiting", code: "INLET_LATER", text: TEXT }]);
    await r.beat("busy");
    await r.beat("idle");
    await r.h.drain();
    expect([texts(r), await states(r)]).toEqual([[TEXT], [["delivered", null]]]);
  });

  it("[TC-PDCOORD-345] refused by the agent after those words, it is shown as failed with its text", async () => {
    const r = await rig();
    r.h.inletSays.push("CONVERSATION_CHANGED");
    await r.send();
    await hand(r);
    await r.prompted(TEXT);
    await r.h.drain();
    expect(await r.shown()).toMatchObject([{ state: "failed", code: "CONVERSATION_CHANGED", text: TEXT }]);
  });

  it("[TC-PDCOORD-345] the record that comes between the read of the row and its end loses nothing", async () => {
    for (const [code, status, shown] of [["ok", "done", 0], ["INLET_LATER", "queued", 1]] as const) {
      const r = await rig();
      const id = idOf(await r.send());
      await hand(r);
      r.h.lost();
      const rows = r.h.db.getRepository(SessionDispatch);
      const prototype = Object.getPrototypeOf(rows) as typeof rows;
      const update = prototype.update;
      let first = true;
      // The first write of the answer finds the row as the record left it a moment ago.
      const dispatches = (r.on.dispatch as unknown as { repos: { dispatches: typeof rows } }).repos.dispatches;
      dispatches.update = async function (this: typeof rows, ...given) {
        if (first) {
          first = false;
          await r.prompted(TEXT);
        }
        return update.apply(dispatches, given);
      };
      await r.on.dispatch.settle(HOST_A, { commandId: id, code, message: "", lines: [] });
      const [row] = await r.h.dispatchRows();
      expect([row.status, (await r.shown()).length, row.request?.text]).toEqual([status, shown, shown ? TEXT : undefined]);
    }
  });

  it("[TC-PDCOORD-345] taken back while it comes back from the agent, it is gone and never goes in, not even empty", async () => {
    const r = await rig("busy");
    const id = idOf(await r.send());
    await r.beat("idle");
    r.on.queued.splice(0);
    r.h.inletSays.push("INLET_LATER");
    const { dispatch } = r.on;
    const takeBack = dispatch.takeBack.bind(dispatch);
    let first = true;
    // Its turn comes between the look at it and the step that takes it back, and the agent hands nothing over.
    dispatch.takeBack = async (row) => {
      if (!first) return takeBack(row);
      first = false;
      await dispatch.run({ id });
      const taken = await takeBack(row);
      await r.h.drain();
      return taken;
    };
    await r.on.chats.removeOutgoing(who, r.id, id);
    expect([await r.shown(), (await r.h.dispatchRows()).map((row) => [row.status, row.code, row.request?.text])]).toEqual([[], [["expired", "TAKEN_BACK", undefined]]]);
    await r.beat("busy");
    await r.beat("idle");
    await r.h.drain();
    expect(texts(r)).toEqual([]);
  });

  it("[TC-PDCOORD-345] a queued row without its text is refused and hands nothing to the agent", async () => {
    const r = await rig("busy");
    await r.send();
    const [row] = await r.h.dispatchRows();
    const { text: _text, ...rest } = row.request ?? {};
    await r.h.db.getRepository(SessionDispatch).update({ id: row.id }, { request: rest });
    await r.beat("idle");
    await r.h.drain();
    expect([r.h.frames.filter(({ type }) => type === "dispatch"), await r.h.dispatchRows()]).toMatchObject([[], [{ status: "refused", code: "SEND_EMPTY" }]]);
  });
});

describe("[TC-PDCOORD-344] what the web reads and asks", () => {
  it("[TC-PDCOORD-344] a message that moves into the record while the chat is read is in one of the two", async () => {
    const r = await rig();
    await r.send();
    await r.h.drain();
    const { outgoing } = r.on;
    const list = outgoing.list.bind(outgoing);
    let moving: Promise<boolean> | null = null;
    const asked: string[] = [];
    outgoing.list = async (...given) => {
      // The CLI's report comes in at this very moment.
      moving ??= r.prompted(TEXT);
      await Bun.sleep(20);
      const listed = await list(...given);
      asked.push("list");
      return listed;
    };
    const read = await r.on.chats.detail(who, r.id);
    expect(asked).toEqual(["list"]);
    await moving;
    expect(read.messages.length + read.outgoing.length).toBe(1);
    outgoing.list = list;
    const after = await r.on.chats.detail(who, r.id);
    expect([after.messages.length, after.outgoing.length]).toEqual([1, 0]);
  });

  it("[TC-PDCOORD-344] with expect=waiting nothing is removed but what waits, and any other answer says so", async () => {
    const r = await rig("busy");
    const taken = idOf(await r.send("taken back"));
    expect(await r.on.chats.removeOutgoing(who, r.id, taken, "waiting")).toEqual({ ok: true });
    await expect(r.on.chats.removeOutgoing(who, r.id, taken, "waiting")).rejects.toMatchObject({ code: "OUTGOING_NOT_FOUND", statusCode: 404 });

    r.h.inletSays.push("INLET_UNSURE");
    const uncertain = idOf(await r.send("uncertain"));
    await r.beat("idle");
    await hand(r);
    await expect(r.on.chats.removeOutgoing(who, r.id, uncertain, "waiting")).rejects.toMatchObject({ code: "OUTGOING_SENDING", statusCode: 409 });
    await r.h.drain();
    await expect(r.on.chats.removeOutgoing(who, r.id, uncertain, "waiting")).rejects.toMatchObject({ code: "OUTGOING_CHANGED", statusCode: 409 });
    expect(await r.shown()).toMatchObject([{ id: uncertain, state: "uncertain", text: "uncertain" }]);
    await r.on.chats.removeOutgoing(who, r.id, uncertain);
    expect(await r.shown()).toEqual([]);

    await r.beat("busy");
    await r.beat("idle");
    const said = idOf(await r.send("said"));
    await r.h.drain();
    await r.prompted("said");
    // It is in the record: whoever thinks it still waits must not say it again.
    await expect(r.on.chats.removeOutgoing(who, r.id, said, "waiting")).rejects.toMatchObject({ code: "OUTGOING_CHANGED", statusCode: 409 });
    await expect(r.on.chats.removeOutgoing(who, r.id, said)).rejects.toMatchObject({ code: "OUTGOING_NOT_FOUND", statusCode: 404 });
  });

  it("[TC-PDCOORD-344] expect=waiting and a turn that comes at the same moment: not taken back, and not lost", async () => {
    const r = await rig("busy");
    const id = idOf(await r.send());
    await r.beat("idle");
    const { dispatch } = r.on;
    const takeBack = dispatch.takeBack.bind(dispatch);
    dispatch.takeBack = async (row) => {
      await r.h.drain();
      return takeBack(row);
    };
    await expect(r.on.chats.removeOutgoing(who, r.id, id, "waiting")).rejects.toMatchObject({ code: "OUTGOING_CHANGED" });
    expect([texts(r), await states(r)]).toEqual([[TEXT], [["delivered", null]]]);
  });

  it("[TC-PDCOORD-344] the list's undelivered is what the detail shows without the delivered ones, at every moment and for everybody", async () => {
    const r = await rig("busy");
    const seen: (number | undefined)[] = [];
    const compare = async (): Promise<void> => {
      for (const by of [who, other]) {
        const detail = await r.on.chats.detail(by, r.id);
        const count = detail.outgoing.filter(({ state }) => state !== "delivered").length || undefined;
        expect([await undelivered(r, by), detail.conversation.undelivered]).toEqual([count, count]);
        if (by === who) seen.push(count);
      }
    };
    expect((await r.on.chats.list(who)).conversations[0]).not.toHaveProperty("undelivered");
    await r.send("one");
    await r.send("two", other);
    await r.send("three");
    await compare();
    await r.beat("idle");
    await hand(r);
    await compare();
    await r.h.drain();
    await compare();
    await r.beat("busy");
    r.h.inletSays.push("INLET_UNSURE");
    await r.beat("idle");
    await r.h.drain();
    await compare();
    r.h.clock.now += HOUR;
    await minute(r);
    await compare();
    r.h.clock.now += ENDED_SHOWN_MS - HOUR - 2 * MINUTE;
    await compare();
    r.h.clock.now += HOUR;
    await compare();
    r.h.clock.now += HOUR;
    await compare();
    expect(seen).toEqual([3, 3, 2, 2, 2, 2, 1, undefined]);
  });

  it("[TC-PDCOORD-344] the list asks once for all its chats", async () => {
    const r = await rig("busy");
    await r.send();
    // The chat before it, closed: it has none of its own.
    await r.on.chats.disconnect(who, r.id);
    await r.on.chats.connect(who, { hostId: HOST_A, backend: "tmux", sessionKey: "$3", provider: "claude" });
    const seen = spyOn(r.h.db.logger, "logQuery");
    const { conversations } = await r.on.chats.list(who);
    const reads = seen.mock.calls.filter(([sql]) => sql.includes('"session_dispatches"')).length;
    seen.mockRestore();
    expect([reads, conversations.map(({ id, undelivered: count }) => [id === r.id, count])]).toEqual([1, [[false, undefined], [true, 1]]]);
  });
});

describe("[TC-PDCOORD-345] the same send twice", () => {
  const number = randomUUID();
  const duplicate = { code: "CONVERSATION_DUPLICATE", statusCode: 409 };

  it("[TC-PDCOORD-345] is refused as a duplicate once the first is stored, whatever else stands in its way by then", async () => {
    const r = await rig("busy");
    await r.send(TEXT, who, r.on, number);
    await expect(r.send(TEXT, who, r.on, number.toUpperCase())).rejects.toMatchObject(duplicate);
    for (let n = 1; n < OUTGOING_WAITING_MAX; n += 1) await r.send(`${n}`);
    await expect(r.send(TEXT, who, r.on, number)).rejects.toMatchObject(duplicate);
    await expect(r.send()).rejects.toMatchObject({ code: "CONVERSATION_QUEUE_FULL" });
    await r.on.chats.disconnect(who, r.id);
    await expect(r.send(TEXT, who, r.on, number)).rejects.toMatchObject(duplicate);
    expect(await r.h.dispatchRows()).toHaveLength(OUTGOING_WAITING_MAX);
  });

  it("[TC-PDCOORD-345] of two at the same moment one is stored and the other is told", async () => {
    const r = await rig("busy");
    const both = await Promise.allSettled([r.send(TEXT, who, r.on, number), r.send(TEXT, who, r.server(), number)]);
    expect(both.map(({ status }) => status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(both.find(({ status }) => status === "rejected")).toMatchObject({ reason: duplicate });
    expect(await r.h.dispatchRows()).toHaveLength(1);
  });

  it("[TC-PDCOORD-345] a refusal that the first one brought about is a duplicate too", async () => {
    const r = await rig("busy");
    for (let n = 1; n < OUTGOING_WAITING_MAX; n += 1) await r.send(`${n}`);
    const assertRoom = r.on.outgoing.assertRoom.bind(r.on.outgoing);
    let first = true;
    r.on.outgoing.assertRoom = async (chat) => {
      if (first) {
        first = false;
        await r.send(TEXT, who, r.on, number);
      }
      return assertRoom(chat);
    };
    await expect(r.send(TEXT, who, r.on, number)).rejects.toMatchObject(duplicate);
  });

  it.each<[string, string, (r: Rig) => unknown, (r: Rig) => unknown]>([
    ["a full queue", "CONVERSATION_QUEUE_FULL", async (r) => { for (let n = 0; n < OUTGOING_WAITING_MAX; n += 1) await r.send(`${n}`); }, async (r) => r.on.chats.removeOutgoing(who, r.id, (await r.shown())[0].id)],
    ["a pause", "AUTOMATION_PAUSED", (r) => { r.h.state.paused = true; }, (r) => { r.h.state.paused = false; }],
    ["a host that is away", "CONVERSATION_INACTIVE", (r) => { r.h.state.connected = false; }, (r) => { r.h.state.connected = true; }],
    ["an AI nobody can judge", "CONVERSATION_BUSY", (r) => r.beat("unknown", { takesPrompts: false }), (r) => r.beat("busy")],
  ])("[TC-PDCOORD-345] refused for %s it uses no number up: %s", async (_name, code, stop, over) => {
    const r = await rig("busy");
    await stop(r);
    await expect(r.send(TEXT, who, r.on, number)).rejects.toMatchObject({ code });
    await over(r);
    expect((await r.send(TEXT, who, r.on, number)).outgoing).toMatchObject({ text: TEXT, state: "waiting" });
  });

  it("[TC-PDCOORD-345] a message that could not be stored leaves its number free, and one whose number is taken is not stored", async () => {
    const r = await rig("busy");
    const { dispatches } = (r.on.dispatch as unknown as { repos: { dispatches: { manager: { transaction: (work: (manager: unknown) => Promise<void>) => Promise<void> } } } }).repos;
    const { manager } = dispatches;
    const transaction = manager.transaction;
    manager.transaction = (work) => transaction.call(manager, async (inside) => {
      await work(inside);
      throw new Error("the process ended before the commit");
    });
    await expect(r.send(TEXT, who, r.on, number)).rejects.toThrow("before the commit");
    manager.transaction = transaction;
    expect(await r.h.dispatchRows()).toEqual([]);
    await r.send(TEXT, who, r.on, number);
    expect(await r.h.dispatchRows()).toHaveLength(1);
  });
});

describe("[TC-PDCOORD-374] what the record proved belongs to one sending", () => {
  it("[TC-PDCOORD-374] a caller cannot hand the proof in, and a message that is back in its chat has none", () => {
    const request: DispatchRequest = { text: TEXT, submit: true, inlet: true, as: { scope: ORG }, conversationGuard: { id: "c" } };
    expect(inletKept("send", { ...request, recordedAs: "m1" }, "web")).not.toHaveProperty("recordedAs");
    const cleared = clearedRequest(request, "m1");
    expect(cleared.recordedAs).toBe("m1");
    expect(unclearedRequest(cleared)).not.toHaveProperty("recordedAs");
  });
});

describe("[TC-PDCOORD-346] only a person's message goes in as one", () => {
  it("[TC-PDCOORD-346] a note's wake and a workflow's step lose the mark, and so does what names no conversation", async () => {
    const request: DispatchRequest = { text: TEXT, submit: true, inlet: true, as: { scope: ORG }, conversationGuard: { id: "c" } };
    const kept = (via: string, more: Partial<DispatchRequest> = {}): boolean => inletKept("send", { ...request, ...more }, via as DispatchVia).inlet === true;
    expect(["web", "mcp", "note", "flow"].map((via) => kept(via))).toEqual([true, true, false, false]);
    expect([kept("web", { conversationGuard: { since: 1 } }), kept("web", { submit: false }), kept("web", { as: undefined })]).toEqual([false, false, false]);
    expect(inletKept("keys", request, "web").inlet).toBeUndefined();
    expect(["web", "flow"].map((via) => inletKept("send", { ...request, typed: true }, via as DispatchVia).typed)).toEqual([true, undefined]);
    expect(inletKept("send", request, "note").as).toBeUndefined();
  });

  it("[TC-PDCOORD-346] a note left for a session that takes prompts goes in by no path but the wake's own line", async () => {
    const r = await rig();
    await r.h.notes.send(ORG, A3, writer("w9"), "a private note");
    for (let beat = 0; beat < 14; beat += 1) await r.beat("idle");
    await r.h.drain();
    const frames = r.h.frames.flatMap((frame) => (frame.type === "dispatch" ? [frame.dispatch] : []));
    expect(frames).toHaveLength(1);
    expect(frames[0]).not.toHaveProperty("inlet");
    expect([r.h.handed, JSON.stringify(frames).includes("a private note")]).toEqual([[], false]);
  });
});

describe("[TC-PDCOORD-347] what stops typing stops this too, judged when it goes out", () => {
  it.each<[string, string, (r: Rig) => unknown]>([
    ["paused", "AUTOMATION_PAUSED", (r) => { r.h.state.paused = true; }],
    ["automated input off on the server", "AUTOMATION_DISABLED", (r) => { r.h.state.serverOn = false; }],
    ["automated input off in the session", "SESSION_AUTOMATION_OFF", (r) => r.on.dispatch.setEnabled(ORG, HOST_A, T3, false, person)],
    ["held by a run", "SESSION_LEASED", (r) => r.on.dispatch.lease(ORG, HOST_A, T3, person)],
    ["the writer lost their place", "CONVERSATION_ACCESS_LOST", (r) => { r.standing.is = false; }],
    ["the conversation was disconnected", "CONVERSATION_INACTIVE", (r) => r.on.chats.disconnect(who, r.id)],
    ["the CLI is in another conversation", "CONVERSATION_INACTIVE", (r) => r.beat("busy", { conversation: { id: "cli-2" } })],
  ])("[TC-PDCOORD-347] %s: %s", async (_name, code, stop) => {
    const r = await rig("busy");
    await r.send();
    await r.h.drain();
    await stop(r);
    await r.beat("idle");
    await r.h.drain();
    expect([texts(r), r.h.typed]).toEqual([[], []]);
    expect(await r.h.dispatchRows()).toMatchObject([{ status: "refused", code }]);
    const { outgoing } = await r.on.chats.detail(who, r.id);
    expect(outgoing).toMatchObject([{ state: "failed", code, text: TEXT }]);
  });

  it("[TC-PDCOORD-347] a pause refuses it at once, before anything is stored", async () => {
    const r = await rig("busy");
    r.h.state.paused = true;
    await expect(r.send()).rejects.toMatchObject({ code: "AUTOMATION_PAUSED" });
    expect(await r.h.dispatchRows()).toEqual([]);
  });
});

describe("an AI without a way in", () => {
  /** What an older agent, a CLI without hooks or one too old reports. */
  const none = { takesPrompts: undefined };
  const LIVE = `session:${HOST_A}/tmux/$3`;
  const sentences = (r: Rig): string[] => r.h.typed.map(({ text }) => text);
  const sent = (r: Rig) => r.h.frames.flatMap((frame) => (frame.type === "dispatch" ? [frame.dispatch] : []));
  const step = async (r: Rig, state: string, extra: Partial<MuxActivity> = {}): Promise<void> => {
    await r.beat(state, { ...none, ...extra });
    await r.h.drain();
  };

  it("[TC-PDCOORD-348] [TC-PDCOORD-366] idle, it is stored and answered at once too, then typed with no mark of another way", async () => {
    const r = await rig("idle", none);
    const { settled, outgoing } = await r.send();
    expect([settled, outgoing]).toEqual([false, expect.objectContaining({ text: TEXT, state: "waiting", mine: true })]);
    await r.h.drain();
    expect([sentences(r), texts(r), await states(r)]).toEqual([[TEXT], [], [["delivered", null]]]);
    expect(sent(r)).toHaveLength(1);
    expect(sent(r)[0]).toMatchObject({ text: TEXT, submit: true, expectedCliId: "cli-1" });
    for (const own of ["inlet", "typed", "as", "requestId"]) expect(sent(r)[0]).not.toHaveProperty(own);
    await r.prompted(TEXT);
    expect(await r.shown()).toEqual([]);
  });

  it("[TC-PDCOORD-366] the chat says that a message is taken, and the host's report stays what the agent said", async () => {
    const r = await rig("busy", none);
    const says = async (): Promise<unknown[]> => {
      const { lastHeartbeat } = await r.h.db.getRepository(Host).findOneByOrFail({ id: HOST_A });
      return [(await r.on.chats.detail(who, r.id)).conversation.takesPrompts, lastHeartbeat?.sessions[0]?.activity?.takesPrompts];
    };
    for (const state of ["busy", "waiting", "draft", "idle"]) {
      await r.beat(state, none);
      expect([state, ...await says()]).toEqual([state, true, undefined]);
    }
    await r.beat("unknown", none);
    expect(await says()).toEqual([false, undefined]);
    r.h.state.connected = false;
    await r.beat("idle", none);
    expect(await says()).toEqual([false, undefined]);
  });

  it.each<[string, string, Partial<MuxActivity>]>([
    ["it works", "busy", {}],
    ["it asks something", "waiting", { ask }],
    ["somebody has a half-written draft", "draft", {}],
  ])("[TC-PDCOORD-366] sent while %s: held, and typed once when that is over", async (_name, state, extra) => {
    const r = await rig(state, { ...none, ...extra });
    expect((await r.send()).outgoing).toMatchObject({ state: "waiting" });
    await r.h.drain();
    for (let beat = 0; beat < 3; beat += 1) await step(r, state, extra);
    await minute(r);
    expect([sent(r), await states(r)]).toEqual([[], [["waiting", "INLET_LATER"]]]);
    await step(r, "idle");
    expect([sentences(r), await states(r)]).toEqual([[TEXT], [["delivered", null]]]);
    await step(r, "busy");
    await step(r, "idle");
    await minute(r);
    expect(sent(r)).toHaveLength(1);
  });

  it("[TC-PDCOORD-366] a draft only the agent sees: nothing is typed, and it goes in once the box is empty", async () => {
    const r = await rig("idle", none);
    r.h.live.set(LIVE, "draft");
    await r.send();
    await r.h.drain();
    expect([sentences(r), await states(r)]).toEqual([[], [["waiting", "INLET_LATER"]]]);
    r.h.live.delete(LIVE);
    await minute(r);
    await minute(r);
    expect([sentences(r), await states(r)]).toEqual([[TEXT], [["delivered", null]]]);
  });

  it.each(["AGENT_BUSY", "SESSION_BUSY"])("[TC-PDCOORD-389] refused with %s it goes again after a second, however long it stood in line", async (code) => {
    for (const age of [0, 40_000, 10 * MINUTE]) {
      const r = await rig("busy", none);
      const id = idOf(await r.send());
      await r.h.drain();
      r.h.clock.now += age;
      r.h.typeSays.push({ code });
      r.h.wakeUps.splice(0);
      await step(r, "idle");
      expect([age, r.h.wakeUps.filter((wake) => wake.id === id && wake.delayMs > 0)]).toEqual([age, [{ id, delayMs: 1_000 }]]);
      // The harness runs the wake-up at once.
      expect([sentences(r), await states(r)]).toEqual([[TEXT], [["delivered", null]]]);
    }
  });

  it("[TC-PDCOORD-366] somebody scrolls back in tmux: it waits, is tried once a minute and not with every report, and goes in once", async () => {
    const r = await rig("idle", none);
    r.h.typeSays.push(...Array.from({ length: 3 }, () => ({ code: "TMUX_PANE_IN_MODE", state: "idle" })));
    await r.send();
    await r.h.drain();
    expect([sent(r).length, await states(r)]).toEqual([1, [["waiting", "INLET_LATER"]]]);
    for (let beat = 0; beat < 5; beat += 1) await step(r, "idle");
    expect(sent(r)).toHaveLength(1);
    // The report says the same all along, also when the scrolling is over.
    for (const tries of [2, 3]) {
      await minute(r);
      expect([sent(r).length, await states(r)]).toEqual([tries, [["waiting", "INLET_LATER"]]]);
    }
    await minute(r);
    expect([sentences(r), await states(r)]).toEqual([[TEXT], [["delivered", null]]]);
    await minute(r);
    expect(sent(r)).toHaveLength(4);
  });

  const GUARDS = ["TMUX_PANE_IN_MODE", "SEND_INPUT_CHANGED", "SEND_OUTPUT_CHANGED", "SEND_PASTE_IN_PROGRESS", "SEND_FOREGROUND_CHANGED", "SEND_FOREGROUND_UNKNOWN", "SESSION_INPUT_BUSY"];
  it.each<[string, string | undefined, string, string]>([
    ...GUARDS.map((code): [string, string, string, string] => [code, "idle", "waiting", "INLET_LATER"]),
    ["NOT_JUDGED", undefined, "waiting", "INLET_LATER"],
    // The same guards stand before the Enter: then the text is in the box, and typing it once more would double it.
    ...GUARDS.flatMap((code): [string, string | undefined, string, string][] => ["draft", "busy", undefined].map((seen) => [code, seen, "uncertain", code])),
    ["CONVERSATION_CHANGED", "draft", "uncertain", "CONVERSATION_CHANGED"],
    ["SEND_TIMEOUT", "idle", "uncertain", "SEND_TIMEOUT"],
    ["CONVERSATION_CHANGED", "idle", "failed", "CONVERSATION_CHANGED"],
    ["SESSION_NOT_FOUND", undefined, "failed", "CONVERSATION_INACTIVE"],
    ["SESSION_MAY_BE_ANOTHER", undefined, "failed", "CONVERSATION_INACTIVE"],
    ["SEND_MULTILINE_UNMARKED", "idle", "failed", "SEND_MULTILINE_UNMARKED"],
  ])("[TC-PDCOORD-366] the agent types nothing more and says %s, having seen %s: %s, %s", async (code, state, shown, says) => {
    const r = await rig("idle", none);
    r.h.typeSays.push({ code, ...(state ? { state } : {}) });
    await r.send();
    await r.h.drain();
    expect(await states(r)).toEqual([[shown, says]]);
    await minute(r);
    expect(sentences(r)).toEqual(shown === "waiting" ? [TEXT] : []);
  });

  it("[TC-PDCOORD-366] two messages go in one for each turn, also where a report is from before the first one's turn", async () => {
    const r = await rig("busy", none);
    await r.send("one");
    await r.send("two");
    await step(r, "idle");
    expect(sentences(r)).toEqual(["one"]);
    // The same rest as before: the agent sees no turn yet either, and would type.
    await step(r, "idle");
    r.on.queued.push((await r.shown())[1].id);
    await r.h.drain();
    expect([sentences(r), (await states(r))[1]]).toEqual([["one"], ["waiting", "INLET_LATER"]]);
    await step(r, "busy");
    expect(sentences(r)).toEqual(["one"]);
    await step(r, "idle");
    expect(sentences(r)).toEqual(["one", "two"]);
  });

  it("[TC-PDCOORD-366] a turn that no report showed holds the next one up for a moment only", async () => {
    const r = await rig("idle", none);
    await r.send("one");
    await r.h.drain();
    await r.send("two");
    await r.h.drain();
    expect(sentences(r)).toEqual(["one"]);
    for (let waited = 0; waited < RESTED_MS; waited += 5_000) await step(r, "idle");
    await minute(r);
    expect(sentences(r)).toEqual(["one", "two"]);
  });

  it("[TC-PDCOORD-366] taken back while it waits, it is never typed, and the next one goes", async () => {
    const r = await rig("busy", none);
    const first = idOf(await r.send("one"));
    await r.send("two");
    await expect(r.on.chats.removeOutgoing(other, r.id, first, "waiting")).rejects.toMatchObject({ code: "OUTGOING_NOT_YOURS" });
    await r.on.chats.removeOutgoing(who, r.id, first, "waiting");
    await step(r, "idle");
    await step(r, "busy");
    await step(r, "idle");
    expect(sentences(r)).toEqual(["two"]);
  });

  it.each<[string, string, (r: Rig) => unknown]>([
    ["the session ended", "CONVERSATION_INACTIVE", (r) => r.on.chats.noteHeartbeat(HOST_A, [], true)],
    ["another conversation is open", "CONVERSATION_INACTIVE", (r) => r.beat("busy", { ...none, conversation: { id: "cli-2" } })],
    ["a run holds the session", "SESSION_LEASED", (r) => r.on.dispatch.lease(ORG, HOST_A, T3, person)],
    ["the writer lost their place", "CONVERSATION_ACCESS_LOST", (r) => { r.standing.is = false; }],
    ["automated input is paused", "AUTOMATION_PAUSED", (r) => { r.h.state.paused = true; }],
  ])("[TC-PDCOORD-366] nothing is typed where meanwhile %s: %s", async (_name, code, change) => {
    const r = await rig("busy", none);
    await r.send();
    await r.h.drain();
    await change(r);
    await step(r, "idle");
    expect([sent(r), await states(r)]).toEqual([[], [["failed", code]]]);
  });

  it("[TC-PDCOORD-366] an hour is the longest it waits", async () => {
    const r = await rig("busy", none);
    await r.send();
    r.h.clock.now += HOUR;
    await minute(r);
    await step(r, "idle");
    expect([sent(r), await states(r)]).toEqual([[], [["failed", "QUEUE_EXPIRED"]]]);
  });

  it("[TC-PDCOORD-366] typed with an outcome nobody knows, it is never typed again, and the next one waits for the turn", async () => {
    for (const code of ["SUBMIT_UNCONFIRMED", "PASTE_UNCONFIRMED", null]) {
      const r = await rig("idle", none);
      await r.send("one");
      await hand(r);
      r.h.lost();
      if (code) await r.on.dispatch.settle(HOST_A, { commandId: sent(r)[0].commandId, code, message: "", lines: [] });
      else for (let round = 0; round < 3; round += 1) await minute(r);
      expect(await states(r)).toEqual([["uncertain", code ?? "AGENT_SILENT"]]);
      await r.send("two");
      await r.h.drain();
      expect(sentences(r)).toEqual([]);
      await step(r, "busy");
      for (let waited = 0; waited < RESTED_MS; waited += 5_000) await step(r, "busy");
      await step(r, "idle");
      await minute(r);
      expect([sentences(r), sent(r).map(({ text }) => text)]).toEqual([["two"], ["one", "two"]]);
    }
  });

  it("[TC-PDCOORD-366] a way in that opens meanwhile takes those that wait, and one that closes again is waited for", async () => {
    const r = await rig("busy", none);
    await r.send("one");
    await r.send("two");
    await r.beat("idle");
    await r.h.drain();
    expect([texts(r), sentences(r)]).toEqual([["one"], []]);
    await r.beat("busy");
    // The CLI takes nothing at the second one's turn, and then its way in is gone for a moment.
    r.h.inletSays.push("INLET_GONE");
    await r.beat("idle");
    await r.h.drain();
    await step(r, "busy");
    await step(r, "idle");
    expect([texts(r), sentences(r), (await states(r))[1]]).toEqual([["one"], [], ["waiting", "INLET_GONE"]]);
    await r.beat("idle");
    await r.h.drain();
    expect([texts(r), sentences(r)]).toEqual([["one", "two"], []]);
  });

  it("[TC-PDCOORD-366] another server process types what the first one stored, once, without waiting for a way in", async () => {
    const r = await rig("busy", none);
    await r.send();
    r.on.queued.splice(0);
    const next = r.server();
    await r.beat("idle", none, next);
    await r.h.drain(next);
    expect([sentences(r), await states(r)]).toEqual([[TEXT], [["delivered", null]]]);
    await minute(r, r.on);
    await minute(r, next);
    expect(sent(r)).toHaveLength(1);
  });

  it("[TC-PDCOORD-366] the same request twice is one message, idle or not", async () => {
    for (const state of ["idle", "busy"]) {
      const r = await rig(state, none);
      const requestId = randomUUID();
      await r.send(TEXT, who, r.on, requestId);
      await expect(r.send(TEXT, who, r.on, requestId)).rejects.toMatchObject({ code: "CONVERSATION_DUPLICATE", statusCode: 409 });
      await r.h.drain();
      await expect(r.send(TEXT, who, r.on, requestId)).rejects.toMatchObject({ code: "CONVERSATION_DUPLICATE" });
      expect(await r.h.dispatchRows()).toHaveLength(1);
    }
  });
});

describe("[TC-PDCOORD-344] a way in that is gone for good", () => {
  const without = { takesPrompts: false };
  /** Reports of the session without its way in, every ten seconds for so long. */
  async function gone(r: Rig, ms: number, state = "idle", extra: Partial<MuxActivity> = {}): Promise<void> {
    for (const until = r.h.clock.now + ms; r.h.clock.now < until;) {
      r.h.clock.now += 5_000;
      await r.beat(state, { ...without, ...extra });
      await r.h.drain();
    }
  }
  const sentences = (r: Rig): string[] => r.h.typed.map(({ text }) => text);

  it("[TC-PDCOORD-344] after half a minute the message is typed, once, in order, and as no prompt of the CLI's own way", async () => {
    const r = await rig("busy");
    await r.send("one");
    await r.send("two");
    await gone(r, WAY_IN_GONE_MS);
    expect([sentences(r), await states(r)]).toEqual([[], [["waiting", "INLET_GONE"], ["waiting", null]]]);
    await gone(r, 20_000);
    expect(sentences(r)).toEqual(["one"]);
    await gone(r, 20_000, "busy");
    await gone(r, 60_000);
    expect([sentences(r), texts(r)]).toEqual([["one", "two"], []]);
    const frames = r.h.frames.flatMap((frame) => (frame.type === "dispatch" ? [frame.dispatch] : []));
    // The second one is offered once while the AI works on the first, and nothing is typed then.
    expect(frames.some((frame) => "inlet" in frame)).toBe(false);
    expect((await r.h.dispatchRows()).map((row) => [row.status, row.request?.inlet, row.request?.typed])).toEqual([["done", true, true], ["done", true, true]]);
    await r.prompted("two");
    expect(await r.shown()).toMatchObject([{ text: "one", state: "delivered" }]);
  });

  it("[TC-PDCOORD-344] never while the AI works, asks or has a draft, and it waits where the agent finds it at something else", async () => {
    const r = await rig("busy");
    await r.send();
    await gone(r, WAY_IN_GONE_MS + 10_000, "busy");
    for (const [state, extra] of [["busy", {}], ["draft", {}], ["waiting", { ask }], ["idle", { ask }]] as const) await gone(r, 10_000, state, extra);
    expect([sentences(r), r.h.frames.filter(({ type }) => type === "dispatch")]).toEqual([[], []]);
    r.h.clock.now += 5_000;
    await r.beat("idle", without);
    // Somebody began to type since the report.
    r.h.live.set("session:" + HOST_A + "/tmux/$3", "draft");
    await r.h.drain();
    expect([sentences(r), await states(r)]).toEqual([[], [["waiting", "INLET_LATER"]]]);
    await r.beat("draft", without);
    await r.beat("idle", without);
    await r.h.drain();
    expect([sentences(r), await states(r)]).toEqual([[TEXT], [["delivered", null]]]);
  });

  it("[TC-PDCOORD-344] the half minute begins anew with each connection, and ends where the way in comes back", async () => {
    const r = await rig("busy");
    await r.send();
    await gone(r, WAY_IN_GONE_MS - 10_000);
    await r.on.chats.connectionChanged(HOST_A);
    await gone(r, WAY_IN_GONE_MS - 10_000);
    await r.beat("busy");
    await gone(r, WAY_IN_GONE_MS - 10_000);
    expect(sentences(r)).toEqual([]);
    await r.beat("idle");
    await r.h.drain();
    expect([sentences(r), texts(r), (await r.h.dispatchRows())[0].request?.typed]).toEqual([[], [TEXT], undefined]);
  });

  it("[TC-PDCOORD-344] an uncertain one is not typed", async () => {
    const r = await rig();
    r.h.inletSays.push("INLET_UNSURE");
    await r.send();
    await r.h.drain();
    await gone(r, 2 * WAY_IN_GONE_MS);
    expect([sentences(r), await states(r)]).toEqual([[], [["uncertain", "INLET_UNSURE"]]]);
  });
});

describe("[TC-PDCOORD-406] [TC-PDCOORD-407] written before the first report of an agent that came back", () => {
  const sentences = (r: Rig): string[] => r.h.typed.map(({ text }) => text);
  /** The agent's socket is new, and what the host last reported is from before it. */
  async function back(r: Rig): Promise<void> {
    r.h.clock.now += 1_000;
    r.link.since = r.h.clock.now;
    await r.on.chats.connectionChanged(HOST_A);
  }
  const NATIVE = [["codex", "native"], ["opencode", "native"]] as const;
  const OTHERS = [["claude", "native"], ["claude", "tmux"], ["codex", "tmux"], ["opencode", "tmux"]] as const;

  it("[TC-PDCOORD-406] the first report without a way in has it typed at once, and once", async () => {
    for (const [profile, backend] of NATIVE) {
      const r = await rig("idle", { profile }, backend);
      await back(r);
      await r.send();
      await r.h.drain();
      expect([sentences(r), await states(r)]).toEqual([[], [["waiting", "HOST_OFFLINE"]]]);
      await r.beat("idle", { profile, takesPrompts: false });
      await r.h.drain();
      expect([profile, sentences(r), texts(r), await states(r)]).toEqual([profile, [TEXT], [], [["delivered", null]]]);
      for (let more = 0; more < 10; more += 1) {
        await r.beat("idle", { profile, takesPrompts: more % 2 === 0 });
        await r.h.drain();
      }
      expect([sentences(r), texts(r)]).toEqual([[TEXT], []]);
    }
  });

  it("[TC-PDCOORD-406] a way in that the first report has takes it", async () => {
    for (const [profile, backend] of NATIVE) {
      const r = await rig("idle", { profile }, backend);
      await back(r);
      await r.send();
      await r.beat("idle", { profile });
      await r.h.drain();
      expect([sentences(r), texts(r), (await r.h.dispatchRows())[0].request?.typed]).toEqual([[], [TEXT], false]);
    }
  });

  it("[TC-PDCOORD-407] in order, one for one turn, and not into an AI that works or has a draft", async () => {
    const profile = "codex";
    const r = await rig("idle", { profile }, "native");
    await back(r);
    await r.send("one");
    await r.send("two");
    for (const state of ["busy", "draft"]) {
      await r.beat(state, { profile, takesPrompts: false });
      await r.h.drain();
    }
    expect(sentences(r)).toEqual([]);
    await r.beat("idle", { profile, takesPrompts: false });
    await r.h.drain();
    expect(sentences(r)).toEqual(["one"]);
    await r.beat("busy", { profile, takesPrompts: false });
    await r.h.drain();
    expect(sentences(r)).toEqual(["one"]);
    r.h.live.clear();
    await r.beat("idle", { profile, takesPrompts: false });
    await r.h.drain();
    expect([sentences(r), texts(r)]).toEqual([["one", "two"], []]);
  });

  it("[TC-PDCOORD-407] behind one handed over before the agent went, it waits for the end of that turn", async () => {
    const profile = "codex";
    const r = await rig("idle", { profile }, "native");
    await r.send("one");
    await r.h.drain();
    expect(texts(r)).toEqual(["one"]);
    await r.prompted("one");
    await back(r);
    await r.send("two");
    // What the agent that came back sees is from before the turn of the first one.
    r.h.live.clear();
    await r.beat("idle", { profile, takesPrompts: false });
    await r.h.drain();
    expect(sentences(r)).toEqual([]);
    await r.beat("busy", { profile, takesPrompts: false });
    await r.answered("done");
    await r.beat("idle", { profile, takesPrompts: false });
    await r.h.drain();
    expect([sentences(r), texts(r)]).toEqual([["two"], ["one"]]);
  });

  it("[TC-PDCOORD-407] Claude Code, a tmux session and a way that closes after a report wait for it to come back", async () => {
    for (const [profile, backend, before] of [...OTHERS.map((each) => [...each, true] as const), ...NATIVE.map((each) => [...each, false] as const)]) {
      const r = await rig("idle", { profile }, backend);
      await back(r);
      if (!before) await r.beat("busy", { profile });
      await r.send();
      for (let spent = 0; spent < WAY_IN_GONE_MS - 10_000; spent += 5_000) {
        await r.beat("idle", { profile, takesPrompts: false });
        await r.h.drain();
      }
      expect([profile, backend, sentences(r), await states(r)]).toEqual([profile, backend, [], [["waiting", "INLET_GONE"]]]);
      await r.beat("idle", { profile });
      await r.h.drain();
      expect([sentences(r), texts(r)]).toEqual([[], [TEXT]]);
    }
  });
});

describe("[TC-PDCOORD-347] into the conversation it was written for", () => {
  it("[TC-PDCOORD-347] the agent is told the conversation the chat has at the hand-over, and gives the message to no other", async () => {
    for (const now of ["cli-1", "cli-2"]) {
      // The chat does not know it when the message is written: the CLI had said nothing yet.
      const r = await rig("busy", { conversation: undefined });
      await r.send();
      expect((await r.h.dispatchRows())[0].request).not.toHaveProperty("expectedCliId");
      await r.prompted("the first words");
      await r.beat("idle", { conversation: undefined });
      r.h.talking.set(`session:${HOST_A}/tmux/$3`, now);
      await r.h.drain();
      expect(r.h.frames.flatMap((frame) => (frame.type === "dispatch" ? [frame.dispatch.expectedCliId] : []))).toEqual(["cli-1"]);
      expect([texts(r), await states(r)]).toEqual(now === "cli-1" ? [[TEXT], [["delivered", null]]] : [[], [["failed", "CONVERSATION_CHANGED"]]]);
    }
  });
});

describe("[TC-PDCOORD-344] one message beside the others", () => {
  it("[TC-PDCOORD-344] a later one does not overtake one that comes back unsent while it is judged", async () => {
    const r = await rig("busy");
    await r.send("one");
    const two = idOf(await r.send("two"));
    r.on.queued.splice(0);
    await r.beat("idle");
    await hand(r);
    r.h.inletSays.push("INLET_LATER");
    const { outgoing } = r.on;
    const look = outgoing.look.bind(outgoing);
    let first = true;
    outgoing.look = async (row) => {
      const looked = await look(row);
      if (first) {
        first = false;
        await r.h.drain();
      }
      return looked;
    };
    await r.on.dispatch.run({ id: two });
    await r.h.drain();
    expect(texts(r)).toEqual(["one"]);
    await r.beat("busy");
    await r.beat("idle");
    await r.h.drain();
    expect(texts(r)).toEqual(["one", "two"]);
  });

  it("[TC-PDCOORD-344] a person's ended messages go for their own new one alone, and not for one that is refused", async () => {
    const r = await rig("busy");
    for (let n = 0; n < OUTGOING_WAITING_MAX; n += 1) await r.send(`${n}`);
    r.h.clock.now += HOUR;
    await minute(r);
    await r.beat("busy");
    await r.send("mine");
    r.h.clock.now += HOUR;
    await minute(r);
    const left = async (): Promise<string[]> => (await r.shown()).map(({ text }) => text);
    const kept = [...Array.from({ length: OUTGOING_WAITING_MAX }, (_, n) => `${n}`), "mine"];
    expect(await left()).toEqual(kept);
    await r.beat("busy");
    await r.send("theirs", other);
    expect(await left()).toEqual([...kept, "theirs"]);
    r.h.state.paused = true;
    await expect(r.send("refused")).rejects.toMatchObject({ code: "AUTOMATION_PAUSED" });
    expect(await left()).toEqual([...kept, "theirs"]);
    r.h.state.paused = false;
    await r.send("next");
    expect(await left()).toEqual([...kept.slice(1), "theirs", "next"]);
  });

  it("[TC-PDCOORD-344] ended by a server that does not know such messages, it is shown as not delivered, without its words", async () => {
    const r = await rig("busy");
    const id = idOf(await r.send());
    const [row] = await r.h.dispatchRows();
    const { text: _text, ...rest } = row.request ?? {};
    // As that server ends any row.
    await r.h.db.getRepository(SessionDispatch).update({ id }, { status: "expired", code: "QUEUE_EXPIRED", finishedAt: new Date(r.h.clock.now), request: rest });
    expect(await r.shown()).toMatchObject([{ id, state: "failed", code: "QUEUE_EXPIRED", text: "" }]);
    expect(await undelivered(r)).toBe(1);
    await r.on.chats.removeOutgoing(who, r.id, id);
    expect([await r.shown(), await undelivered(r)]).toEqual([[], undefined]);
  });

  it("[TC-PDCOORD-344] one that failed is kept no longer than the organization keeps its chats", async () => {
    const r = await rig("busy");
    await r.send();
    const written = r.h.clock.now;
    await r.h.db.getRepository(ConversationRetention).insert({ organizationId: ORG, days: 1 });
    r.h.clock.now += HOUR;
    await minute(r);
    // A failed one is shown for a day after its end, which is an hour later.
    r.h.clock.now = written + ENDED_SHOWN_MS - 1;
    expect([(await r.shown()).length, await undelivered(r)]).toEqual([1, 1]);
    r.h.clock.now = written + ENDED_SHOWN_MS;
    expect([(await r.shown()).length, await undelivered(r)]).toEqual([0, undefined]);
    await sweepConversations(r.h.db, r.h.clock.now, () => undefined);
    expect((await r.h.dispatchRows())[0].request?.text).toBeUndefined();
  });

  it("[TC-PDCOORD-344] a host with nothing waiting is not asked about with every report, and a message stored meanwhile is not missed", async () => {
    const r = await rig("busy");
    const rows = r.h.db.getRepository(SessionDispatch);
    const find = rows.find.bind(rows);
    let reads = 0;
    let meanwhile: (() => Promise<unknown>) | null = null;
    rows.find = async (options) => {
      const found = await find(options);
      const where = options?.where;
      if (where && !Array.isArray(where) && where.request === INLET_ROW && where.hostId) {
        reads += 1;
        const run = meanwhile;
        meanwhile = null;
        await run?.();
      }
      return found;
    };
    const turns = async (count: number): Promise<void> => {
      for (let turn = 0; turn < count; turn += 1) for (const state of ["busy", "idle"]) await r.beat(state);
    };
    // Stored after the read saw nothing.
    meanwhile = () => r.send();
    await turns(1);
    r.on.queued.splice(0);
    await turns(1);
    await r.h.drain();
    expect([reads, texts(r)]).toEqual([2, [TEXT]]);
    await turns(5);
    expect(reads).toBe(3);
    await r.send("another");
    r.on.queued.splice(0);
    await turns(1);
    await r.h.drain();
    expect([reads, texts(r)]).toEqual([4, [TEXT, "another"]]);
  });
});

describe("[TC-PDCOORD-374] a turn that is over within the second", () => {
  const none = { takesPrompts: undefined };
  const LIVE = `session:${HOST_A}/tmux/$3`;
  const typed = (r: Rig): string[] => r.h.typed.map(({ text }) => text);
  /** The same rest reported again: nothing in it differs from the report before the turn. */
  const same = async (r: Rig, extra: Partial<MuxActivity> = none): Promise<void> => {
    await r.beat("idle", extra);
    await r.h.drain();
  };
  /** "one" is typed, "two" waits behind it, and the CLI is back at its empty box: all in the second the reported rest began in. */
  const quick = async (extra: Partial<MuxActivity> = none): Promise<Rig> => {
    const r = await rig("idle", extra);
    await r.send("one");
    await r.h.drain();
    await r.send("two");
    await r.h.drain();
    r.h.live.delete(LIVE);
    expect(typed(r)).toEqual(["one"]);
    return r;
  };
  /** The time alone, as for a turn nothing shows the end of. */
  const heldUntilRested = async (r: Rig, before: string[], next: string): Promise<void> => {
    const { finishedAt } = await r.h.db.getRepository(SessionDispatch).findOneOrFail({ where: { status: "done" }, order: { sentAt: "DESC" } });
    const rested = (finishedAt?.getTime() ?? 0) + RESTED_MS;
    while (r.h.clock.now + 5_000 < rested) {
      await same(r);
      expect(typed(r)).toEqual(before);
    }
    await same(r);
    expect(typed(r)).toEqual([...before, next]);
  };

  it("[TC-PDCOORD-374] the next message goes in when the record has the answer, with no report and no sweep, and once", async () => {
    const r = await quick();
    const at = r.h.clock.now;
    await r.prompted("one");
    await r.h.drain();
    expect(typed(r)).toEqual(["one"]);
    await r.answered("done");
    await r.h.drain();
    expect([typed(r), r.h.clock.now - at]).toEqual([["one", "two"], 0]);
    await r.send("three");
    r.h.live.delete(LIVE);
    await same(r);
    expect(typed(r)).toEqual(["one", "two"]);
    await r.prompted("two");
    await r.answered("done too");
    await r.h.drain();
    expect(typed(r)).toEqual(["one", "two", "three"]);
  });

  it("[TC-PDCOORD-374] the answer came before the agent said that it typed: the next goes in after that", async () => {
    const r = await rig("idle", none);
    await r.send("one");
    await r.send("two");
    await hand(r);
    await r.prompted("one");
    await r.answered("done");
    await hand(r);
    expect(typed(r)).toEqual([]);
    await r.h.drain();
    r.h.live.delete(LIVE);
    await same(r);
    expect(typed(r)).toEqual(["one", "two"]);
  });

  it("[TC-PDCOORD-374] the agent still sees it work: nothing is typed, and the next report tries again though it says the same", async () => {
    const r = await quick();
    r.h.live.set(LIVE, "busy");
    await r.prompted("one");
    await r.answered("done");
    await r.h.drain();
    expect([typed(r), await states(r)]).toEqual([["one"], [["waiting", "INLET_LATER"]]]);
    await same(r);
    expect(typed(r)).toEqual(["one", "two"]);
  });

  it("[TC-PDCOORD-374] a turn that goes on after an answer keeps the next one back until it is reported idle", async () => {
    const r = await quick();
    await r.beat("busy", none);
    await r.prompted("one");
    expect([await r.answered("part one", "turn-1"), await r.answered("part two", "turn-1")]).toEqual([true, false]);
    await r.h.drain();
    await minute(r);
    expect([typed(r), r.h.frames.filter(({ type }) => type === "dispatch")]).toEqual([["one"], [expect.anything()]]);
    await same(r);
    expect(typed(r)).toEqual(["one", "two"]);
  });

  it("[TC-PDCOORD-374] an answer to an earlier turn, recorded late, says nothing about this one", async () => {
    const r = await rig("busy", none);
    await r.send("one");
    await r.send("two");
    await r.send("three");
    await same(r);
    await r.beat("busy", none);
    await same(r);
    expect(typed(r)).toEqual(["one", "two"]);
    r.h.live.delete(LIVE);
    await r.prompted("one");
    await r.answered("done with one");
    await same(r);
    await r.prompted("two");
    await same(r);
    expect(typed(r)).toEqual(["one", "two"]);
    await r.answered("done with two");
    await r.h.drain();
    expect(typed(r)).toEqual(["one", "two", "three"]);
  });

  it.each([["still in the list", false], ["cleared by its writer", true]])("[TC-PDCOORD-374] nor where both prompts have the same words, the first one %s", async (_name, cleared) => {
    const r = await rig("busy", none);
    const first = idOf(await r.send("go on"));
    await r.send("go on");
    await r.send("three");
    await same(r);
    await r.beat("busy", none);
    await same(r);
    expect(typed(r)).toEqual(["go on", "go on"]);
    r.h.live.delete(LIVE);
    if (cleared) await r.on.chats.removeOutgoing(who, r.id, first);
    await r.prompted("go on");
    await r.answered("done with the first");
    await r.h.drain();
    await heldUntilRested(r, ["go on", "go on"], "three");
  });

  it("[TC-PDCOORD-374] a person's prompt behind the answer began another turn, which has to end too", async () => {
    const r = await quick();
    await r.prompted("one");
    r.h.live.set(LIVE, "busy");
    await r.answered("done");
    await r.h.drain();
    await r.prompted("a person's own");
    await same(r);
    expect(typed(r)).toEqual(["one"]);
    await r.answered("done with that");
    await r.h.drain();
    expect(typed(r)).toEqual(["one", "two"]);
  });

  it("[TC-PDCOORD-374] with no answer, as after an interrupt, the time alone decides", async () => {
    const r = await quick();
    await r.prompted("one");
    await r.h.drain();
    await heldUntilRested(r, ["one"], "two");
  });

  it("[TC-PDCOORD-374] an answer whose prompt the record missed proves nothing", async () => {
    const r = await quick();
    await r.answered("done with something");
    await r.h.drain();
    await heldUntilRested(r, ["one"], "two");
  });

  it("[TC-PDCOORD-374] OpenCode's messages come in no sure order, so there the time decides", async () => {
    const extra = { ...none, profile: "opencode", program: "opencode" };
    const r = await quick(extra);
    await r.prompted("one");
    expect(await r.answered("done")).toBe(true);
    await r.h.drain();
    await same(r, extra);
    expect(typed(r)).toEqual(["one"]);
  });

  it("[TC-PDCOORD-374] a chat connected anew takes no answer for the prompt of the one before", async () => {
    const r = await quick();
    await r.prompted("one");
    await r.on.chats.disconnect(who, r.id);
    ({ id: r.id } = await r.on.chats.connect(who, { hostId: HOST_A, backend: "tmux", sessionKey: "$3", provider: "claude" }));
    await r.send("three");
    await r.answered("done");
    await r.h.drain();
    await heldUntilRested(r, ["one"], "three");
  });

  it("[TC-PDCOORD-374] another server process, or this one after a restart, goes by the same record", async () => {
    const r = await quick();
    await r.prompted("one");
    const next = r.server();
    await r.answered("done", "turn-1", next);
    expect(r.on.queued).toEqual([]);
    await r.h.drain(next);
    expect(typed(r)).toEqual(["one", "two"]);
  });

  it("[TC-PDCOORD-374] the answer alone was stored before a restart: the first report after it is enough", async () => {
    const r = await quick();
    await r.prompted("one");
    await r.answered("done");
    r.on.queued.splice(0);
    const next = r.server();
    await r.beat("idle", none, next);
    await r.h.drain(next);
    expect(typed(r)).toEqual(["one", "two"]);
  });

  it("[TC-PDCOORD-374] an answer wakes nothing in a session that takes prompts by its own way", async () => {
    const r = await rig("busy");
    await r.send();
    await r.h.drain();
    await r.beat("idle");
    r.on.queued.splice(0);
    await r.answered("done");
    expect(r.on.queued).toEqual([]);
  });
});

describe("[TC-PDCOORD-382] a message of a chat whose session went on to another conversation", () => {
  const moved = { conversation: { id: "cli-2" } };
  /** Sent and confirmed by the agent; the record has none of it, as after `/new` in the terminal before the host said so. */
  async function delivered(by: "prompt" | "keys" = "prompt"): Promise<Rig> {
    const r = await rig("idle", by === "keys" ? { takesPrompts: false } : {});
    await r.send();
    await r.h.drain();
    expect(await states(r)).toEqual([["delivered", null]]);
    return r;
  }

  it("[TC-PDCOORD-382] says once the chat has ended that it may have gone there, also when it was typed", async () => {
    for (const by of ["prompt", "keys"] as const) {
      const r = await delivered(by);
      await r.beat("idle", { ...moved, takesPrompts: by === "prompt" });
      expect((await r.on.chats.detail(who, r.id)).conversation.state).toBe("ended");
      expect(await states(r)).toEqual([["delivered", "CONVERSATION_MOVED"]]);
    }
  });

  it("[TC-PDCOORD-382] says nothing where the chat ended and the session is in the same conversation", async () => {
    const r = await delivered();
    await r.on.chats.disconnect(who, r.id);
    await r.beat("idle");
    expect(await states(r)).toEqual([["delivered", null]]);
  });

  it("[TC-PDCOORD-382] says nothing where the record got an answer after the message was handed over: only its report was missed", async () => {
    const r = await delivered();
    r.h.clock.now += 1_000;
    expect(await r.answered("done")).toBe(true);
    await r.beat("idle", moved);
    expect(await states(r)).toEqual([["delivered", null]]);
  });
});
