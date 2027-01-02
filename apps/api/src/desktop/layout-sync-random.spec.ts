import { afterEach, describe, expect, it, mock, spyOn } from "bun:test";
import { nextSlotId, type GridCell } from "@pdmux/core";
import { DesktopRecord } from "./desktop-record.entity";
import { payloadOf, World, type Computer } from "./testing/signed-out-harness";

/**
 * The synchronization of layouts in any order of what people do: two people, two computers of the first one (the
 * second person signs in on one of them too), and the web edition, in an organization whose hosts they may not manage.
 *
 * Each step is taken from a seed, which a failure names with its steps. More of them, or one again:
 *   LAYOUT_SYNC_SEEDS=1000-1400 bun test src/desktop/layout-sync-random.spec.ts
 */
const [FIRST, LAST] = (process.env.LAYOUT_SYNC_SEEDS ?? "1-24").split("-").map(Number) as [number, number?];
const PHASES = 3, STEPS = 9;
const B = "org-b";
const PEOPLE = ["remote", "second"] as const;
type Person = (typeof PEOPLE)[number];
/** Who signs in on which computer. */
const USERS: Person[][] = [["remote", "second"], ["remote"]];
type Slot = Record<string, unknown> & { id: string; hostId: string; label: string };
/** `box`: a host of the server. A number: that computer's own. */
type On = "box" | 0 | 1;
/** A pane by the name it was opened under, which no step changes. */
interface Pane { owner: Person | null; on: On; open: boolean; slot: Slot; byName: boolean; touched: Set<string> }

let world: World | undefined;
let parked: Computer[] = [];
afterEach(async () => { await end(); });
async function end(): Promise<void> {
  const [first, ...rest] = parked;
  if (world && first) {
    for (const other of rest) { world.use(other); world.stop(); await other.data.destroy(); }
    world.use(first);
  }
  parked = [];
  await world?.close(); world = undefined; mock.restore();
}

