import { afterEach, describe, expect, it } from "bun:test";
import type { AgentLocalRequest, AgentLocalResult } from "@pdmux/protocol";

import { AgentLocalService, LOCAL_REQUESTS_PER_WINDOW, NOTE_COUNTS_PER_HOST_WINDOW, NOTE_COUNTS_PER_SESSION_WINDOW } from "../agents/agent-local.service";
import type { AuditEntry } from "../audit/audit-events";
import { HOST_A, HOST_B, HOST_X, NATIVE_1, native, ORG, tmux } from "../claims/testing/claims-harness";
import { Host } from "../hosts/host.entity";
import { registerNoteOperations } from "./notes-local";
import { notesHarness, ref, type NotesHarness } from "./testing/notes-harness";

const open: NotesHarness[] = [];
afterEach(async () => {
  for (const harness of open.splice(0)) await harness.close();
});

let sequence = 0;
const requestId = (): string => `00000000-0000-4000-8000-${String(++sequence).padStart(12, "0")}`;

interface LocalHarness {
  h: NotesHarness;
  audits: AuditEntry[];
  ask(hostId: string, request: Omit<AgentLocalRequest, "requestId">): Promise<AgentLocalResult>;
}

async function harness(): Promise<LocalHarness> {
  const h = await notesHarness();
  open.push(h);
  await h.report(HOST_A, [tmux("$3", "api"), tmux("$4", "docs"), native(NATIVE_1, "agent")]);
  await h.report(HOST_B, [tmux("$5", "web")]);
  const audits: AuditEntry[] = [];
  const hosts = h.db.getRepository(Host);
  const local = new AgentLocalService({ getById: (id) => hosts.findOne({ where: { id } }) }, () => true, undefined, () => h.clock.now);
  registerNoteOperations(local, h.notes, h.service, async (entry) => { audits.push(entry); }, () => true, async () => false);
  return { h, audits, ask: (hostId, request) => local.handle(hostId, { requestId: requestId(), ...request }) };
}

const inTmux = (tmuxId: string): AgentLocalRequest["session"] => ({ backend: "tmux", tmuxId });
const send = (to: NonNullable<AgentLocalRequest["noteSend"]>["to"], text: string): Omit<AgentLocalRequest, "requestId"> => ({ op: "noteSend", session: inTmux("$4"), noteSend: { to, text } });

describe("[TC-PDCOORD-073] a session sends, lists and marks notes through its agent, as itself", () => {
  it("[TC-PDCOORD-073] sends as the calling session, named as its host reports it, and the target lists and marks only its own", async () => {
    const { h, ask } = await harness();
    const sent = await ask(HOST_A, send({ tmuxId: "$3" }, "I am rebasing src/api, wait for me"));
    expect(sent.code).toBe("ok");
    const listed = await ask(HOST_A, { op: "noteList", session: inTmux("$3"), noteList: {} });
    expect(listed.noteList).toMatchObject({ unread: 1, more: 0 });
    expect(listed.noteList?.notes[0]).toMatchObject({ id: sent.noteSend?.id, from: { kind: "session", name: "docs (build-01)" }, kind: "text", text: "I am rebasing src/api, wait for me" });
    // The sender reads none of it: a note is for its target.
    expect((await ask(HOST_A, { op: "noteList", session: inTmux("$4"), noteList: {} })).noteList).toEqual({ notes: [], unread: 0, more: 0 });
    expect((await ask(HOST_A, { op: "noteAck", session: inTmux("$4"), noteAck: { ids: [sent.noteSend?.id ?? ""] } })).noteAck).toEqual({ marked: 0 });
    expect((await ask(HOST_A, { op: "noteAck", session: inTmux("$3"), noteAck: { ids: [sent.noteSend?.id ?? ""] } })).noteAck).toEqual({ marked: 1 });
    // The count alone, as the hook asks: no note in the answer.
    await ask(HOST_A, send({ tmuxId: "$3" }, "one more"));
    expect((await ask(HOST_A, { op: "noteList", session: inTmux("$3"), noteList: { unreadOnly: true, limit: 0 } })).noteList).toEqual({ notes: [], unread: 1, more: 1, newestAt: new Date(h.clock.now).toISOString() });
    expect((await h.noteRows()).every((row) => row.senderKey === `session:${HOST_A}/tmux/$4`)).toBe(true);
  });

  it("[TC-PDCOORD-073] names its target by session id on its own host or another, or by a claim that session holds", async () => {
    const { h, ask } = await harness();
    expect((await ask(HOST_A, send({ sessionId: NATIVE_1 }, "native, same host"))).code).toBe("ok");
    expect((await ask(HOST_A, send({ backend: "tmux", tmuxId: "$5", hostId: HOST_B }, "another host"))).code).toBe("ok");
    const claim = await h.service.set(ORG, ref(HOST_B, "tmux", "$5"), { repo: "acme/app", paths: ["src/**"], stage: "implement" });
    expect((await ask(HOST_A, send({ claimId: claim.claim.id }, "to the claim's holder"))).code).toBe("ok");
    const where = (await h.noteRows()).map((row) => `${row.hostId === HOST_B ? "B" : "A"}/${row.sessionKey}:${row.text}`);
    expect(where).toEqual([`A/${NATIVE_1}:native, same host`, "B/$5:another host", "B/$5:to the claim's holder"]);
  });

  it("[TC-PDCOORD-073] refuses a target that names both or neither, another organization's host, and a claim nobody holds", async () => {
    const { h, ask } = await harness();
    const claim = await h.service.set(ORG, ref(HOST_B, "tmux", "$5"), { repo: "acme/app", paths: ["src/**"], stage: "implement" });
    for (const to of [{}, { noteId: claim.claim.id, claimId: claim.claim.id }, { tmuxId: "$3", claimId: claim.claim.id }, { sessionId: NATIVE_1, tmuxId: "$3" }, { backend: "native" as const, tmuxId: "$3" }, { backend: "tmux" as const, sessionId: NATIVE_1 }, { claimId: claim.claim.id, hostId: HOST_B }]) {
      expect((await ask(HOST_A, send(to, "x"))).code, JSON.stringify(to)).toBe("NOTE_TARGET_INVALID");
    }
    await h.report(HOST_X, [tmux("$3")]);
    expect((await ask(HOST_A, send({ tmuxId: "$3", hostId: HOST_X }, "x"))).code).toBe("HOST_NOT_FOUND");
    await h.service.release(ORG, claim.claim.id, { force: true });
    expect((await ask(HOST_A, send({ claimId: claim.claim.id }, "x"))).code).toBe("CLAIM_NOT_FOUND");
    // A claim past its lifetime that the sweep has not removed yet names nobody either.
    const lapsed = await h.service.set(ORG, ref(HOST_B, "tmux", "$5"), { repo: "acme/web", paths: ["src/**"], stage: "implement" });
    h.clock.now = Date.parse(lapsed.claim.expiresAt);
    expect((await ask(HOST_A, send({ claimId: lapsed.claim.id }, "x"))).code).toBe("CLAIM_NOT_FOUND");
    expect(await h.noteRows()).toEqual([]);
  });

  it("[TC-PDCOORD-073] audits a send with who, to whom, kind and length, and never the text; listing and marking audit nothing", async () => {
    const { ask, audits } = await harness();
    const secret = "deploy-key-lives-in-the-vault";
    await ask(HOST_A, send({ tmuxId: "$3" }, `${secret} \u{1f600}`));
    await ask(HOST_A, { op: "noteList", session: inTmux("$3"), noteList: {} });
    expect(audits).toEqual([{
      action: "note.send",
      actorId: null,
      actorName: "docs (build-01)",
      targetType: "session",
      targetId: `${HOST_A}/tmux/$3`,
      metadata: { via: "agent", hostId: HOST_A, backend: "tmux", session: "$4", toHostId: HOST_A, kind: "text", length: secret.length + 2 },
    }]);
    // A refusal's words are fixed, so a note never reaches an answer or the log line that carries it.
    const refused = await ask(HOST_A, send({ tmuxId: "$9" }, secret));
    expect(refused.code).toBe("NOTE_SESSION_NOT_FOUND");
    expect(JSON.stringify(audits)).not.toContain(secret);
    expect(JSON.stringify(refused)).not.toContain(secret);
  });
});

