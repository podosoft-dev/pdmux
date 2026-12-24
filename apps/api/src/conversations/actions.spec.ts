import { describe, expect, it } from "bun:test";
import { DISPATCH_TEXT_MAX, type MuxAsk } from "@pdmux/protocol";
import { claimsHarness } from "../claims/testing/claims-harness";
import { answerRequest, reserve, sendRequest } from "./actions";
import { ConversationRequest } from "./conversation-request.entity";

describe("Conversation input", () => {
  it("[TC-PDCOORD-226] sends only plain prompts at an idle CLI and guards both the occurrence and the request", async () => {
    const idle = { state: "idle", provider: "claude" };
    expect(sendRequest(idle, "first\nsecond")).toEqual({ text: "first\nsecond", submit: true });
    for (const state of ["draft", "waiting", "busy", "offline", "ended", "unknown"]) {
      expect(() => sendRequest({ ...idle, state }, "hello")).toThrow();
    }
    for (const text of [" ", " \n/exit", "!shell", "x\x1b", "x\r", "é".repeat(DISPATCH_TEXT_MAX)]) {
      expect(() => sendRequest(idle, text)).toThrow();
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
