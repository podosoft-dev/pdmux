import { describe, expect, it } from "vitest";
import { SessionThread } from "./session-thread.svelte";
import { at, HOST_A, note, session } from "./testing";
import type { NotePage, SessionNote } from "./types";

const FIRST = session("deploy", { sessionKey: "$5" });
const API = session("api");
const REF = { hostId: HOST_A, backend: "tmux" as const, tmuxId: "$5" };
const tmux = (tmuxId: string) => ({ backend: "tmux" as const, tmuxId });
const native = (sessionId: string) => ({ backend: "native" as const, sessionId });

/**
 * The route as `GET /notes/session` answers it: one id, its sessions one after another. `now` is the
 * server's minute; `at` names the session that had the id then, `endedAt` the one that ended then.
 */
function route(first: SessionNote[]) {
  const state = { now: 10, sessions: [{ end: null as number | null, notes: first }], asked: [] as { at?: string; endedAt?: string }[] };
  const read = async (ref: { at?: string; endedAt?: string }): Promise<NotePage> => {
    state.asked.push({ ...(ref.at ? { at: ref.at } : {}), ...(ref.endedAt ? { endedAt: ref.endedAt } : {}) });
    const kept = state.sessions.filter((one) => one.end === null || one.notes.length > 0);
    const found = ref.endedAt
      ? kept.find((one) => one.end !== null && at(one.end) === ref.endedAt)
      : (kept.find((one) => one.end !== null && ref.at !== undefined && at(one.end) >= ref.at) ?? kept.find((one) => one.end === null));
    return { notes: [...(found?.notes ?? [])].reverse(), next: null, retentionDays: 30, asOf: at(state.now), endedAt: found?.end == null ? null : at(found.end) };
  };
  const end = (minute: number): void => {
    state.now = minute;
    state.sessions.at(-1)!.end = minute;
  };
  const start = (notes: SessionNote[]): void => void state.sessions.push({ end: null, notes });
  return { state, read, end, start };
}
const texts = (opened: SessionThread): string[] => opened.thread.notes.map((one) => one.id);

describe("the notes of the session a person opened", () => {
  it("[TC-PDCOORD-144] stay when it ends, and the next session with its number adds none, then or after it ended too", async () => {
    const server = route([note("1", API, FIRST, { createdAt: at(1) }), note("2", FIRST, API, { createdAt: at(2), direction: "sent" })]);
    const opened = new SessionThread(REF, server.read);
    await opened.refresh();
    expect([texts(opened), opened.ended]).toEqual([["1", "2"], false]);
    server.end(20);
    server.start([note("3", API, session("next", { sessionKey: "$5" }), { createdAt: at(21) })]);
    await opened.refresh();
    expect([texts(opened), opened.ended]).toEqual([["1", "2"], true]);
    server.end(30);
    // The first one's notes are past their retention: what is left under the number is not this session's.
    server.state.sessions[0]!.notes = [];
    await opened.refresh();
    expect([texts(opened), opened.ended]).toEqual([[], true]);
    expect(server.state.asked).toEqual([{}, { at: at(10) }, { endedAt: at(20) }]);
  });

  it("[TC-PDCOORD-182] a notice of then opens the session of then, also when another has its number now", async () => {
    const server = route([note("1", API, FIRST, { createdAt: at(1) })]);
    server.end(20);
    server.start([note("3", API, session("next", { sessionKey: "$5" }), { createdAt: at(21) })]);
    server.state.now = 25;
    const opened = new SessionThread(REF, server.read, at(5));
    await opened.refresh();
    expect([texts(opened), opened.ended]).toEqual([["1"], true]);
    expect(server.state.asked).toEqual([{ at: at(5) }]);
  });

  it("[TC-PDCOORD-144] a session without notes has ended when its host's report lists it no more, and takes nothing of the next one", async () => {
    const server = route([]);
    const opened = new SessionThread(REF, server.read);
    await opened.refresh();
    opened.reported([tmux("$5"), tmux("$4")]);
    expect(opened.ended).toBe(false);
    opened.reported([tmux("$4")]);
    expect(opened.ended).toBe(true);
    server.start([note("3", API, session("next", { sessionKey: "$5" }))]);
    server.state.sessions.shift();
    opened.reported([tmux("$5"), tmux("$4")]);
    await opened.refresh();
    expect([texts(opened), opened.ended]).toEqual([[], true]);
  });

  it("[TC-PDCOORD-144] a report that comes before the server marked the notes keeps them, and the mark is followed", async () => {
    const server = route([note("1", API, FIRST, { createdAt: at(1) })]);
    const opened = new SessionThread(REF, server.read);
    await opened.refresh();
    opened.reported([tmux("$5")]);
    opened.reported([]);
    await opened.refresh();
    expect([texts(opened), opened.ended]).toEqual([["1"], true]);
    server.end(20);
    server.state.sessions[0]!.notes = [note("1", API, { ...FIRST, ended: true, endedAt: at(20) }, { createdAt: at(1), deliverable: false })];
    await opened.refresh();
    expect(opened.thread.notes.map((one) => one.deliverable)).toEqual([false]);
  });

  it("[TC-PDCOORD-324] runs on when the same session is reported again, also after the server closed its notes by the report without it", async () => {
    const server = route([note("1", API, FIRST, { createdAt: at(1) })]);
    const opened = new SessionThread(REF, server.read);
    const born = (createdAt?: number) => [{ ...tmux("$5"), ...(createdAt ? { createdAt } : {}) }];
    await opened.refresh();
    opened.reported(born(100));
    opened.reported([]);
    server.end(20);
    await opened.refresh();
    expect([opened.ended, opened.endedMoment]).toEqual([true, at(20)]);
    server.start([note("2", API, FIRST, { createdAt: at(21) })]);
    // An answer that was asked for before it was back says nothing of it any more.
    const late = opened.refresh();
    opened.reported(born(100));
    await late;
    expect([opened.ended, opened.endedMoment]).toEqual([false, null]);
    await opened.refresh();
    expect([texts(opened), opened.ended]).toEqual([["2"], false]);
    // Another session, or one that says nothing of when it was created, is none that is back.
    for (const other of [born(200), born()]) {
      const next = new SessionThread(REF, route([]).read);
      for (const report of [born(100), [], other]) next.reported(report);
      expect(next.ended).toBe(true);
    }
  });

  it("[TC-PDCOORD-324] a native session is back by its id alone", () => {
    const opened = new SessionThread({ hostId: HOST_A, backend: "native", sessionId: "n1" }, route([]).read);
    for (const report of [[native("n1"), native("n2")], [native("n2")]]) opened.reported(report);
    expect(opened.ended).toBe(true);
    opened.reported([native("n1"), native("n2")]);
    expect(opened.ended).toBe(false);
  });

  it("[TC-PDCOORD-144] only a report that could name it says it ended, and only after one did", async () => {
    const opened = new SessionThread({ hostId: HOST_A, backend: "native", sessionId: "n1" }, route([]).read);
    const all = Array.from({ length: 256 }, (_, n) => native(`other-${n}`));
    // Newer than the report; then no report, no word of native sessions, and a list that was cut.
    for (const sessions of [[native("n2")], [native("n1")], undefined, [tmux("$5")], all]) {
      opened.reported(sessions);
      expect(opened.ended).toBe(false);
    }
    opened.reported([native("n2")]);
    expect(opened.ended).toBe(true);
  });
});
