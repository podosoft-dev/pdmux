import { afterEach, describe, expect, it } from "bun:test";
import type { SessionRef } from "@pdmux/mcp";
import type { AgentLocalRequest, AgentLocalResult, MuxSession } from "@pdmux/protocol";
import { AppException } from "@podosoft/podokit-contracts";
import { Elysia } from "elysia";

import { AgentLocalService, NOTE_COUNTS_PER_SESSION_WINDOW } from "../agents/agent-local.service";
import type { AuthSession } from "../auth/auth.service";
import { claimSessionOf } from "../claims/claims.http";
import { ClaimCheckDto, ClaimReleaseDto } from "../claims/dto/claim.dto";
import { HOST_A, NATIVE_1, ORG } from "../claims/testing/claims-harness";
import { dto } from "../common/dto";
import type { ConversationActions } from "../conversations/actions";
import { connectTarget, conversationsPlugin } from "../conversations/conversations.http";
import { ConversationService } from "../conversations/conversations.service";
import { ServiceRegistry, type AppContext } from "../core/services";
import { accessDependencies, AccessService } from "../fleet/access";
import { Host } from "../hosts/host.entity";
import { ApiConversationTools } from "../mcp/conversation-tools";
import { controlHarness, type ControlHarness } from "../mcp/testing/session-control-harness";
import { NoteAckDto } from "../notes/dto/note.dto";
import { PDMUX, type PdmuxServices } from "../pdmux/pdmux.services";
import { MuxHistoryDto, MuxRenameDto } from "../terminal/dto/terminal-mux.dto";
import { withSessionId } from "../terminal/session-id";
import { cleanEngineRuns, HOST, ORG as OWNERS } from "../workflows/engine-run.fixture";
import { heldSession, NATIVE_SESSION, stopHeldSessions, twoPrompts } from "../workflows/held-session.fixture";
import { AutomationSlot } from "./automation-slot.entity";
import { automationHttpPlugin } from "./automation.http";
import { SessionAutomationChoice } from "./session-automation-choice.entity";
import { SessionDispatch } from "./session-dispatch.entity";
import type { SessionDispatchService } from "./session-dispatch.service";

/** A native session's id names one session however it is spelled: its switch, its lease and its limits are one. */

const UPPER = NATIVE_1.toUpperCase();
const MIXED = NATIVE_1.replace("aaaa", "AaAa");
const SPELLINGS = [NATIVE_1, UPPER, MIXED];
const OFF = "SESSION_AUTOMATION_OFF";

const open: ControlHarness[] = [];
afterEach(async () => {
  for (const h of open.splice(0)) {
    h.dispatch.stop();
    await h.close();
  }
  stopHeldSessions();
  await cleanEngineRuns();
});

async function fleet(): Promise<ControlHarness> {
  const h = await controlHarness("admin");
  open.push(h);
  h.engines.push({ id: NATIVE_1, name: "agent", lines: ["$ "], screenOnly: false });
  h.panes.push({ id: "$3", name: "build", history: [], screen: ["$ "], alternate: false }, { id: "$4", name: "BUILD", history: [], screen: ["$ "], alternate: false });
  await h.beat(HOST_A);
  return h;
}

type Post = (action: string, body: Record<string, unknown>) => Promise<string>;

/** The real session routes over `dispatch`; answers the refusal's code, or the status. */
function rest(dispatch: SessionDispatchService, scope: string, hostId: string): Post {
  const login = { user: { id: "user-1", name: "Pat" }, session: { activeOrganizationId: scope } } as unknown as AuthSession;
  const services = new ServiceRegistry();
  services.register(PDMUX, {
    database: { assertReady: (): void => undefined },
    auth: { requireSession: async () => login, session: async () => login },
    audit: { recordRequest: async () => undefined },
    access: { session: async () => ({ homeScope: scope, level: "home", via: "own" }) },
    sessionDispatch: dispatch,
    aiPrograms: { catalog: async () => [] },
  } as unknown as PdmuxServices);
  const app = new Elysia()
    .onError(({ error, set }) => {
      if (!(error instanceof AppException)) return undefined;
      set.status = error.statusCode;
      return { error: { code: error.code } };
    })
    .use(automationHttpPlugin({ services } as AppContext));
  return async (action, body) => {
    const response = await app.handle(new Request(`http://localhost/terminal/${hostId}/sessions/${action}`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
    }));
    const answer = (await response.json()) as { error?: { code: string } };
    return answer.error?.code ?? String(response.status);
  };
}

