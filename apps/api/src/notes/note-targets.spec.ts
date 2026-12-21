import { afterEach, describe, expect, it } from "bun:test";
import { agentLocalResultSchema, LOCAL_NOTE_TARGETS_MAX, type AgentLocalRequest, type AgentLocalResult, type LocalNoteTargets, type MuxSession } from "@pdmux/protocol";

import { AgentLocalService } from "../agents/agent-local.service";
import type { AuditEntry } from "../audit/audit-events";
import { HOST_A, HOST_B, HOST_X, NATIVE_1, native, ORG, OTHER_ORG, tmux } from "../claims/testing/claims-harness";
import { Host } from "../hosts/host.entity";
import { registerNoteOperations } from "./notes-local";
import { notesHarness, ref, type NotesHarness } from "./testing/notes-harness";

const open: NotesHarness[] = [];
afterEach(async () => {
  for (const harness of open.splice(0)) await harness.close();
});

type Session = AgentLocalRequest["session"];
const inTmux = (tmuxId: string): Session => ({ backend: "tmux", tmuxId });
const inNative = (sessionId: string): Session => ({ backend: "native", sessionId });

interface TargetsHarness {
  h: NotesHarness;
  audits: AuditEntry[];
  ask(hostId: string, request: Omit<AgentLocalRequest, "requestId">): Promise<AgentLocalResult>;
  /** What `$4` of HOST_A is answered, checked against the contract as the agent reads it. */
  who(filter?: LocalNoteTargets, session?: Session): Promise<NonNullable<AgentLocalResult["noteTargets"]>>;
}

/** Two hosts of one organization and one of another, which has a session of the same name and id. */
async function harness(): Promise<TargetsHarness> {
  const h = await notesHarness();
  open.push(h);
  await h.report(HOST_A, [tmux("$3", "api"), tmux("$4", "docs"), native(NATIVE_1, "agent")]);
  await h.report(HOST_B, [tmux("$3", "api"), tmux("$5", "web")]);
  await h.report(HOST_X, [tmux("$3", "api"), tmux("$8", "secret-project")]);
  const audits: AuditEntry[] = [];
  const hosts = h.db.getRepository(Host);
  let sequence = 0;
  // No budget here: these specs ask about every session there is.
  const local = new AgentLocalService({ getById: (id) => hosts.findOne({ where: { id } }) }, () => true, { allow: () => true } as never, () => h.clock.now);
  registerNoteOperations(local, h.notes, h.service, async (entry) => { audits.push(entry); }, () => true, async () => false);
  const ask: TargetsHarness["ask"] = (hostId, request) => local.handle(hostId, { requestId: `00000000-0000-4000-8000-${String(++sequence).padStart(12, "0")}`, ...request });
  return {
    h, audits, ask,
    async who(filter = {}, session = inTmux("$4")) {
      const answer = agentLocalResultSchema.parse(await ask(HOST_A, { op: "noteTargets", session, noteTargets: filter }));
      expect([answer.code, answer.op]).toEqual(["ok", "noteTargets"]);
      if (!answer.noteTargets) throw new Error("an ok answer without its payload");
      return answer.noteTargets;
    },
  };
}

const hostName: Record<string, string> = { [HOST_A]: "A", [HOST_B]: "B", [HOST_X]: "X" };
const address = (hostId: string, session: Session): string => `${hostName[hostId] ?? hostId}/${session.tmuxId ?? session.sessionId}`;
const addresses = (answer: NonNullable<AgentLocalResult["noteTargets"]>): string[] => answer.targets.map((target) => address(target.hostId, target.session));

describe("[TC-PDCOORD-117] a session asks whom it can leave a note for", () => {
  it("[TC-PDCOORD-117] is told each session's name, host and address, its own host first, and itself as itself", async () => {
    const { who, audits } = await harness();
    expect(await who()).toEqual({
      targets: [
        { name: "api", hostLabel: "build-01", hostId: HOST_A, session: inTmux("$3"), self: false },
        { name: "docs", hostLabel: "build-01", hostId: HOST_A, session: inTmux("$4"), self: true },
        { name: "agent", hostLabel: "build-01", hostId: HOST_A, session: inNative(NATIVE_1), self: false },
        { name: "api", hostLabel: "build-02", hostId: HOST_B, session: inTmux("$3"), self: false },
        { name: "web", hostLabel: "build-02", hostId: HOST_B, session: inTmux("$5"), self: false },
      ],
      more: 0,
    });
    // `$3` of two hosts is two sessions, and only the asking one is itself.
    const asked = await who({}, inTmux("$3"));
    expect(asked.targets.filter((target) => target.self).map((target) => address(target.hostId, target.session))).toEqual(["A/$3"]);
    expect(audits).toEqual([]);
  });

  it("[TC-PDCOORD-117] narrows to a whole name, a whole host label, or both", async () => {
    const { who } = await harness();
    expect(addresses(await who({ name: "api" }))).toEqual(["A/$3", "B/$3"]);
    expect(addresses(await who({ hostLabel: "build-02" }))).toEqual(["B/$3", "B/$5"]);
    expect(addresses(await who({ name: "api", hostLabel: "build-02" }))).toEqual(["B/$3"]);
    // A part of a name, another case, and a name on the other host are no match, and nobody is an answer.
    for (const filter of [{ name: "ap" }, { name: "API" }, { hostLabel: "build" }, { name: "web", hostLabel: "build-01" }]) {
      expect(await who(filter), JSON.stringify(filter)).toEqual({ targets: [], more: 0 });
    }
  });

  it("[TC-PDCOORD-117] asks the database for no label that PostgreSQL refuses", async () => {
    const { h, who } = await harness();
    // SQLite takes a NUL, so what is asked is read here.
    const hosts = (h.notes as unknown as { hosts: { reported(organizationId: string, label?: string): Promise<unknown[]> } }).hosts;
    const asked: (string | undefined)[] = [];
    hosts.reported = async (_organizationId, label) => (asked.push(label), []);
    await who({ hostLabel: "build\u0000-01\ud800" });
    expect(asked).toHaveLength(1);
    expect(asked[0]).not.toMatch(/\u0000|\ud800/);
  });

  it("[TC-PDCOORD-117] gives a name in the form it shows, without what a terminal would act on, and finds it by that", async () => {
    const { h, who } = await harness();
    await h.report(HOST_B, [tmux("$5", "we\u001b[2Jb\u202e \u{1f600}"), tmux("$6", "\u200b")]);
    const listed = (await who({ hostLabel: "build-02" })).targets;
    expect(listed.map((target) => target.name)).toEqual(["we[2Jb \u{1f600}", "$6"]);
    for (const target of listed) expect(addresses(await who({ name: target.name }))).toEqual([address(target.hostId, target.session)]);
  });
});

