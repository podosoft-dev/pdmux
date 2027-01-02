import type { PdmuxServices } from "../pdmux/pdmux.services";
import { AppException } from "../common/app-exception";
import { Elysia } from "elysia";
import { renderError } from "../app";
import { ServiceRegistry, type AppContext } from "../core/services";
import { PDMUX } from "../pdmux/pdmux.services";
import { conversationCaller, conversationsPlugin } from "./conversations.http";
import { randomUUID } from "node:crypto";
import { agentLocalRequestSchema } from "@pdmux/protocol";
import { AgentLocalService } from "../agents/agent-local.service";
import { Host } from "../hosts/host.entity";
import { registerConversationOperations } from "./conversations-local";
import { afterEach, describe, expect, it } from "bun:test";
import { claimsHarness, HOST_A, ORG, OTHER_ORG, tmux, type ClaimsHarness } from "../claims/testing/claims-harness";
import { AccessService, accessDependencies } from "../fleet/access";
import { ConversationService } from "./conversations.service";
import { ConversationMessage } from "./conversation.entity";
import { MESSAGES_PAGE } from "./retention";

const who = { user: { id: "pat", role: "user" }, session: { activeOrganizationId: ORG } };
const admin = { ...who, user: { id: "owner", role: "admin" } };
const target = { hostId: HOST_A, backend: "tmux", sessionKey: "$3", provider: "claude" } as const;
const caller = { ...target, hostLabel: "host", organizationId: ORG };
const event = { createdAt: 123, provider: "claude", conversationId: "cli-1", role: "user", eventId: "post-1" } as const;
const text = "a private prompt";
const reported = (createdAt: number) => [{ ...tmux("$3"), createdAt, activity: { state: "idle", profile: "claude", source: "hook", conversation: { id: "cli-1" } } }];
let h: ClaimsHarness;
afterEach(async () => { if (h?.db.isInitialized) await h.close(); });

async function setup(): Promise<ConversationService> {
  h = await claimsHarness();
  await h.report(HOST_A, reported(123));
  const access = new AccessService(accessDependencies(h.db, () => undefined, async () => false));
  return new ConversationService(h.db, access, { isConnected: () => true, conversationAbility: () => true }, () => h.clock.now);
}

describe("Conversations", () => {
  it("[TC-PDCOORD-224] requires a live connection, one probe per event and the same CLI and session on both frames", async () => {
    const service = await setup();
    expect(await service.probe(caller, event)).toBeNull();
    const { id } = await service.connect(who, target);
    const write = { ...event, id, text };
    expect(await service.append(caller, write)).toBe(false);
    expect(await service.probe(caller, { ...event, conversationId: "cli-2" })).toBeNull();
    expect(await service.probe(caller, event)).toEqual({ id });
    expect(await service.append(caller, { ...write, role: "assistant" })).toBe(false);
    expect(await service.append(caller, write)).toBe(true);
    expect(await service.probe(caller, event)).toBeNull();
    expect(await service.append(caller, write)).toBe(false);
    const answer = { ...event, role: "assistant" as const, eventId: "answer-1" };
    await service.probe(caller, answer);
    await service.append(caller, { ...answer, id, text: "reply" });
    expect((await service.detail(who, id)).messages).toMatchObject([{ role: "user", text }, { role: "assistant", text: "reply" }]);
    await h.report(HOST_A, reported(124));
    expect(await service.probe(caller, event)).toBeNull();
    await expect(service.requireActive(who, id)).rejects.toThrow();
    expect((await service.detail(who, id)).conversation.connected).toBe(false);
  });

  it("[TC-PDCOORD-224] rechecks the owner and operator when reading or disconnecting and revokes probes immediately", async () => {
    const service = await setup();
    const other = { ...who, session: { activeOrganizationId: OTHER_ORG } };
    await expect(service.connect(other, target)).rejects.toThrow();
    const { id } = await service.connect(who, target);
    await expect(service.detail(other, id)).rejects.toThrow();
    await expect(service.disconnect(other, id)).rejects.toThrow();
    expect(await service.probe({ ...caller, organizationId: OTHER_ORG }, event)).toBeNull();
    expect(await service.probe(caller, event)).toEqual({ id });
    await service.disconnect(who, id);
    expect(await service.append(caller, { ...event, id, text })).toBe(false);
    expect(await service.probe(caller, event)).toBeNull();
    expect((await service.detail(who, id)).messages).toEqual([]);
  });

  it("[TC-PDCOORD-225] lists metadata alone and expires messages by the owner's retention even before the sweep", async () => {
    const service = await setup();
    const { id } = await service.connect(who, target);
    await service.probe(caller, event);
    await service.append(caller, { ...event, id, text });
    const list = await service.list(who);
    expect(list).toMatchObject({ retentionDays: 30, canManage: false, conversations: [{ id, lastRole: "user" }] });
    expect(JSON.stringify(list)).not.toContain(text);
    await expect(service.setRetention(who, 1)).rejects.toThrow();
    await service.setRetention(admin, 1);
    expect((await service.list({ ...admin, session: { activeOrganizationId: OTHER_ORG } })).retentionDays).toBe(30);
    h.clock.now += 86_400_000;
    expect((await service.detail(who, id)).messages).toEqual([]);
    await service.sweep();
    expect(await h.db.getRepository(ConversationMessage).count()).toBe(0);
  });
});

