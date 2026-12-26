import { randomUUID } from "node:crypto";
import { WebSocket } from "ws";
import { agentDownstreamSchema, agentUpstreamSchema } from "@pdmux/protocol";
import type { APIRequestContext, Browser, Page } from "@playwright/test";
import { text } from "../helpers/catalogue";
import { ready } from "../helpers/pdmux-hydration";
import { readLayout, writeLayout } from "../helpers/pdmux-layout";
import { continueRoute, fetchRoute } from "../helpers/pdmux-route";
import { expect, test as base } from "../helpers/pdmux-test";

// A prompt sent from the chat, on the real server and the real screen. Only the host is made up: a socket on a
// throwaway host that reports one claude session, takes `inlet` dispatches, and sends what the agent's hook would
// send (`conversationProbe`, then `conversationAppend`). Nothing is written to the database.
// @exclusive: it turns the server-wide `automationEnabled` flag on, and puts it back.

/** The agent repeats its report; the server takes a session it has not heard of for a while as stale. */
const BEAT_MS = 5_000;
/**
 * Long enough to say that nothing comes. The server hands a waiting prompt over on the report that changed the
 * session, and in the second test that takes well under a second from the report to the dispatch.
 */
const NOTHING_MS = 3_000;

/** A way in that is gone may come back: the server waits a while before it types. */
const TYPED_MS = 45_000;

const WORDS = {
  send: text("en", "chatComposer.sendAi"),
  queuedBusy: text("en", "chatComposer.queuedBusy"),
  reviewed: text("en", "conversations.reviewed"),
  waiting: text("en", "chat.outgoing.waiting"),
  delivered: text("en", "chat.outgoing.delivered"),
  failed: text("en", "chat.outgoing.failed"),
  withdraw: text("en", "chat.outgoing.withdraw"),
  tooLate: text("en", "chat.outgoing.tooLate"),
  reuse: text("en", "chat.outgoing.reuse"),
  sessionEnded: text("en", "chat.outgoing.sessionEnded"),
  whileWorking: text("en", "chat.outgoing.working"),
  whileDraft: text("en", "chatComposer.queuedDraft"),
};

interface Handed {
  commandId: string;
  text?: string;
  inlet?: boolean;
}

interface Say {
  state: "idle" | "busy";
  /** Absent: the session has no way of its own to take a prompt. */
  takesPrompts?: boolean;
  /** The CLI's own conversation; another one is a restarted AI. */
  cliId?: string;
}

interface FakeHost {
  hostId: string;
  sessionKey: string;
  /** Every dispatch the server sent. */
  dispatched: Handed[];
  /** Reports the session as it now is, and waits until the server has it. */
  report(say: Say): Promise<void>;
  /** What the hook of the CLI reports: one prompt it was given. */
  record(prompt: string): Promise<void>;
  /** Connects a chat to the session, as a person does; returns its id. */
  connect(): Promise<string>;
  close(): Promise<void>;
}

