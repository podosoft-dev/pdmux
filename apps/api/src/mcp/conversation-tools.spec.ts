import { describe, expect, it } from "bun:test";

import { conversationActions } from "../conversations/actions";
import type { ConversationService } from "../conversations/conversations.service";
import type { PdmuxServices } from "../pdmux/pdmux.services";
import { ApiConversationTools } from "./conversation-tools";

/** Starting a chat through the tool: the live tests' agent opens no terminal, so what a start runs on is stood in for. */

const HOST = "11111111-1111-4111-8111-111111111111";

describe("conversation_start", () => {
  it("[TC-PDMCP-460] opens one session and sends one start in the person's name through the key, and the plan opens none", async () => {
    const opened: unknown[] = [];
    const sent: Record<string, unknown>[] = [];
    const audits: { tool: string; metadata?: Record<string, unknown> }[] = [];
    const pdmux = {
      access: { session: async () => ({ homeScope: "org-1" }) },
      fleetSettings: { resolve: async () => ({ automationPaused: false, automatedInputDefault: true }) },
      hosts: {
        getView: async () => ({ label: "build box", online: true, terminal: { nativeSessions: true, dispatch: true }, aiPrograms: { programs: [{ id: "claude" }] } }),
        heartbeatReceivedAt: () => Date.now() + 1_000,
      },
      agentRegistry: { connectedSince: () => 1, conversationAbility: () => true, sendToHost: () => true },
      aiPrograms: { catalog: async () => [] },
      dataSource: { getRepository: () => ({ delete: async () => undefined, insert: async () => undefined }) },
      headlessTerminal: { createSession: async (...asked: unknown[]) => { opened.push(asked); return { sessionId: "new-session" }; } },
      terminalMux: {},
      sessionDispatch: {
        submit: async (input: Record<string, unknown>) => { sent.push(input); return { id: "d1" }; },
        waitFor: async () => ({ id: "d1", status: "done", createdAt: new Date(), activity: null }),
      },
    } as unknown as PdmuxServices;
    // The app flag is read from the database, which this test has none of.
    const actions = conversationActions(pdmux, async () => true);
    const tools = new ApiConversationTools(
      { keyId: "k1", keyName: "deploy", userId: "u1", organizationId: "org-1", effectiveTier: "operate" },
      {
        tools: { actions, service: {} as ConversationService },
        permitted: async () => ({ id: "p1", name: "conversations:use", expiresAt: new Date() }),
        nameOf: async () => "Pat",
        audit: (entry) => audits.push(entry),
      },
    );
    const input = { hostId: HOST, provider: "claude" as const, name: "work" };
    const request = "22222222-2222-4222-8222-222222222222";

    const plan = await tools.startPlan(input, request);
    expect([opened, sent]).toEqual([[], []]);
    expect(plan).toMatchObject({ willDestroy: [{ label: "build box" }], retryWith: { ...input, requestId: request, confirm: true } });

    const done = (await tools.start(input, request)) as { target: unknown; dispatch: unknown };
    expect(done.target).toEqual({ backend: "native", sessionKey: "new-session", hostId: HOST });
    expect(opened).toEqual([[{ scopeId: "org-1", userId: "u1", userName: "Pat (API key deploy)" }, HOST, "work"]]);
    expect(sent).toMatchObject([{ action: "start", caller: { id: "u1", name: "Pat (API key deploy)", via: "mcp" } }]);
    expect(audits.at(-1)).toMatchObject({ tool: "conversation_start", metadata: { dispatchId: "d1", confirmed: true, permission: { name: "conversations:use" } } });
  });
});