describe("Which conversation of the CLI a chat keeps", () => {
  it("[TC-PDCOORD-382] is one mark for two chats of one conversation, another for another, and none while nothing has named it", async () => {
    const service = await setup();
    const chat = async (conversationId: string) => {
      await h.report(HOST_A, reported(123).map((s) => ({ ...s, activity: { ...s.activity, conversation: { id: conversationId } } })));
      const { id } = await service.connect(who, target);
      const said = { ...event, conversationId, eventId: randomUUID() };
      await service.probe(caller, said);
      expect(await service.append(caller, { ...said, id, text })).toBe(true);
      const { conversation } = (await service.detail(who, id)).conversation;
      await service.disconnect(who, id);
      return conversation;
    };
    const marks = [await chat("cli-1"), await chat("cli-1"), await chat("cli-2")];
    expect(marks[0]).toMatch(/^[0-9a-f]{16}$/);
    expect(marks[1]).toBe(marks[0]!);
    expect(marks[2]).not.toBe(marks[0]!);
    await h.report(HOST_A, reported(123).map((s) => ({ ...s, activity: { state: "idle", profile: "claude", source: "hook" } })));
    const { id } = await service.connect(who, target);
    expect((await service.detail(who, id)).conversation.conversation).toBeUndefined();
  });
});

describe("Conversation local operations", () => {
  it("[TC-PDCOORD-225] never sends prompt text back to the agent and lists only the current question's identity", async () => {
    const service = await setup();
    const frames: unknown[] = [];
    const local = new AgentLocalService({ getById: (id) => h.db.getRepository(Host).findOneBy({ id }) }, (_, frame) => {
      frames.push(frame);
      return true;
    });
    registerConversationOperations(local, service);
    const op = (op: string, payload: unknown) => local.handle(HOST_A, agentLocalRequestSchema.parse({
      op, requestId: randomUUID(), session: { backend: "tmux", tmuxId: "$3" }, conversation: payload,
    }));
    expect((await op("conversationProbe", event)).conversation).toBeUndefined();
    const { id } = await service.connect(who, target);
    expect((await op("conversationProbe", event)).conversation).toEqual({ id });
    expect((await op("conversationAppend", { ...event, text, id })).code).toBe("ok");
    const ask = { id: "ask-1", kind: "permission", text, questions: [] };
    await h.report(HOST_A, reported(123).map((s) => ({ ...s, activity: { ...s.activity, state: "waiting", ask } })));
    const list = await service.list(who);
    expect(list.conversations[0]).toMatchObject({ askId: ask.id, askKind: ask.kind });
    expect(JSON.stringify([frames, list])).not.toContain(text);
    expect((await service.detail(who, id)).conversation.ask).toMatchObject(ask);
  });

  it("[TC-PDCOORD-224] pages tied messages in insertion order, without repeating the oldest item or crossing a conversation", async () => {
    const service = await setup();
    const { id } = await service.connect(who, target);
    await h.db.getRepository(ConversationMessage).insert(Array.from({ length: 101 }, (_, n) => ({
      id: randomUUID(), role: "assistant" as const, createdAt: new Date(h.clock.now), text: String(n), conversationId: id, eventId: String(n),
    })));
    const first = await service.detail(who, id);
    expect(first.messages.map((m) => m.text)).toEqual(Array.from({ length: 100 }, (_, n) => String(n + 1)));
    const last = await service.detail(who, id, first.next!);
    expect(last.messages.map((m) => m.text)).toEqual(["0"]);
    expect(last.next).toBeNull();
    await service.disconnect(who, id);
    const newer = await service.connect(who, target);
    await expect(service.detail(who, newer.id, first.next!)).rejects.toThrow();
  });
});