async function fakeHost(request: APIRequestContext, baseURL: string): Promise<FakeHost> {
  const label = `e2e-chat-outgoing-${Date.now()}`;
  const created = await request.post("/api/hosts", { data: { label } });
  expect(created.ok(), await created.text()).toBe(true);
  const { id: hostId } = (await created.json()) as { id: string };
  const minted = await request.post(`/api/hosts/${hostId}/tokens`, { data: { name: "chat-outgoing-test" } });
  expect(minted.ok(), "mint an ephemeral test credential").toBe(true);
  const { token } = (await minted.json()) as { token: string };

  const url = new URL("/agent/ws", baseURL);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  const socket = new WebSocket(url, { headers: { "x-api-key": token } });
  const send = (value: unknown): void => socket.send(JSON.stringify(agentUpstreamSchema.parse(value)));
  const now = (): number => Math.floor(Date.now() / 1000);

  const sessionKey = randomUUID();
  const createdAt = now() - 60;
  const dispatched: Handed[] = [];
  const answers = new Map<string, (result: { code: string; conversation?: { id: string } }) => void>();
  let welcomed = false;
  let current: Record<string, unknown> | null = null;
  let cliId = "cli-one";
  let since = createdAt;

  socket.on("open", () => send({ type: "hello", hello: {
    protocolVersion: 1, agentVersion: "9.9.9", hostname: "test-agent", os: "linux", arch: "amd64", capabilities: [],
    conversation: true, terminal: { nativeSessions: true, screenProtocol: 1, dispatch: true },
    aiPrograms: { checkedAt: createdAt, programs: [{ id: "claude", version: "2.0.0" }] },
  } }));
  socket.on("message", (raw) => {
    const parsed = agentDownstreamSchema.safeParse(JSON.parse(raw.toString()) as unknown);
    if (!parsed.success) return;
    const frame = parsed.data;
    if (frame.type === "welcome") welcomed = true;
    if (frame.type === "ping") send({ type: "pong", ts: now() });
    if (frame.type === "localResult") answers.get(frame.result.requestId)?.(frame.result);
    if (frame.type === "dispatch") {
      dispatched.push(frame.dispatch);
      send({ type: "dispatchResult", result: { commandId: frame.dispatch.commandId, code: "ok", message: "", lines: [] } });
    }
  });
  await expect.poll(() => welcomed, { timeout: 10_000 }).toBe(true);

  const beat = (): void => {
    if (current && socket.readyState === WebSocket.OPEN) send({ type: "heartbeat", heartbeat: { ts: now(), sessions: [current] } });
  };
  const timer = setInterval(beat, BEAT_MS);

  const report = async (say: Say): Promise<void> => {
    cliId = say.cliId ?? cliId;
    const stamp = (since += 1);
    current = {
      name: "chat agent", backend: "native", sessionId: sessionKey, createdAt, attached: 0, windows: 1,
      activity: {
        state: say.state, source: "hook", program: "claude", since: stamp, conversation: { id: cliId },
        ...(say.takesPrompts === undefined ? {} : { takesPrompts: say.takesPrompts }),
      },
    };
    beat();
    await expect.poll(async () => {
      const host = (await (await request.get(`/api/hosts/${hostId}`)).json()) as { sessions?: { activity?: { since?: number } }[] };
      return host.sessions?.[0]?.activity?.since;
    }, { message: "the server has the report" }).toBe(stamp);
  };

  const ask = (op: string, conversation: Record<string, unknown>): Promise<{ code: string; conversation?: { id: string } }> => {
    const requestId = randomUUID();
    const answer = new Promise<{ code: string; conversation?: { id: string } }>((done) => answers.set(requestId, done));
    send({ type: "local", local: { requestId, op, session: { backend: "native", sessionId: sessionKey }, conversation } });
    return answer;
  };

  return {
    hostId,
    sessionKey,
    dispatched,
    report,
    async record(prompt) {
      const turn = { provider: "claude", conversationId: cliId, createdAt, eventId: randomUUID(), role: "user" };
      const probe = await ask("conversationProbe", turn);
      expect(probe.code, "the server takes this turn").toBe("ok");
      expect(probe.conversation, "a chat is connected for this turn").toBeTruthy();
      expect((await ask("conversationAppend", { ...turn, id: probe.conversation!.id, text: prompt })).code).toBe("ok");
    },
    async connect() {
      const response = await request.post("/api/conversations", { data: { hostId, backend: "native", sessionKey, provider: "claude" } });
      expect(response.ok(), await response.text()).toBe(true);
      return ((await response.json()) as { conversation: { id: string } }).conversation.id;
    },
    async close() {
      clearInterval(timer);
      socket.close();
      expect((await request.delete(`/api/hosts/${hostId}`).catch(() => null))?.ok(), "remove the test host").toBe(true);
    },
  };
}

/**
 * One throwaway host with the server set up for it. A fixture, so that everything is put back also when the test
 * fails or runs out of time.
 */
