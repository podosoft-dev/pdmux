import { afterEach, describe, expect, it } from "bun:test";
import type { AgentLocalRequest, MuxSession } from "@pdmux/protocol";

import { AgentLocalService } from "../agents/agent-local.service";
import { AutomationSlot } from "../automation/automation-slot.entity";
import { AutomationSlots } from "../automation/automation-slots";
import { Host } from "../hosts/host.entity";
import { registerNoteOperations } from "../notes/notes-local";
import { notesHarness, type NotesHarness } from "../notes/testing/notes-harness";
import { CLAIM_RENEWED_AT_MOST_MS, type ClaimSessionRef } from "./claims.service";
import { claimsHarness, HOST_A, HOST_B, ORG, tmux, type ClaimsHarness } from "./testing/claims-harness";
import { WorkClaim } from "./work-claim.entity";

const open: { close(): Promise<void> }[] = [];
afterEach(async () => {
  for (const harness of open.splice(0)) await harness.close();
});

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const A3: ClaimSessionRef = { hostId: HOST_A, backend: "tmux", sessionKey: "$3" };
const B5: ClaimSessionRef = { hostId: HOST_B, backend: "tmux", sessionKey: "$5" };

/** The session as a heartbeat lists it; without a state, as an agent that gives no activity does. */
const session = (state?: string, tmuxId = "$3"): MuxSession => ({ ...tmux(tmuxId), ...(state ? { activity: { state, source: "hook" } } : {}) });

async function harness(): Promise<ClaimsHarness> {
  const h = await claimsHarness();
  open.push(h);
  // The database stamps `updatedAt` with its own clock, so the service's starts at the same time.
  h.clock.now = Math.ceil(Date.now() / 1000) * 1000;
  await h.report(HOST_A, [session()]);
  await h.report(HOST_B, [session(undefined, "$5")]);
  return h;
}

/** Heartbeats every `stepMs` for `forMs`, with the sweep that runs beside them. */
async function beats(h: ClaimsHarness, state: string | undefined, forMs: number, stepMs: number): Promise<void> {
  for (const until = h.clock.now + forMs; h.clock.now < until;) {
    h.clock.now += stepMs;
    await h.service.noteHeartbeat(HOST_A, [session(state)]);
    await h.service.sweep();
  }
}

const only = async (h: ClaimsHarness): Promise<WorkClaim> => {
  const rows = await h.rows();
  expect(rows).toHaveLength(1);
  return rows[0] as WorkClaim;
};

describe("[TC-PDCOORD-163] a claim lives on while its session works", () => {
  it.each(["busy", "waiting", "draft"])("[TC-PDCOORD-163] a session that is %s keeps its claim past the lifetime, and the list shows the later end", async (state) => {
    const h = await harness();
    const set = await h.service.set(ORG, A3, { repo: "org/app", stage: "implement" });
    const start = h.clock.now;
    h.published.length = 0;
    await beats(h, state, 30 * HOUR, 30 * MINUTE);
    const [listed] = await h.service.list(ORG);
    expect(listed?.id).toBe(set.claim.id);
    // Renewed on the first beat with less than half of the 24 hours left: at 12.5, 25 hours.
    expect(Date.parse(listed?.expiresAt ?? "")).toBe(start + 25 * HOUR + DAY);
    // Each time an open page is told to read the claims again, and only then.
    expect(h.published).toEqual([ORG, ORG]);
  });

  it("[TC-PDCOORD-163] a claim a workflow run holds is renewed too, and still ends with the run's lease", async () => {
    const h = await harness();
    const slots = new AutomationSlots(h.db, h.db.getRepository(AutomationSlot), () => h.clock.now);
    const holderId = crypto.randomUUID();
    await slots.claim([{ resource: `lease:${HOST_A}/tmux/$3`, organizationId: ORG, hostId: HOST_A, kind: "lease", holderId, expiresAt: new Date(h.clock.now + 7 * DAY) }]);
    const slot = await h.db.getRepository(AutomationSlot).findOneByOrFail({ holderId });
    await h.service.setForRun(ORG, A3, { repo: "org/app", stage: "implement" }, slot.id);
    await beats(h, "busy", 30 * HOUR, HOUR);
    expect((await only(h)).leaseSlotId).toBe(slot.id);
    await slots.release(holderId);
    expect(await h.rows()).toEqual([]);
  });

  it("[TC-PDCOORD-163] a set or a release that comes between wins over the renewal", async () => {
    const h = await harness();
    await h.service.set(ORG, A3, { repo: "org/app", stage: "implement", ttlSec: 600 });
    h.clock.now += 6 * MINUTE;
    const claims = h.db.getRepository(WorkClaim);
    const stale = await claims.find();
    // The owner sets it for a minute after the heartbeat read it.
    await h.service.set(ORG, A3, { repo: "org/app", stage: "implement", ttlSec: 60 });
    const find = claims.find.bind(claims);
    claims.find = async () => { claims.find = find; return stale; };
    await h.service.noteHeartbeat(HOST_A, [session("busy")]);
    expect((await only(h)).expiresAt.getTime()).toBe(h.clock.now + MINUTE);
  });
});

