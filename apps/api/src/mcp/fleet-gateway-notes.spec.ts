import { afterEach, describe, expect, it, mock } from "bun:test";
import "reflect-metadata";

import { AppException } from "../common/app-exception";
import { HOST_A, HOST_X, ORG, OTHER_ORG, tmux } from "../claims/testing/claims-harness";
import { notesHarness, type NotesHarness } from "../notes/testing/notes-harness";
import { ApiFleetGateway } from "./fleet-gateway";
import type { McpUserIdentity } from "./user-mcp-keys.service";

/**
 * The note tools through a fleet token, over the real notes service and a SQLite database: the
 * token's scope, its tier, who a note is from, and what the audit keeps of it.
 */

const open: NotesHarness[] = [];
afterEach(async () => {
  for (const harness of open.splice(0)) await harness.close();
});

function identity(tier: McpUserIdentity["effectiveTier"]): McpUserIdentity {
  return { keyId: "tok-1", userId: "user-1", organizationId: ORG, tier, effectiveTier: tier, keyName: "laptop", canApprove: false, credential: "mcp-token" };
}

async function gateway(tier: McpUserIdentity["effectiveTier"], notes = true) {
  const h = await notesHarness();
  open.push(h);
  await h.report(HOST_A, [tmux("$3", "w3")]);
  const audit = mock();
  const made = new ApiFleetGateway(identity(tier), {
    hosts: {} as never,
    hostServices: {} as never,
    metrics: {} as never,
    git: {} as never,
    enrollments: {} as never,
    exec: {} as never,
    updates: {} as never,
    origin: "https://pdmux.example.test",
    scopeLabel: "my fleet",
    audit,
    ...(notes ? { notes: { service: h.notes, nameOf: async (userId: string) => (userId === "user-1" ? "Pat" : null) } } : {}),
  });
  return { h, audit, gateway: made };
}

async function refusal(promise: Promise<unknown>): Promise<{ code: string; status?: number }> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof AppException) return { code: error.code, status: error.statusCode };
    return { code: (error as { code: string }).code };
  }
  throw new Error("expected a refusal");
}

const A3 = { hostId: HOST_A, backend: "tmux" as const, tmuxId: "$3" };

describe("[TC-PDMCP-149] the note tools act in the token's organization, at the operate tier, as the token's person", () => {
  it("[TC-PDMCP-149] sends as the person, lists for the session, marks read, and audits the send without its text", async () => {
    const { audit, gateway: tools } = await gateway("operate");
    const secret = "the deploy key is in kv/team";
    const sent = await tools.noteSend(A3, `${secret} \u{1f600}`);
    const listed = (await tools.notesList(A3, { unreadOnly: true })) as { notes: Array<{ id: string; from: { kind: string; name: string }; text: string }>; unread: number; accepting: boolean };
    expect(listed).toMatchObject({ unread: 1, accepting: true });
    expect(listed.notes.map((note) => [note.id, note.from, note.text])).toEqual([[sent.id, { kind: "person", name: "Pat" }, `${secret} \u{1f600}`]]);
    expect(await tools.notesAck(A3, [sent.id])).toEqual({ marked: 1 });
    expect(((await tools.notesList(A3, { unreadOnly: true })) as { notes: unknown[] }).notes).toEqual([]);
    expect(((await tools.notesList(A3, {})) as { notes: unknown[] }).notes).toHaveLength(1);
    expect(audit.mock.calls).toEqual([[{ tool: "session_note_send", target: { type: "session", id: `${HOST_A}/tmux/$3` }, metadata: { hostId: HOST_A, kind: "text", length: secret.length + 2 } }]]);
    expect(JSON.stringify(audit.mock.calls)).not.toContain("deploy key");
  });

  it("[TC-PDMCP-149] refuses a read token, another organization's host, and a server without notes", async () => {
    const { audit, gateway: read } = await gateway("read");
    expect(await refusal(read.noteSend(A3, "x"))).toEqual({ code: "MCP_TIER_INSUFFICIENT" });
    expect(await refusal(read.notesList(A3, {}))).toEqual({ code: "MCP_TIER_INSUFFICIENT" });
    expect(await refusal(read.notesAck(A3, [crypto.randomUUID()]))).toEqual({ code: "MCP_TIER_INSUFFICIENT" });

    const { h, gateway: mine } = await gateway("operate");
    await h.report(HOST_X, [tmux("$3")]);
    await h.notes.send(OTHER_ORG, { hostId: HOST_X, backend: "tmux", sessionKey: "$3" }, { kind: "person", key: "person:other", name: "Other" }, "theirs");
    const foreign = { hostId: HOST_X, backend: "tmux" as const, tmuxId: "$3" };
    expect(await refusal(mine.noteSend(foreign, "x"))).toEqual({ code: "HOST_NOT_FOUND", status: 404 });
    expect(await refusal(mine.notesList(foreign, {}))).toEqual({ code: "HOST_NOT_FOUND", status: 404 });
    const [theirs] = await h.noteRows();
    expect(await mine.notesAck(foreign, [theirs!.id])).toEqual({ marked: 0 });
    expect((await h.noteRows())[0]?.readAt).toBeNull();

    const { gateway: bare } = await gateway("operate", false);
    expect(await refusal(bare.notesList(A3, {}))).toEqual({ code: "NOTES_UNAVAILABLE" });
    expect(audit).not.toHaveBeenCalled();
  });
});