const test = base.extend<{ host: FakeHost }>({
  host: async ({ request, baseURL }, use) => {
    const capabilities = (await (await request.get("/api/account/capabilities")).json()) as { appFlags?: { automationEnabled?: boolean } };
    const saved = await readLayout(request);
    let host: FakeHost | undefined;
    try {
      expect((await request.put("/api/account/settings", { data: { automationEnabled: true } })).ok()).toBe(true);
      host = await fakeHost(request, baseURL!);
      await use(host);
    } finally {
      await host?.close();
      await writeLayout(request, saved);
      await request.put("/api/account/settings", { data: { automationEnabled: capabilities.appFlags?.automationEnabled ?? false } });
    }
  },
});

const address = (host: FakeHost): string => `/terminals/conversations?session=${host.hostId}/native/${host.sessionKey}`;
const box = (page: Page) => page.getByTestId("chat-composer").getByRole("textbox");
const sendButton = (page: Page) => page.getByTestId("chat-composer").getByRole("button", { name: WORDS.send, exact: true });
const rows = (page: Page, words: string) => page.getByTestId("chat-outgoing-row").filter({ hasText: words });
/** The prompt wherever the thread shows it: on its way, or in the record. */
const shown = (page: Page, words: string) =>
  page.locator('[data-testid="chat-outgoing-row"], [data-testid="chat-message"][data-role="user"]').filter({ hasText: words });

async function open(page: Page, host: FakeHost): Promise<void> {
  await page.setViewportSize({ width: 420, height: 820 });
  await ready(page, address(host));
  await expect(page.getByTestId("chat-thread")).toHaveAttribute("data-chat-state", /^(shown|empty)$/);
}

/** A working AI that takes prompts, with its chat connected and on screen. */
async function atWork(page: Page, host: FakeHost): Promise<string> {
  await host.report({ state: "busy", takesPrompts: true });
  const chat = await host.connect();
  await open(page, host);
  await expect(page.getByTestId("chat-composer-line")).toContainText(WORDS.queuedBusy);
  return chat;
}

async function write(page: Page, words: string): Promise<void> {
  await box(page).fill(words);
  await sendButton(page).click();
}

async function held(request: APIRequestContext, chat: string, words: string): Promise<{ text: string; state: string; code: string | null }[]> {
  const response = await request.get(`/api/conversations/${chat}`);
  expect(response.ok()).toBe(true);
  const { outgoing } = (await response.json()) as { outgoing?: { text: string; state: string; code: string | null }[] };
  return (outgoing ?? []).filter((each) => each.text === words);
}

/** Keeps the screen's reads of one chat from being answered until `release`: its news comes late. */
async function lateNews(page: Page, chat: string): Promise<() => void> {
  let release = (): void => {};
  const gate = new Promise<void>((done) => (release = done));
  await page.route(new RegExp(`/api/conversations/${chat}(\\?.*)?$`), async (route) => {
    if (route.request().method() === "GET") await gate;
    await continueRoute(route);
  });
  return release;
}

/** Pictures of the state on screen, in a desktop-narrow window and on a phone, only where a folder is given. */
async function pictures(browser: Browser, state: string, host: FakeHost, words: string, label: string): Promise<void> {
  const folder = process.env.PDMUX_SHOT_DIR;
  if (!folder) return;
  for (const [name, width, height, phone] of [["420", 420, 820, false], ["phone-390", 390, 844, true]] as const) {
    const context = await browser.newContext({
      baseURL: test.info().project.use.baseURL!, storageState: state, viewport: { width, height }, hasTouch: phone, isMobile: phone,
    });
    try {
      const page = await context.newPage();
      await ready(page, address(host));
      await expect(rows(page, words)).toBeVisible();
      await expect(page.getByTestId("chat-composer").getByRole("button", { name: text("en", "chatComposer.ai"), exact: true })).toHaveAttribute("aria-pressed", "true");
      await page.screenshot({ path: `${folder}/${label}-${name}.png`, animations: "disabled" });
    } finally {
      await context.close();
    }
  }
}