async function run(seed: number, steps: string[]): Promise<void> {
  let state = seed * 2_654_435_761 >>> 0;
  const random = (below: number): number => { state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0; return Math.floor((state / 2 ** 32) * below); };
  const one = <T>(from: readonly T[]): T | undefined => from[random(from.length)];

  const w = world = await World.open();
  // Every synchronization is a step: no timer starts one.
  spyOn(globalThis, "setInterval").mockImplementation((() => 0) as never);
  const { server } = w;
  const service = server.router.service;
  w.organizations = [{ id: B, name: "B" }]; w.manager = false;
  server.session.session.activeOrganizationId = B;
  const box = (await server.hosts.create(B, { label: "box-b" })).id;
  const panes = new Map<string, Pane>();
  const signedIn: Array<Person | null> = [null, null];
  const connected = [false, false];
  let made = 0, here: 0 | 1 = 0;
  parked = [w.computer]; parked.push(await w.addComputer());

  const go = (to: 0 | 1): void => {
    parked[here] = w.computer; here = to; w.use(parked[to]!);
    const who = signedIn[to];
    if (who) server.session.user.id = who;
    server.session.user.role = "user";
  };
  const keyOf = async (on: On): Promise<string> => {
    if (on === "box") return `host:server:${box}`;
    const from = on === here ? w.computer : parked[on]!;
    return `host:${(await from.desktop.router.client!.access("local")).deviceId}:${from.local}`;
  };
  const sharedRow = async (on: 0 | 1): Promise<string | null> => {
    const key = await keyOf(on), live = (await server.hosts.list(B)).map((host) => host.id);
    return (await service.bindings(server.session)).find((row) => row.key === key && row.hostId && live.includes(row.hostId))?.hostId ?? null;
  };
  /** The id a screen has for a host: on this computer, or on the web. */
  const idHere = async (on: On): Promise<string | null> => {
    if (on === here) return w.local;
    const { connection } = await w.desktop.router.client!.access("local");
    const rows = await w.desktopData.getRepository(DesktopRecord).findBy({ key: await keyOf(on), connectionKey: connection });
    const shown = (await w.desktop.hosts.list(w.desktop.scope)).map((host) => host.id);
    return rows.find((row) => row.hostId && shown.includes(row.hostId))?.hostId ?? null;
  };
  const idOnWeb = async (on: On): Promise<string | null> => (on === "box" ? box : sharedRow(on));

  const open = async (place: string, owner: Person | null, slots: GridCell[], idOf: (on: On) => Promise<string | null>): Promise<Slot | null> => {
    const on = one(owner ? ["box", 0, 1] as const : [here])!;
    const hostId = await idOf(on);
    if (!hostId) return null;
    const label = `${owner ?? "out"}-${made += 1}`, kind = random(3);
    const slot = { id: nextSlotId(slots), hostId, label, ...(kind === 0 ? { kind: "shell", session: null, born: made.toString(16).padStart(16, "0") }
      : { kind: "attach", session: label, ...(kind === 1 ? { sessionId: `id-${label}` } : {}) }) } as unknown as Slot;
    panes.set(label, { owner, on, open: true, slot, byName: kind === 2, touched: new Set() });
    steps.push(`${place}: open ${label} (${["shell", "session id", "name"][kind]}) on ${on} as ${slot.id}`);
    return slot;
  };
  /** One edit of a grid, as a screen makes it; false when there is nothing to do. */
  const edit = async (place: string, owner: Person | null, slots: Array<Slot | null>, idOf: (on: On) => Promise<string | null>): Promise<boolean> => {
    const put = (slot: Slot): true => { const hole = slots.indexOf(null); if (hole < 0 || random(2)) slots.push(slot); else slots[hole] = slot; return true; };
    const alone = (pane: Pane): boolean => [...pane.touched].every((other) => other === place);
    const at = random(Math.max(1, slots.length)), slot = slots[at];
    // The signed-out layouts started as a copy of an account's: what is done to that copy is not done to the account.
    const known = slot ? panes.get(slot.label) : undefined, pane = known?.owner === owner ? known : undefined;
    switch (random(6)) {
      case 0: case 1: { const added = await open(place, owner, slots as unknown as GridCell[], idOf); return added !== null && put(added); }
      case 2: {
        // ⚠ A pane known by its session's name only is another pane once it is renamed, by design (`rebaseLayout`):
        // two places at once may not rename or close it here.
        if (!slot || !pane || (pane.byName && !alone(pane))) return false;
        slots[at] = null; pane.open = false; pane.slot = slot; pane.touched.add(place);
        steps.push(`${place}: close ${slot.label}`); return true;
      }
      case 3: {
        if (!slot?.session || !pane || (pane.byName && !alone(pane))) return false;
        slots[at] = { ...slot, session: `${slot.label}-r${made += 1}` }; pane.touched.add(place);
        steps.push(`${place}: rename ${slot.label} to ${String(slots[at]!.session)}`); return true;
      }
      case 4: {
        const closed = one([...panes.values()].filter((other) => other.owner === owner && !other.open && other.touched.size === 1 && alone(other)));
        const hostId = closed && await idOf(closed.on);
        // Under another id it is a new pane to a merge, whatever the web does to the one it still has.
        if (!closed || !hostId || slots.some((other) => other?.id === closed.slot.id)) return false;
        closed.open = true;
        steps.push(`${place}: put back ${closed.slot.label} as ${closed.slot.id}`); return put({ ...closed.slot, hostId });
      }
      default: {
        const to = random(Math.max(1, slots.length));
        if (slots.length < 2 || to === at) return false;
        [slots[at], slots[to]] = [slots[to]!, slots[at]!];
        steps.push(`${place}: swap cells ${at} and ${to}`); return true;
      }
    }
  };
  const editHere = async (): Promise<void> => {
    const { layouts, layoutSet } = await w.read();
    const row = layouts.find((layout) => layout.name === "default");
    const slots = [...((row?.payload.slots ?? []) as Array<Slot | null>)];
    if (await edit(`computer ${here}`, signedIn[here]!, slots, signedIn[here] ? idHere : async () => w.local)) await w.save({ mode: "split9", ...row?.payload, slots }, layoutSet!, row?.revision);
  };
  const editOnWeb = async (person: Person): Promise<void> => {
    const { payload, revision } = (await server.prefs.readAccount(person)).layouts.find((row) => row.name === "default")!;
    const slots = [...(payload.slots as Array<Slot | null>)];
    if (await edit("web", person, slots, idOnWeb)) await server.prefs.saveScreenLayout(person, "default", { ...payload, slots }, undefined, `page-${person}`, revision);
  };
  const signIn = async (person: Person): Promise<void> => {
    if (signedIn[here] && signedIn[here] !== person) await w.control("disconnect");
    signedIn[here] = server.session.user.id = person;
    await w.move(B);
    connected[here] = true;
  };
  /** The k-th request of a sync is lost: before it left, or with the answer to it. */
  const losing = async (which: number, answered: boolean): Promise<void> => {
    const { fetch: real } = globalThis;
    let requests = 0;
    globalThis.fetch = Object.assign(async (...request: Parameters<typeof fetch>) => {
      const lost = String(request[0]).endsWith("/desktop/sync") && (requests += 1) === which;
      if (lost && !answered) throw new TypeError("never left");
      const answer = await real(...request);
      if (lost) throw new TypeError("connection reset");
      return answer;
    }, { preconnect: (): void => {} });
    try { await w.sync().catch(() => undefined); } finally { globalThis.fetch = real; }
  };
  const share = async (): Promise<void> => {
    await w.sync();
    server.session.user.role = "admin";
    try {
      await w.sync();
      const key = await keyOf(here);
      if (((await w.status()).conflicts as Array<{ key: string }>).some((conflict) => conflict.key === key)) await w.desktop.router.client!.sync({ key, choice: "local" });
      expect(await sharedRow(here)).not.toBeNull();
    } finally { server.session.user.role = "user"; }
  };

  const step = async (): Promise<void> => {
    const what = random(22);
    if (what < 4) return editOnWeb(one(PEOPLE)!);
    // Mostly on at the same computer: what goes wrong there twice in a row is what is hard to get right.
    go(random(5) < 3 ? here : random(2) as 0 | 1);
    const at = `computer ${here}`, who = signedIn[here];
    if (what < 10) return editHere();
    if (what === 10) {
      const row = await sharedRow(here);
      if (!row) return;
      steps.push(`web: take out ${at}`);
      return w.removeOnWeb(row);
    }
    if (what === 11 && who) { steps.push(`${at}: sign out`); await w.control("disconnect"); signedIn[here] = null; connected[here] = false; return; }
    if (what === 12) {
      steps.push(`${at}: restart`); w.stop(); await w.start(); connected[here] = false; return;
    }
    if (!who || !connected[here] || what === 13) {
      const person = one(USERS[here]!)!;
      steps.push(`${at}: sign in ${person}`); return signIn(person);
    }
    if (what === 14) { steps.push(`${at}: offline`); w.mood = "unreachable"; await w.sync().catch(() => undefined); w.mood = "up"; return; }
    if (what < 19) {
      // One after another, each with an edit of its own, and the web in between: each of them has to be remembered.
      for (let more = 1 + random(3); more > 0; more -= 1) {
        await editHere();
        const which = random(4) === 0 ? 1 : 2, answered = random(2) === 0;
        steps.push(`${at}: sync, request ${which} ${answered ? "lost its answer" : "never left"}`);
        await losing(which, answered);
        if (random(2)) await editOnWeb(who);
      }
      return;
    }
    if (what === 19) { steps.push(`${at}: share`); return share(); }
    steps.push(`${at}: sync`); await w.sync();
    expect((await w.status()).error).toBeNull();
  };

  /** Everybody synchronizes on every computer, and nobody does anything until the last one is through. */
  const settle = async (): Promise<void> => {
    steps.push("everybody synchronizes");
    for (let round = 0; round < 2; round += 1) for (const computer of [0, 1] as const) for (const person of USERS[computer]!) {
      go(computer); await signIn(person); await w.sync();
      expect((await w.status()).error).toBeNull();
    }
  };
  /** A grid as it reads everywhere: which pane is in which cell, and the computer it is on. */
  const reads = (payload: Record<string, unknown> | undefined, names: ReadonlyMap<string | null, string>) =>
    ((payload?.slots ?? []) as Array<Slot | null>).map((slot) => slot && [slot.label, slot.id, slot.session, names.get(slot.hostId) ?? slot.hostId]);
  const check = async (): Promise<void> => {
    for (const person of PEOPLE) {
      const own = [...panes].filter(([, pane]) => pane.owner === person && pane.open);
      const web = new Map<string | null, string>([[box, "box"]]);
      for (const computer of [0, 1] as const) web.set(await sharedRow(computer) ?? await keyOf(computer), String(computer));
      const onWeb = reads(payloadOf((await server.prefs.readAccount(person)).layouts), web);
      const there = onWeb.flatMap((slot) => (slot ? [slot] : []));
      expect(there.map(([label]) => label).sort(), `the panes of ${person}`).toEqual(own.map(([label]) => label).sort());
      expect(new Set(there.map(([, id]) => id)).size).toBe(there.length);
      for (const [label, , , on] of there) {
        const pane = panes.get(label as string)!;
        // A computer nobody of this person ever synchronizes on, and that was taken out, is gone for them.
        if (pane.on === "box" || USERS[pane.on]!.includes(person)) expect(`${String(label)} on ${String(on)}`).toBe(`${String(label)} on ${pane.on}`);
      }
      for (const computer of [0, 1] as const) {
        if (!USERS[computer]!.includes(person)) continue;
        go(computer); await signIn(person); await w.sync();
        const names = new Map<string | null, string>();
        for (const on of ["box", 0, 1] as const) names.set(await idHere(on) ?? await keyOf(on), String(on));
        const now = reads(payloadOf((await w.read()).layouts), names);
        const known = (slots: typeof now) => slots.map((slot) => {
          const on = slot && panes.get(slot[0] as string)?.on;
          return slot && (on === "box" || on === undefined || USERS[on!]!.includes(person) ? slot : slot.slice(0, 3));
        });
        expect(known(now), `${person} on computer ${computer}`).toEqual(known(onWeb));
      }
    }
    // What is over and done with on every side is nobody's edit any more.
    for (const [label, pane] of panes) if (!pane.open) panes.delete(label); else pane.touched.clear();
  };

  for (const person of PEOPLE) {
    const slot = { id: "s1", hostId: box, label: `${person}-0`, kind: "attach", session: `${person}-0` } as Slot;
    panes.set(slot.label, { owner: person, on: "box", open: true, slot, byName: true, touched: new Set() });
    await server.prefs.putLayout(person, "default", { mode: "split9", slots: [slot], revision: Date.now() }, true);
  }
  for (let phase = 0; phase < PHASES; phase += 1) {
    await settle(); await check();
    for (let at = 0; at < STEPS; at += 1) await step();
  }
  await settle(); await check();
}

describe("[TC-PDDESKTOP-104] [TC-PDDESKTOP-111] [TC-PDDESKTOP-112] layouts of two people on two computers and the web", () => {
  it("lose no pane, show none twice and give none to another person, in any order of steps", async () => {
    const failed: string[] = [];
    let runs = 0;
    for (let seed = FIRST; seed <= (LAST ?? FIRST); seed += 1) {
      const steps: string[] = [];
      runs += 1;
      try { await run(seed, steps); } catch (error) { failed.push(`seed ${seed}\n  ${steps.join("\n  ")}\n${error instanceof Error ? error.stack ?? error.message : String(error)}`); }
      await end();
    }
    if (process.env.LAYOUT_SYNC_SEEDS) console.log(`${failed.length} of ${runs} seeds failed`);
    if (failed.length > 0) throw new Error(`${failed.length} of ${runs} seeds failed\n\n${failed.slice(0, 20).join("\n\n")}`);
  }, 3_600_000);
});