const native = (sessionId: string): { backend: "native"; sessionId: string } => ({ backend: "native", sessionId });
const ref = (sessionId: string): SessionRef => ({ hostId: HOST_A, ...native(sessionId) });

async function codeOf(asked: Promise<unknown>): Promise<string> {
  try {
    await asked;
    return "ok";
  } catch (error) {
    return (error as { code?: string }).code ?? String(error);
  }
}

const restDoors = (post: Post, id: string): Record<string, () => Promise<string>> => ({
  send: () => post("send", { ...native(id), text: "hi", waitMs: 0 }),
  keys: () => post("keys", { ...native(id), keys: ["enter"], waitMs: 0 }),
  start: () => post("start", { ...native(id), program: "claude", permissionMode: "default", waitMs: 0 }),
  screen: () => post("screen", { ...native(id), waitMs: 0 }),
  lease: () => post("lease", native(id)),
});
const mcpDoors = ({ gateway }: ControlHarness, id: string): Record<string, () => Promise<string>> => ({
  session_send: () => codeOf(gateway.sessionSend(ref(id), { text: "hi", submit: true })),
  session_send_keys: () => codeOf(gateway.sessionSendKeys(HOST_A, id, ["enter"])),
  session_start_agent: () => codeOf(gateway.sessionStart(ref(id), { program: "claude", permissionMode: "default" })),
  session_screen: () => codeOf(gateway.sessionScreen(ref(id), {})),
  session_lease: () => codeOf(gateway.sessionLease(ref(id), 600)),
  session_history: () => codeOf(gateway.sessionHistory(ref(id), 10)),
  session_rename: () => codeOf(gateway.sessionRename(ref(id), "other")),
  session_terminate: () => codeOf(gateway.sessionTerminatePlan(ref(id))),
});

async function answers(doors: Record<string, () => Promise<string>>): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const [name, ask] of Object.entries(doors)) out[name] = await ask();
  return out;
}
const all = (doors: object, code: string): Record<string, string> => Object.fromEntries(Object.keys(doors).map((name) => [name, code]));

describe("a session a person switched off", () => {
  for (const off of SPELLINGS) {
    it(`[TC-PDAUTO-898] switched off as ${off}, it refuses every route and tool in every spelling`, async () => {
      const h = await fleet();
      const post = rest(h.dispatch, ORG, HOST_A);
      expect(await post("automation", { ...native(off), enabled: false })).toBe("200");
      for (const id of SPELLINGS) {
        const [routes, tools] = [restDoors(post, id), mcpDoors(h, id)];
        expect(await answers(routes)).toEqual(all(routes, OFF));
        expect(await answers(tools)).toEqual(all(tools, OFF));
      }
      expect(await h.db.getRepository(SessionDispatch).count()).toBe(0);
      expect((await h.db.getRepository(SessionAutomationChoice).find()).map((row) => row.sessionKey)).toEqual([NATIVE_1]);
    });
  }

  it("[TC-PDAUTO-898] the tool's switch is the same one", async () => {
    const h = await fleet();
    expect(await h.gateway.sessionAutomationSet(ref(UPPER), { enabled: false })).toMatchObject({ enabled: false });
    expect(await rest(h.dispatch, ORG, HOST_A)("send", { ...native(NATIVE_1), text: "hi", waitMs: 0 })).toBe(OFF);
  });

  it("[TC-PDAUTO-898] a workflow's next prompt is refused, however the switch spelled the session", async () => {
    const h = await heldSession({}, { native: true });
    const run = await h.start(twoPrompts());
    expect(h.prompts()).toEqual(["Fix the test"]);
    expect(await rest(h.dispatches, OWNERS, HOST)("automation", { ...native(NATIVE_SESSION.sessionKey.toUpperCase()), enabled: false })).toBe("200");
    await h.turnEnds();
    await h.settleAll();
    expect(h.prompts()).toEqual(["Fix the test"]);
    expect((await h.steps(run.id)).get("second")?.status).not.toBe("succeeded");
  });
});