describe("[TC-PDCOORD-163] what comes between a read and its write", () => {
  it("[TC-PDCOORD-163] the sweep leaves a claim that was renewed since it read it", async () => {
    const h = await harness();
    await h.service.set(ORG, A3, { repo: "org/app", stage: "implement", ttlSec: 600 });
    h.clock.now += 10 * MINUTE;
    const claims = h.db.getRepository(WorkClaim);
    const find = claims.find.bind(claims);
    claims.find = async (options) => {
      claims.find = find;
      const read = await find(options);
      await claims.update({ sessionKey: "$3" }, { expiresAt: new Date(h.clock.now + MINUTE) });
      return read;
    };
    await h.service.sweep();
    expect((await only(h)).expiresAt.getTime()).toBe(h.clock.now + MINUTE);
  });

  it("[TC-PDCOORD-166] a rename keeps the time the owner set the claim, also when it was set since the heartbeat read it", async () => {
    const h = await harness();
    await h.service.set(ORG, A3, { repo: "org/app", stage: "implement" });
    const claims = h.db.getRepository(WorkClaim);
    const before = new Date(Date.now() - 5 * DAY);
    await claims.update({ sessionKey: "$3" }, { updatedAt: before });
    await h.service.noteHeartbeat(HOST_A, [{ ...session(), name: "renamed" }]);
    expect([(await only(h)).ownerName, (await only(h)).updatedAt.getTime()]).toEqual(["renamed", before.getTime()]);
    const stale = await claims.find();
    await h.service.set(ORG, A3, { repo: "org/app", stage: "implement" });
    const find = claims.find.bind(claims);
    claims.find = async () => { claims.find = find; return stale; };
    await h.service.noteHeartbeat(HOST_A, [{ ...session(), name: "again" }]);
    const row = await only(h);
    expect([row.ownerName, row.updatedAt.getTime() > before.getTime() + DAY]).toEqual(["again", true]);
  });
});

describe("[TC-PDCOORD-164] a claim of a session at rest ends with its lifetime", () => {
  it.each(["idle", "shell", undefined])("[TC-PDCOORD-164] a session whose state is %s gets no longer lifetime", async (state) => {
    const h = await harness();
    const set = await h.service.set(ORG, A3, { repo: "org/app", stage: "implement" });
    await beats(h, state, DAY - HOUR, HOUR);
    expect((await only(h)).expiresAt.toISOString()).toBe(set.claim.expiresAt);
    await beats(h, state, HOUR, HOUR);
    expect(await h.rows()).toEqual([]);
  });

  it("[TC-PDCOORD-164] a claim past its end stays ended when the session works again before the sweep", async () => {
    const h = await harness();
    await h.service.set(ORG, A3, { repo: "org/app", stage: "implement", ttlSec: 600 });
    h.clock.now += 10 * MINUTE;
    await h.service.noteHeartbeat(HOST_A, [session("busy")]);
    expect(await h.service.list(ORG)).toEqual([]);
    expect(await h.service.sweep()).toBe(1);
  });
});

describe("[TC-PDCOORD-165] a claim is renewed by the lifetime it was set with", () => {
  it("[TC-PDCOORD-165] a claim set for 10 minutes never has more than 10 minutes left", async () => {
    const h = await harness();
    await h.service.set(ORG, A3, { repo: "org/app", stage: "implement", ttlSec: 600 });
    const left: number[] = [];
    for (let beat = 0; beat < 40; beat += 1) {
      await beats(h, "busy", MINUTE, MINUTE);
      left.push(((await only(h)).expiresAt.getTime() - h.clock.now) / MINUTE);
    }
    expect(Math.max(...left)).toBe(10);
    // Written once less than half is left, not on every beat: 6 minutes apart.
    expect(left.slice(0, 13)).toEqual([9, 8, 7, 6, 5, 10, 9, 8, 7, 6, 5, 10, 9]);
    // It ends within those 10 minutes once the session rests.
    await beats(h, "idle", 10 * MINUTE, MINUTE);
    expect(await h.rows()).toEqual([]);
  });

  it("[TC-PDCOORD-165] a set without a lifetime goes back to the default one", async () => {
    const h = await harness();
    await h.service.set(ORG, A3, { repo: "org/app", stage: "implement", ttlSec: 600 });
    expect((await only(h)).ttlSec).toBe(600);
    await h.service.set(ORG, A3, { repo: "org/app", stage: "implement" });
    expect((await only(h)).ttlSec).toBeNull();
    const start = h.clock.now;
    await beats(h, "busy", 13 * HOUR, HOUR);
    expect((await only(h)).expiresAt.getTime()).toBe(start + 13 * HOUR + DAY);
  });
});

