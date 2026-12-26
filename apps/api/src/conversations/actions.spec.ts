import { describe, expect, it } from "bun:test";

import type { PdmuxServices } from "../pdmux/pdmux.services";
import { DISPATCH_TEXT_MAX, type MuxAsk } from "@pdmux/protocol";
import { claimsHarness } from "../claims/testing/claims-harness";
import { answerRequest, conversationActions, type Typing, reserve, sendRequest } from "./actions";
import { ConversationRequest } from "./conversation-request.entity";

describe("Conversation input", () => {
  it("[TC-PDCOORD-226] sends only plain prompts and guards both the occurrence and the request", async () => {
    const open = { takesPrompts: true, wayIn: true };
    expect(sendRequest(open, "first\nsecond")).toEqual({ text: "first\nsecond", submit: true, inlet: true });
    expect(sendRequest({ ...open, wayIn: false }, "hello")).toEqual({ text: "hello", submit: true, inlet: true, typed: true });
    expect(() => sendRequest({ takesPrompts: false, wayIn: false }, "hello")).toThrow();
    for (const text of [" ", " \n/exit", "!shell", "x\x1b", "x\r", "é".repeat(DISPATCH_TEXT_MAX)]) {
      expect(() => sendRequest(open, text)).toThrow();
    }
    const h = await claimsHarness();
    try {
      const repo = h.db.getRepository(ConversationRequest);
      await reserve(repo, "first", "session:ask");
      await expect(reserve(repo, "FIRST")).rejects.toThrow();
      await expect(reserve(repo, "second", "session:ask")).rejects.toThrow();
      expect(await repo.count()).toBe(2);
    } finally {
      await h.close();
    }
  });

  it("[TC-PDCOORD-227] binds one answer to a complete, current Claude question and never grants persistent permission", () => {
    const ask: MuxAsk = { kind: "permission", text: "read file", id: "a", questions: [] };
    const current = { ask, provider: "claude", state: "waiting" };
    const allow = { askId: "a", decision: "approve" } as const;
    expect(answerRequest(current, allow)).toMatchObject({ askId: "a", answer: { act: "allow" } });
    expect(answerRequest(current, { askId: "a", decision: "deny" })).toMatchObject({ askId: "a", keys: ["escape"] });
    for (const invalid of [{ ask: { ...ask, id: "b" } }, { ask: { ...ask, truncated: true } }, { state: "idle" }, { provider: "codex" }]) {
      expect(() => answerRequest({ ...current, ...invalid }, allow)).toThrow();
    }
    ask.kind = "question";
    ask.questions.push({ text: "which", options: [{ label: "first" }, { label: "second" }] });
    expect(answerRequest(current, { askId: "a", choice: 2 }).answer).toEqual({ act: "choose", label: "second" });
    expect(answerRequest(current, { askId: "a", text: "other" })).toMatchObject({ answer: { act: "own" }, text: "other" });
    for (const invalid of [allow, { askId: "a", choice: 3 }, { askId: "a", choice: 2, text: "other" }]) {
      expect(() => answerRequest(current, invalid)).toThrow();
    }
    ask.questions[0].multi = true;
    expect(() => answerRequest(current, { askId: "a", choice: 1 })).toThrow();
  });
});

describe("an answer's question", () => {
  /** `answer` over a queue that reads the request as `ends`, one for each look; null for a refusal at submit. */
  async function kept(ends: Array<{ status: string; sentAt: Date | null }> | null, failsAfterRow = false): Promise<number> {
    const keys = new Set<string>();
    let row: { id: string } | null = null;
    let looks = 0;
    const pdmux = {
      conversations: { requireActive: async () => ({ id: "c1", organizationId: "o1", hostId: "h1", backend: "native", sessionKey: "s1", sessionCreatedAt: 1, cliId: null, provider: "claude", state: "waiting", ask: { id: "a1", kind: "permission", text: "read", questions: [] } }) },
      agentRegistry: { connectedSince: () => 1, conversationAbility: () => true },
      dataSource: {
        getRepository: () => ({
          insert: async (rows: { key: string }[]) => { for (const each of rows) keys.add(each.key); },
          delete: async (where: { key?: { value: string[] } }) => { for (const each of where.key?.value ?? []) keys.delete(each); },
        }),
      },
      sessionDispatch: {
        submit: async (input: { id: string }) => {
          if (ends === null) throw new Error("refused");
          return (row = { id: input.id });
        },
        find: async () => row,
        waitFor: async () => ({ ...row, ...ends![Math.min(looks++, ends!.length - 1)], createdAt: new Date(), activity: null }),
      },
    } as unknown as PdmuxServices;
    const typing: Typing = {
      session: { user: { id: "u1" } } as Typing["session"],
      caller: { id: "u1", name: "Pat", via: "web" },
      recorded: async (_action, _host, submit) => {
        const made = await submit();
        if (failsAfterRow) throw new Error("the record failed");
        return made;
      },
    };
    await conversationActions(pdmux).answer(typing, "c1", { askId: "a1", decision: "approve", requestId: "11111111-1111-4111-8111-111111111111" }).catch(() => undefined);
    await Bun.sleep(1);
    return keys.size;
  }

  it("[TC-PDMCP-477] is given back only when the agent was certainly never handed the answer", async () => {
    const queued = { status: "queued", sentAt: null };
    expect(await kept(null)).toBe(0);
    expect(await kept([{ status: "refused", sentAt: null }])).toBe(0);
    expect(await kept([queued, { status: "expired", sentAt: null }])).toBe(0);
    expect(await kept([{ status: "done", sentAt: new Date() }])).toBe(2);
    expect(await kept([{ status: "refused", sentAt: new Date() }])).toBe(2);
    expect(await kept([{ status: "needs-attention", sentAt: new Date() }])).toBe(2);
    expect(await kept([queued, { status: "done", sentAt: new Date() }])).toBe(2);
    expect(await kept([queued])).toBe(2);
    expect(await kept([{ status: "done", sentAt: new Date() }], true)).toBe(2);
  });
});