describe("one lease and one turn at a time", () => {
  it("[TC-PDAUTO-899] a lease taken in one spelling holds the session in the others", async () => {
    for (const taken of SPELLINGS) {
      const h = await fleet();
      const post = rest(h.dispatch, ORG, HOST_A);
      expect(await post("lease", native(taken))).toBe("201");
      for (const id of SPELLINGS) {
        expect(await post("lease", native(id))).toBe("SESSION_LEASED");
        expect(await post("send", { ...native(id), text: "hi", waitMs: 0 })).toBe("SESSION_LEASED");
        expect(await codeOf(h.gateway.sessionLease(ref(id), 600))).toBe("SESSION_LEASED");
        expect(await codeOf(h.gateway.sessionSend(ref(id), { text: "hi", submit: true }))).toBe("SESSION_LEASED");
      }
      expect(await h.db.getRepository(AutomationSlot).count({ where: { kind: "lease" } })).toBe(1);
    }
  });

  it("[TC-PDAUTO-899] a second request waits for the first, though it spells the session otherwise", async () => {
    const h = await fleet();
    const post = rest(h.dispatch, ORG, HOST_A);
    for (const [text, id] of [["one", UPPER], ["two", NATIVE_1]] as const) {
      expect(await post("send", { ...native(id), text, waitMs: 0 })).toBe("202");
      h.clock.now += 1000;
    }
    const rows = h.db.getRepository(SessionDispatch);
    // The later one is asked first: it is not the session's turn until the earlier one has ended.
    for (const text of ["two", "one", "two"]) await h.dispatch.run({ id: (await rows.find()).find((row) => row.request?.text === text)?.id });
    expect(Object.fromEntries((await rows.find()).map((row) => [row.request?.text, row.status]))).toEqual({ one: "sent", two: "queued" });
  });

  it("[TC-PDAUTO-900] switched off through its host's id in upper case, a session loses its lease", async () => {
    const h = await fleet();
    const hostId = "abcdabcd-abcd-4abc-8abc-abcdabcdabcd";
    await h.db.getRepository(Host).insert({ id: hostId, organizationId: ORG, label: "build-03" });
    await h.beat(hostId);
    expect(await rest(h.dispatch, ORG, hostId)("lease", native(NATIVE_1))).toBe("201");
    const changed: string[] = [];
    h.dispatch.onChange((id) => changed.push(id));
    expect(await rest(h.dispatch, ORG, hostId.toUpperCase())("automation", { ...native(NATIVE_1), enabled: false })).toBe("200");
    expect(await h.db.getRepository(AutomationSlot).count({ where: { kind: "lease" } })).toBe(0);
    expect(changed).toEqual([hostId]);
  });

  it("[TC-PDAUTO-899] a session's own budget of local questions is one", async () => {
    const local = new AgentLocalService({ getById: async () => ({ id: HOST_A, label: "build", organizationId: ORG }) }, () => true);
    const callers: string[] = [];
    local.register("noteList", async (caller) => {
      callers.push(caller.sessionKey);
      return { code: "ok", message: "" } as Awaited<ReturnType<Parameters<AgentLocalService["register"]>[1]>>;
    });
    const ask = (sessionId: string): Promise<AgentLocalResult> =>
      local.handle(HOST_A, { requestId: "r", op: "noteList", session: native(sessionId), noteList: { limit: 0 } } as unknown as AgentLocalRequest);
    for (let i = 0; i < NOTE_COUNTS_PER_SESSION_WINDOW; i++) expect((await ask(SPELLINGS[i % SPELLINGS.length]!)).code).toBe("ok");
    for (const id of SPELLINGS) expect((await ask(id)).code).toBe("LOCAL_RATE_LIMITED");
    expect(new Set(callers)).toEqual(new Set([NATIVE_1]));
  });
});

/** A conversation service over a host that reports one native session with a CLI in it. */
async function chats(): Promise<ConversationService> {
  const h = await fleet();
  await h.report(HOST_A, [{
    name: "agent", backend: "native", sessionId: NATIVE_1, attached: 0, windows: 1, createdAt: 123,
    activity: { state: "idle", profile: "claude", source: "hook", conversation: { id: "cli-1" } },
  } as MuxSession]);
  const access = new AccessService(accessDependencies(h.db, () => undefined, async () => false));
  return new ConversationService(h.db, access, { isConnected: () => true, conversationAbility: () => true }, () => h.clock.now);
}