describe("[TC-PDCOORD-089] the hook's note count has a budget of its own, so it cannot starve the host's other questions", () => {
  const count = (tmuxId: string): Omit<AgentLocalRequest, "requestId"> => ({ op: "noteList", session: inTmux(tmuxId), noteList: { unreadOnly: true, limit: 0 } });

  it("[TC-PDCOORD-089] answers six counts a minute per session, and every other question still has the host's sixty", async () => {
    const { h, ask } = await harness();
    const codes = async (requests: Array<Omit<AgentLocalRequest, "requestId">>): Promise<string[]> => {
      const out: string[] = [];
      for (const request of requests) out.push((await ask(HOST_A, request)).code);
      return out;
    };
    // Three sessions ask far more often than their budget.
    const counted = await codes(["$3", "$4", "$3", "$4", "$3", "$4"].flatMap((id) => Array.from({ length: 5 }, () => count(id))));
    expect(counted.filter((code) => code === "ok")).toHaveLength(2 * NOTE_COUNTS_PER_SESSION_WINDOW);
    expect(counted.filter((code) => code === "LOCAL_RATE_LIMITED")).toHaveLength(30 - 2 * NOTE_COUNTS_PER_SESSION_WINDOW);
    const refused = await ask(HOST_A, count("$3"));
    expect(refused).toMatchObject({ code: "LOCAL_RATE_LIMITED", message: "A session may ask for its note count at most 6 times a minute, and a host at most 120; wait and ask again." });
    // The host's shared budget is untouched: sixty questions of another kind all get an answer, the sixty-first does not.
    const others = await codes(Array.from({ length: LOCAL_REQUESTS_PER_WINDOW + 1 }, () => ({ op: "noteList", session: inTmux("$3"), noteList: { limit: 1 } })));
    expect(others.slice(0, LOCAL_REQUESTS_PER_WINDOW).every((code) => code === "ok")).toBe(true);
    expect(others.at(-1)).toBe("LOCAL_RATE_LIMITED");
    // A minute later the session counts again.
    h.clock.now += 60_000;
    expect((await ask(HOST_A, count("$3"))).code).toBe("ok");
  });

  it("[TC-PDCOORD-089] a host's sessions together count at most a hundred and twenty times a minute", async () => {
    const { ask } = await harness();
    let answered = 0;
    for (let session = 0; session < 25; session++) {
      for (let index = 0; index < NOTE_COUNTS_PER_SESSION_WINDOW; index++) {
        if ((await ask(HOST_A, count(`$${100 + session}`))).code === "ok") answered++;
      }
    }
    expect(answered).toBe(NOTE_COUNTS_PER_HOST_WINDOW);
    // Another host has its own.
    expect((await ask(HOST_B, count("$5"))).code).toBe("ok");
  });
});