describe("[TC-PDCOORD-118] nothing is said of a session that no note can be left for", () => {
  it("[TC-PDCOORD-118] lists exactly the sessions noteSend takes, over every session of every host", async () => {
    const { h, ask, who } = await harness();
    await h.report(HOST_A, [tmux("$3", "api"), tmux("$4", "docs"), tmux("$6", "quiet"), native(NATIVE_1, "agent"), { name: "old-agent", attached: 0, windows: 1 }]);
    // The same id on another host stays open: turning notes off is for one session.
    await h.notes.setAccepting(ORG, ref(HOST_A, "tmux", "$6"), false);
    await h.notes.setAccepting(ORG, ref(HOST_B, "tmux", "$3"), false);
    // `$9` ran and ended.
    const pairs: [string, Session][] = [HOST_A, HOST_B, HOST_X].flatMap((hostId) =>
      [...["$3", "$4", "$5", "$6", "$8", "$9"].map(inTmux), inNative(NATIVE_1)].map((session): [string, Session] => [hostId, session]));
    const taken: string[] = [];
    const refused = new Set<string>();
    for (const [hostId, session] of pairs) {
      const sent = await ask(HOST_A, { op: "noteSend", session: inTmux("$4"), noteSend: { to: { hostId, ...session }, text: "hello" } });
      if (sent.code === "ok") taken.push(address(hostId, session));
      else refused.add(sent.code);
    }
    expect([...refused].sort()).toEqual(["HOST_NOT_FOUND", "NOTE_SESSION_NOT_FOUND", "NOTE_TARGET_OFF"]);
    const listed = await who();
    expect(addresses(listed).sort()).toEqual(taken.sort());
    expect(taken).toEqual(["A/$3", "A/$4", `A/${NATIVE_1}`, "B/$5"]);
    expect(listed.more).toBe(0);
  });

  it("[TC-PDCOORD-118] says nothing, not even a number, when asked for another organization's session, one with notes off or one that ended", async () => {
    const { h, ask, who } = await harness();
    await h.notes.setAccepting(ORG, ref(HOST_B, "tmux", "$5"), false);
    await h.report(HOST_A, [tmux("$4", "docs")]);
    for (const filter of [{ name: "secret-project" }, { hostLabel: "elsewhere" }, { name: "web" }, { name: "agent" }]) {
      expect(await who(filter), JSON.stringify(filter)).toEqual({ targets: [], more: 0 });
    }
    expect(JSON.stringify(await who())).not.toMatch(/elsewhere|secret-project|web|33333333/);
    // The other organization's session is asked the same way and learns nothing of this one.
    const theirs = await ask(HOST_X, { op: "noteTargets", session: inTmux("$8"), noteTargets: {} });
    expect(theirs.noteTargets?.targets.map((target) => target.hostId)).toEqual([HOST_X, HOST_X]);
    expect((await h.db.getRepository(Host).findOneByOrFail({ id: HOST_X })).organizationId).toBe(OTHER_ORG);
  });

  it("[TC-PDCOORD-118] lists at most fifty, counts the rest, and a name finds a session past them", async () => {
    const { h, who } = await harness();
    const many: MuxSession[] = Array.from({ length: LOCAL_NOTE_TARGETS_MAX + 20 }, (_, index) => tmux(`$${100 + index}`, `job-${index}`));
    await h.report(HOST_A, [tmux("$4", "docs"), ...many]);
    await h.notes.setAccepting(ORG, ref(HOST_A, "tmux", "$169"), false);
    const all = await who();
    expect(all.targets).toHaveLength(LOCAL_NOTE_TARGETS_MAX);
    // 1 + 70 on this host and 2 on the other, less the one with notes off: it is not in the count either.
    expect(all.more).toBe(72 - LOCAL_NOTE_TARGETS_MAX);
    expect(addresses(all)).not.toContain("B/$5");
    expect(await who({ name: "web" })).toMatchObject({ targets: [{ name: "web", hostId: HOST_B }], more: 0 });
    expect(addresses(await who({ hostLabel: "build-02" }))).toEqual(["B/$3", "B/$5"]);
    expect(addresses(await who({ name: "job-68" }))).toEqual(["A/$168"]);
  });
});