const chat = { hostId: HOST_A, backend: "native" as const, sessionKey: UPPER, provider: "claude" as const };

const chatTools = (service: ConversationService): ApiConversationTools => new ApiConversationTools(
  { keyId: "k1", keyName: "deploy", userId: "pat", organizationId: ORG, effectiveTier: "operate" },
  {
    tools: { service, actions: {} as ConversationActions },
    permitted: async () => ({ id: "p1", name: "conversations:use", expiresAt: new Date() }),
    nameOf: async () => "Pat",
    audit: () => undefined,
  },
);

describe("what names a session elsewhere", () => {
  it("[TC-PDAUTO-898] a chat is connected over REST to the session named in upper case", async () => {
    const login = { user: { id: "pat", role: "user" }, session: { activeOrganizationId: ORG } } as unknown as AuthSession;
    const services = new ServiceRegistry();
    services.register(PDMUX, {
      database: { assertReady: (): void => undefined },
      auth: { requireSession: async () => login },
      conversations: await chats(),
    } as unknown as PdmuxServices);
    const response = await new Elysia().use(conversationsPlugin({ services } as AppContext)).handle(new Request("http://localhost/conversations", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(chat),
    }));
    expect(response.status).toBe(200);
  });

  it("[TC-PDAUTO-898] the tool's plan to connect a chat finds the session named in upper case", async () => {
    expect(await codeOf(chatTools(await chats()).connectPlan(chat))).toBe("ok");
  });

  it("[TC-PDAUTO-898] the tool connects a chat to the session named in upper case", async () => {
    expect(await codeOf(chatTools(await chats()).connect(chat))).toBe("ok");
  });

  it("[TC-PDAUTO-898] claims, notes, conversations, control bodies and terminal frames read it in the one spelling", () => {
    const named = { hostId: HOST_A, ...native(UPPER) };
    const key = { hostId: HOST_A, backend: "native" as const, sessionKey: NATIVE_1 };
    expect(claimSessionOf(dto(ClaimCheckDto, { ...named, repo: "r" }))).toEqual(key);
    expect(claimSessionOf(dto(ClaimReleaseDto, named))).toEqual(key);
    expect(claimSessionOf(dto(NoteAckDto, { ...named, all: true }))).toEqual(key);
    expect(connectTarget({ ...key, sessionKey: UPPER })).toEqual(key);
    expect(dto(MuxRenameDto, { ...native(UPPER), name: "Work" })).toMatchObject({ sessionId: NATIVE_1, name: "Work" });
    expect(dto(MuxHistoryDto, { ...native(UPPER), session: "Work" })).toMatchObject({ sessionId: NATIVE_1, session: "Work" });
    expect(withSessionId({ type: "session-control", termId: "a", action: "history", sessionId: UPPER })).toMatchObject({ sessionId: NATIVE_1 });
    expect(() => dto(MuxRenameDto, { ...native("NOT-AN-ID"), name: "Work" })).toThrow();
  });

  it("[TC-PDAUTO-898] tmux sessions whose names differ only in case stay two", async () => {
    const h = await fleet();
    const post = rest(h.dispatch, ORG, HOST_A);
    expect(await post("automation", { backend: "tmux", tmuxId: "$3", session: "build", enabled: false })).toBe("200");
    expect(await post("send", { backend: "tmux", tmuxId: "$3", session: "build", text: "hi", waitMs: 0 })).toBe(OFF);
    expect(await post("send", { backend: "tmux", tmuxId: "$4", session: "BUILD", text: "hi", waitMs: 0 })).toBe("202");
    // Even a tmux name that looks like an id: tmux itself takes any name.
    for (const name of ["build", "BUILD", UPPER]) {
      expect(connectTarget({ hostId: HOST_A, backend: "tmux", sessionKey: name }).sessionKey).toBe(name);
      expect(withSessionId({ type: "open", termId: "a", target: { kind: "session", backend: "tmux", session: name, cols: 80, rows: 24 } })).toMatchObject({ target: { session: name } });
    }
    expect(["build", "BUILD"].map((session) => dto(MuxHistoryDto, { backend: "tmux", session }).session)).toEqual(["build", "BUILD"]);
  });
});