test.describe("chat prompts on their way, screen and server @exclusive", () => {
  test("[TC-PDCOORD-357] 1. a prompt sent while the AI works waits, and one withdrawn is never handed over", async ({ page, request, host }) => {
    const chat = await atWork(page, host);
    const words = "withdraw me 🙂";
    await write(page, words);
    await expect(box(page)).toHaveValue("");
    await expect(rows(page, words)).toContainText(WORDS.waiting);
    expect(await held(request, chat, words)).toMatchObject([{ state: "waiting" }]);
    expect(host.dispatched, "the AI works: nothing goes to the host").toHaveLength(0);

    await rows(page, words).getByRole("button", { name: WORDS.withdraw, exact: true }).click();
    await expect(rows(page, words)).toHaveCount(0);
    await expect(box(page)).toHaveValue(words);
    expect(await held(request, chat, words)).toHaveLength(0);

    await host.report({ state: "idle", takesPrompts: true });
    await page.waitForTimeout(NOTHING_MS);
    expect(host.dispatched, "a withdrawn prompt is not handed over when the AI is free").toHaveLength(0);
  });

  test("[TC-PDCOORD-357] 2. handed over once when the AI is free, then in the record once", async ({ page, request, host, browser, e2eState }) => {
    // Two waits for nothing, a reload and, where pictures are asked for, four more pages.
    test.setTimeout(90_000);
    await atWork(page, host);
    const words = "run the tests again 🙂";
    await write(page, words);
    await expect(rows(page, words)).toContainText(WORDS.waiting);
    await pictures(browser, e2eState, host, words, "waiting");
    expect(host.dispatched).toHaveLength(0);

    await host.report({ state: "idle", takesPrompts: true });
    await expect.poll(() => host.dispatched.length).toBe(1);
    expect(host.dispatched[0]).toMatchObject({ inlet: true, text: words });
    await expect(rows(page, words)).toContainText(WORDS.delivered);
    await pictures(browser, e2eState, host, words, "delivered");

    await host.report({ state: "busy", takesPrompts: true });
    await host.record(words);
    await expect(rows(page, words)).toHaveCount(0);
    await expect(shown(page, words)).toHaveCount(1);

    // Free once more: the same prompt must not go a second time.
    await host.report({ state: "idle", takesPrompts: true });
    await page.waitForTimeout(NOTHING_MS);
    expect(host.dispatched, "handed over exactly once").toHaveLength(1);

    await open(page, host);
    await expect(shown(page, words)).toHaveCount(1);
    await expect(rows(page, words)).toHaveCount(0);
  });

  test("[TC-PDCOORD-357] 3. withdrawing what the host already has says so and gives no words back", async ({ page, request, host }) => {
    const chat = await atWork(page, host);
    const words = "already on its way";
    await write(page, words);
    await expect(rows(page, words)).toContainText(WORDS.waiting);

    const release = await lateNews(page, chat);
    await host.report({ state: "idle", takesPrompts: true });
    await expect.poll(async () => (await held(request, chat, words))[0]?.state).toBe("delivered");
    expect(host.dispatched).toHaveLength(1);
    await expect(rows(page, words), "the screen has not heard yet").toContainText(WORDS.waiting);

    const answered = page.waitForResponse((response) => response.request().method() === "DELETE");
    await rows(page, words).getByRole("button", { name: WORDS.withdraw, exact: true }).click();
    const status = (await answered).status();
    release();
    await expect(rows(page, words), `the withdrawal was answered ${status}`).toContainText(WORDS.tooLate);
    await expect(box(page)).toHaveValue("");
  });

  for (const reviewed of [false, true]) {
    const title = reviewed ? "also after the person says they looked and sends again" : "the box empties";
    test(`[TC-PDCOORD-357] 4. the answer to a send is lost, the server has it once: ${title}`, async ({ page, request, host }) => {
      const chat = await atWork(page, host);
      const words = "say this once";
      // Where the person is to look first, the screen must not find the prompt before they press.
      const release = reviewed ? await lateNews(page, chat) : null;
      const send = new RegExp(`/api/conversations/${chat}/send$`);
      let lost = 0;
      await page.route(send, async (route) => {
        lost += 1;
        await fetchRoute(route);
        await route.abort("connectionreset");
      });
      await write(page, words);
      await expect.poll(async () => (await held(request, chat, words)).length).toBe(1);
      if (release) {
        await page.getByRole("button", { name: WORDS.reviewed, exact: true }).click();
        await expect(box(page), "the words are still there to send").toHaveValue(words);
        await page.unroute(send);
        const again = page.waitForResponse((response) => send.test(response.url()));
        await sendButton(page).click();
        await again;
        release();
      }
      await expect(box(page)).toHaveValue("");
      await expect(rows(page, words)).toContainText(WORDS.waiting);
      await expect(rows(page, words)).toHaveCount(1);
      expect(await held(request, chat, words)).toHaveLength(1);
      expect(lost).toBe(1);

      await host.report({ state: "idle", takesPrompts: true });
      await expect.poll(() => host.dispatched.length).toBe(1);
      await page.waitForTimeout(NOTHING_MS);
      expect(host.dispatched).toHaveLength(1);
    });
  }

  test("[TC-PDCOORD-357] 5. the AI is restarted while the person is away: the prompt it never got is shown and can be written again", async ({ page, request, host }) => {
    const first = await atWork(page, host);
    const words = "for the one before";
    await write(page, words);
    await expect(rows(page, words)).toContainText(WORDS.waiting);
    await ready(page, "/hosts");

    await host.report({ state: "idle", takesPrompts: true, cliId: "cli-two" });
    await expect.poll(async () => (await held(request, first, words))[0], { message: "the server ended the earlier chat" })
      .toMatchObject({ state: "failed", code: "CONVERSATION_INACTIVE" });
    const second = await host.connect();
    expect(second).not.toBe(first);
    await host.report({ state: "busy", takesPrompts: true });
    await host.record("typed at the terminal after the restart");
    expect(host.dispatched).toHaveLength(0);

    await open(page, host);
    await expect(shown(page, "typed at the terminal after the restart")).toHaveCount(1);
    await expect(rows(page, words)).toContainText(WORDS.failed);
    await expect(rows(page, words)).toContainText(WORDS.sessionEnded);
    await rows(page, words).getByRole("button", { name: WORDS.reuse, exact: true }).click();
    await expect(box(page)).toHaveValue(words);
    await expect(rows(page, words)).toHaveCount(0);
  });

  test("[TC-PDCOORD-357] [TC-PDCOORD-366] [TC-PDCOORD-367] 6. a CLI whose prompts are typed: held while it works and beside a half-written line, then typed once", async ({ page, host }) => {
    await host.report({ state: "busy" });
    await host.connect();
    await open(page, host);
    await expect(page.getByTestId("chat-composer-line")).toContainText(WORDS.queuedBusy);
    const words = "typed when nothing is in its way";
    await write(page, words);
    await expect(box(page)).toHaveValue("");
    await expect(rows(page, words)).toContainText(WORDS.waiting);
    await expect(rows(page, words)).toContainText(WORDS.whileWorking);

    await host.report({ state: "draft" });
    await expect(rows(page, words)).toContainText(WORDS.whileDraft);
    await page.waitForTimeout(NOTHING_MS);
    expect(host.dispatched).toHaveLength(0);

    await host.report({ state: "idle" });
    await expect.poll(() => host.dispatched.length, { timeout: TYPED_MS }).toBe(1);
    expect(host.dispatched[0]).toMatchObject({ text: words });
    // By keys: an agent takes `inlet` for the CLI's own way.
    expect(host.dispatched[0]!.inlet ?? false).toBe(false);
    await host.report({ state: "busy" });
    await host.report({ state: "idle" });
    await page.waitForTimeout(NOTHING_MS);
    expect(host.dispatched).toHaveLength(1);
  });
});