describe("[TC-PDCOORD-418] a reader may ask for a smaller page of a chat", () => {
  async function route() {
    const service = await setup();
    const { id } = await service.connect(who, target);
    await h.db.getRepository(ConversationMessage).insert(Array.from({ length: MESSAGES_PAGE + 5 }, (_, n) => ({
      id: randomUUID(), role: "assistant" as const, createdAt: new Date(h.clock.now), text: String(n), conversationId: id, eventId: String(n),
    })));
    const services = new ServiceRegistry();
    services.register(PDMUX, { database: { assertReady: () => undefined }, auth: { requireSession: async () => who }, conversations: service } as unknown as PdmuxServices);
    const plugin = new Elysia()
      .onError(({ code, error, path, set }) => (error instanceof AppException ? renderError(code, error, path, set) : undefined))
      .use(conversationsPlugin({ services } as AppContext));
    const ask = async (query: string): Promise<{ status: number; json: Awaited<ReturnType<ConversationService["detail"]>> & { error?: { code: string } } }> => {
      const response = await plugin.handle(new Request(`http://pdmux.test/conversations/${id}${query}`));
      return { status: response.status, json: (await response.json()) as never };
    };
    return { ask };
  }

  it("[TC-PDCOORD-418] answers without a size as before, and with one that many, from which the next page goes on", async () => {
    const { ask } = await route();
    const whole = (await ask("")).json;
    expect([whole.messages.length, Object.keys(whole).sort()]).toEqual([MESSAGES_PAGE, ["conversation", "messages", "next", "outgoing"]]);
    const first = (await ask("?limit=20")).json;
    expect(first.messages).toEqual(whole.messages.slice(-20));
    expect(Date.parse(first.keptSince ?? "")).toBeLessThan(h.clock.now);
    const rest = (await ask(`?limit=${MESSAGES_PAGE}&before=${first.next}`)).json;
    expect([rest.messages.map((one) => one.text), rest.next]).toEqual([Array.from({ length: MESSAGES_PAGE - 15 }, (_, n) => String(n)), null]);
  });

  it("[TC-PDCOORD-418] refuses a size past the limit, and what is no size", async () => {
    const { ask } = await route();
    for (const limit of [String(MESSAGES_PAGE + 1), "0", "-1", "1.5", "all", ""]) {
      const { status, json } = await ask(`?limit=${limit}`);
      expect([limit, status, json.error?.code]).toEqual([limit, 400, "VALIDATION_ERROR"]);
    }
  });
});

describe("Conversation admission", () => {
  it("[TC-PDCOORD-224] denies every key tier without conversations:use, including an account session resolved from a key", async () => {
    const request = new Request("http://pdmux.test/conversations");
    const none = async (): Promise<never> => { throw new AppException("API_KEY_FORBIDDEN", "missing permission", 403); };
    const identify = (session: unknown) => conversationCaller({ auth: { requireSession: async () => session }, keyPermissions: { require: none } } as unknown as PdmuxServices, request);
    expect(await identify(who)).toEqual({ session: who, used: null });
    for (const tier of ["read", "write", "admin"]) {
      await expect(identify({ ...admin, apiKey: { keyId: "key", tier } })).rejects.toThrow();
      await expect(identify({ ...admin, session: { ...admin.session, apiKey: { id: "key", tier } } })).rejects.toThrow();
    }
  });

  it("[TC-PDCOORD-224] an old agent, a different program or a missing creation time grants no collection", async () => {
    const service = await setup();
    const access = new AccessService(accessDependencies(h.db, () => undefined, async () => false));
    const old = new ConversationService(h.db, access, { isConnected: () => true, conversationAbility: () => false });
    await expect(old.connect(who, target)).rejects.toThrow();
    await expect(service.connect(who, { ...target, provider: "opencode" })).rejects.toThrow();
    await h.report(HOST_A, [tmux("$3")]);
    await expect(service.connect(who, target)).rejects.toThrow();
    expect((await service.list(who)).conversations).toEqual([]);
  });
});
