import { describe, expect, it, vi } from "vitest";
import { api } from "#lib/api.js";
import { chatApi } from "./api";

vi.mock("#lib/api.js", () => ({ api: { get: vi.fn(async () => ({})), put: vi.fn(async () => ({})) } }));

const run = { hostId: "h1", backend: "tmux" as const, sessionKey: "$1" };
const at = "2026-12-25T10:00:00.000Z";

describe("how a session is named when it is marked as seen", () => {
  it("[TC-PDCOORD-291] sends an ended one's end, or its chat alone, and nothing else of the row", async () => {
    await chatApi.seen({ ...run, endedAt: null, chat: null }, { notesAt: at, answersAt: at });
    await chatApi.seen({ ...run, endedAt: "2026-12-24T09:00:00.000Z", chat: null }, { notesAt: at });
    await chatApi.seen({ ...run, chat: "c1" }, { answersAt: at });
    expect(vi.mocked(api.put).mock.calls.map(([, body]) => body)).toEqual([
      { ...run, notesAt: at, answersAt: at },
      { ...run, endedAt: "2026-12-24T09:00:00.000Z", notesAt: at },
      { chat: "c1", answersAt: at },
    ]);
  });
});