describe("[TC-PDCOORD-166] a claim ends 7 days after its owner last set it", () => {
  it("[TC-PDCOORD-166] a session that works on does not keep a forgotten claim, and setting it again starts over", async () => {
    const h = await harness();
    await h.service.set(ORG, A3, { repo: "org/app", stage: "implement" });
    const setAt = (await only(h)).updatedAt.getTime();
    h.published.length = 0;
    await beats(h, "busy", 6 * DAY + 23 * HOUR, HOUR);
    expect((await only(h)).expiresAt.getTime()).toBe(setAt + CLAIM_RENEWED_AT_MOST_MS);
    // The last renewal is cut at the bound, once; a beat then finds nothing later to write.
    const written = h.published.length;
    await h.service.noteHeartbeat(HOST_A, [session("busy")]);
    expect(h.published).toHaveLength(written);
    await beats(h, "busy", 2 * HOUR, HOUR);
    expect(await h.rows()).toEqual([]);

    const again = await h.service.set(ORG, A3, { repo: "org/app", stage: "implement" });
    expect(again.created).toBe(true);
  });
});

describe("[TC-PDCOORD-167] a renewal is not the owner setting the claim", () => {
  it("[TC-PDCOORD-167] keeps the time it was set and its revision, and announces no overlap again", async () => {
    const h = await harness();
    const left: string[] = [];
    h.service.setNotes({ leaveOverlap: async (_organization, to) => { left.push(to.sessionKey); } });
    await h.service.set(ORG, A3, { repo: "org/app", stage: "implement" });
    await h.service.set(ORG, B5, { repo: "org/app", stage: "review", ttlSec: 7 * DAY / 1000 });
    // An hour ago, so a time the database stamps now would show.
    const claims = h.db.getRepository(WorkClaim);
    const before = new Date(h.clock.now - HOUR);
    await claims.update({ sessionKey: "$3" }, { updatedAt: before });
    expect([h.notices.length, left]).toEqual([1, ["$3"]]);

    await beats(h, "busy", 30 * HOUR, HOUR);
    const row = await claims.findOneByOrFail({ sessionKey: "$3" });
    expect(row.expiresAt.getTime()).toBeGreaterThan(h.clock.now);
    expect([row.updatedAt.toISOString(), row.revision]).toEqual([before.toISOString(), 1]);
    expect([h.notices.length, left]).toEqual([1, ["$3"]]);
  });
});

describe("[TC-PDCOORD-168] a note to the holder of a claim that ended", () => {
  async function ask(h: NotesHarness, claimId: string): Promise<{ code: string; message?: string }> {
    const hosts = h.db.getRepository(Host);
    const local = new AgentLocalService({ getById: (id) => hosts.findOne({ where: { id } }) }, () => true, undefined, () => h.clock.now);
    registerNoteOperations(local, h.notes, h.service, async () => undefined, () => true, async () => false);
    const request: AgentLocalRequest = { requestId: "00000000-0000-4000-8000-000000000001", op: "noteSend", session: { backend: "tmux", tmuxId: "$4" }, noteSend: { to: { claimId }, text: "x" } };
    return local.handle(HOST_A, request);
  }

  it("[TC-PDCOORD-168] is refused with how to find the session by its name", async () => {
    const h = await notesHarness();
    open.push(h);
    await h.report(HOST_A, [tmux("$4", "docs")]);
    await h.report(HOST_B, [tmux("$5", "web")]);
    const set = await h.service.set(ORG, B5, { repo: "org/app", stage: "implement", ttlSec: 60 });
    expect((await ask(h, set.claim.id)).code).toBe("ok");
    h.clock.now += MINUTE;
    const refused = await ask(h, set.claim.id);
    expect(refused.code).toBe("CLAIM_NOT_FOUND");
    expect(refused.message).toContain("This claim ended");
    expect(refused.message).toContain("pdmux-agent note who");
    expect(refused.message).toContain("pdmux-agent note send --to '<name>@<host>'");
    expect(await h.noteRows()).toHaveLength(1);
  });
});
