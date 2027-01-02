import { expect, test, type Locator, type Page } from "@playwright/test";
import { contrast } from "../contrast";
import { CHAT, HOST, fleet, serve, type Fleet } from "./server";

const OTHER = "33333333-3333-4333-8333-333333333333";
const LAB = "44444444-4444-4444-8444-444444444444";
const AT = "2026-12-25T05:00:00.000Z";

/** What a session meets: a code of the API, no answer before or after the server had it, or a wait. */
type Meets = "NOTE_RATE_LIMITED" | "NOTE_TARGET_OFF" | "before" | "after" | Promise<void>;

interface Others {
  /** The notes other sessions got, `<host>/<key>`. */
  got: { to: string; text: string }[];
  prompts: { text: unknown; requestId: unknown }[];
  meets: Map<string, Meets[]>;
  /** The list of AI chats cannot be read. */
  down: boolean;
  /** Its next reads wait for this. */
  wait: Promise<void> | null;
  /** The server knows no numbers for notes. */
  old: boolean;
  /** The second host is not connected, and the third one's name. */
  offline: boolean;
  lab: string;
  sessions: { name: string; key: string; run?: boolean; ai?: boolean; on?: string }[];
}

/** The box's own session (`server.ts`) and two more hosts. Routes added last are asked first. */
async function open(page: Page, over: Partial<Others> = {}, query = "", own: Partial<Fleet> = {}): Promise<{ server: Fleet; others: Others }> {
  const server = fleet(own);
  const others: Others = {
    got: [], prompts: [], meets: new Map(), down: false, wait: null, old: false, offline: false, lab: "lab",
    sessions: [
      { name: "claude-1", key: "$1", ai: true }, { name: "issues", key: "$2" }, { name: "\ud55c\uae00 \uc138\uc158", key: "$5" }, { name: "nightly", key: "$6", run: true },
      { name: "issues", key: "$1", on: LAB },
    ],
    ...over,
  };
  const numbers = new Set<unknown>();
  await serve(page, server);
  const chat = { id: "c-other", hostId: OTHER, hostLabel: "edge-02", backend: "tmux", sessionKey: "$1", name: "claude-1", provider: "claude", connected: true, state: "busy", takesPrompts: true, createdAt: AT, updatedAt: AT };
  const own1 = { ...chat, id: CHAT, hostId: HOST, sessionKey: "$3", name: "issues" };
  await page.route("**/api/**", async (route) => {
    const path = new URL(route.request().url()).pathname.replace(/^\/api/, "");
    const post = route.request().method() === "POST";
    const refuse = (status: number, code: string) => route.fulfill({ status, json: { success: false, error: { code, message: code } } });
    if (path === "/hosts") {
      const lease = { leaseId: "l", expiresAt: AT, intervenedAt: null, run: { runId: "r", label: "Nightly", tags: [] } };
      const host = (id: string, label: string, sessions: object[]) => ({ id, label, enabled: true, online: true, connected: true, aiPrograms: { programs: [] }, sessions });
      const of = (id: string) => others.sessions.filter((one) => (one.on ?? OTHER) === id).map((one) => ({
        name: one.name, backend: "tmux", tmuxId: one.key, createdAt: 1, ...(one.ai ? { activity: { state: "busy", profile: "claude" } } : {}),
        automation: { enabled: true, pending: null, lease: one.run ? lease : null },
      }));
      const mine = ["$3", "$4"].filter((key) => !(server.ended && key === "$3")).map((key) => ({
        name: key === "$3" ? "issues" : "deploy", backend: "tmux", tmuxId: key, activity: { state: "idle", profile: "claude" }, automation: { enabled: true, lease: null, pending: null },
      }));
      return route.fulfill({ json: [host(HOST, "build-01", mine), { ...host(OTHER, "edge-02", of(OTHER)), ...(others.offline ? { online: false, connected: false } : {}) }, host(LAB, others.lab, of(LAB))].filter((one) => one.sessions.length > 0) });
    }
    if (path === "/conversations" && !post) {
      await others.wait;
      if (others.down) return refuse(503, "UNAVAILABLE");
      return route.fulfill({ json: { conversations: [own1, chat], retentionDays: 14, canManage: true } });
    }
    const body = (post ? route.request().postDataJSON() : {}) as Record<string, unknown>;
    const to = path === "/notes" && post ? `${body.hostId}/${body.tmuxId}` : path === "/conversations/c-other/send" ? `${OTHER}/$1` : null;
    if (to === null) return route.fallback();
    if (path === "/notes" && others.old && body.requestId) return refuse(400, "VALIDATION_ERROR");
    if (path === "/notes" && numbers.has(body.requestId)) return refuse(409, "NOTE_DUPLICATE");
    if (path !== "/notes" && others.offline) return refuse(409, "CONVERSATION_OFFLINE");
    const store = (): void => {
      if (path === "/notes") {
        others.got.push({ to, text: String(body.text) });
        if (body.requestId) numbers.add(body.requestId);
      }
      else others.prompts.push({ text: body.text, requestId: body.requestId });
    };
    if (path !== "/notes" && others.prompts.some((one) => one.requestId === body.requestId)) return refuse(409, "CONVERSATION_DUPLICATE");
    const what = others.meets.get(to)?.shift();
    if (typeof what === "string" && what.startsWith("NOTE_")) return refuse(429, what);
    if (what instanceof Promise) await what;
    if (what !== "before") store();
    if (what === "before" || what === "after") return route.abort("connectionreset");
    if (path === "/notes") return route.fulfill({ json: { note: { id: "n", text: body.text } } });
    return route.fulfill({ status: 202, json: { dispatch: { id: "d2", status: "queued", code: null, sentAt: null }, outgoing: { id: "d2", text: body.text, createdAt: AT, state: "waiting", code: null, until: null, mine: true } } });
  });
  await page.goto(`/?${query}`);
  await expect(page.getByTestId("chat-composer")).toBeVisible();
  await expect(page.getByTestId("view")).toContainText("Message 0");
  return { server, others };
}

const box = (page: Page): Locator => page.getByTestId("chat-composer").getByRole("textbox");
const list = (page: Page): Locator => page.getByTestId("chat-tag-list");
const options = (page: Page): Locator => page.getByTestId("chat-tag-option");
const tags = (page: Page): Locator => page.getByTestId("chat-tag");
const results = (page: Page): Locator => page.getByTestId("chat-tag-results");
const line = (page: Page): Locator => page.getByTestId("chat-composer-line");
const button = (page: Page, name: string): Locator => page.getByRole("button", { name, exact: true });
async function pick(page: Page, word: string, row = 0): Promise<void> {
  await box(page).pressSequentially(`@${word}`);
  await options(page).nth(row).click();
}

test("[TC-PDCOORD-419] @ lists hosts and sessions, a name narrows it, and the keyboard picks", async ({ page }) => {
  await open(page);
  await box(page).pressSequentially("Look at this @");
  await expect(options(page)).toHaveText([/^\s*build-01\s*All 2 sessions$/, /^\s*issues\s*build-01$/, /^\s*deploy\s*build-01$/, /^\s*edge-02\s*All 3 sessions$/, /^\s*claude-1\s*edge-02$/, /^\s*issues\s*edge-02$/, /^\s*\ud55c\uae00 \uc138\uc158\s*edge-02$/, /^\s*nightly\s*edge-02, used by a workflow$/, /^\s*lab\s*Its 1 session$/, /^\s*issues\s*lab$/]);
  await expect(page.getByTestId("chat-tag-count")).toHaveText("10 to choose from");
  await box(page).pressSequentially("iss");
  await expect(options(page)).toHaveText([/build-01/, /edge-02/, /lab/]);
  await expect(options(page).nth(0)).toHaveAttribute("aria-selected", "true");
  await box(page).press("ArrowDown");
  await box(page).press("ArrowDown");
  await box(page).press("ArrowUp");
  await expect(options(page).nth(1)).toHaveAttribute("aria-selected", "true");
  await expect(box(page)).toHaveAttribute("aria-activedescendant", (await options(page).nth(1).getAttribute("id"))!);
  await box(page).press("Enter");
  await expect(tags(page)).toHaveText([/issues\s*edge-02/]);
  await expect(box(page)).toHaveValue("Look at this ");
  await expect(box(page)).toBeFocused();
  await expect(list(page)).toHaveCount(0);
  // Written on where the word was.
  await box(page).pressSequentially("please");
  await expect(box(page)).toHaveValue("Look at this please");
});

test("[TC-PDCOORD-419] Escape closes the list alone, the next @ opens it, and Tab picks", async ({ page }) => {
  await open(page);
  await box(page).pressSequentially("@clau");
  await box(page).press("Escape");
  await expect(list(page)).toHaveCount(0);
  await box(page).pressSequentially("de");
  await expect(list(page)).toHaveCount(0);
  await expect(box(page)).toHaveValue("@claude");
  await box(page).pressSequentially(" @clau");
  await expect(options(page)).toHaveCount(1);
  await box(page).press("Tab");
  await expect(tags(page)).toHaveText([/claude-1/]);
  await expect(box(page)).toHaveValue("@claude ");
});

test("[TC-PDCOORD-419] Korean still being composed is looked for, its Enter picks nothing, and a press on a row leaves no letter behind", async ({ page }) => {
  await open(page);
  await box(page).pressSequentially("@");
  const keyboard = await page.context().newCDPSession(page);
  await keyboard.send("Input.imeSetComposition", { text: "\ud55c", selectionStart: 1, selectionEnd: 1 });
  await expect(options(page)).toHaveText([/\ud55c\uae00 \uc138\uc158/]);
  await box(page).evaluate((element) => element.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true, isComposing: true })));
  await expect(tags(page)).toHaveCount(0);
  await expect(box(page)).toHaveValue("@\ud55c");
  await options(page).first().click();
  await expect(tags(page)).toHaveText([/\ud55c\uae00 \uc138\uc158/]);
  await expect(box(page)).toHaveValue("");
  await box(page).pressSequentially("ok");
  await expect(box(page)).toHaveValue("ok");
});

test.describe("with a finger", () => {
  test.use({ hasTouch: true, isMobile: true, viewport: { width: 390, height: 700 } });
  test("[TC-PDCOORD-419] a tap picks, the focus stays in the box, and everything is 44px", async ({ page }) => {
    await open(page);
    await box(page).tap();
    await box(page).pressSequentially("@claude");
    expect((await options(page).first().boundingBox())!.height).toBeGreaterThanOrEqual(44);
    await options(page).first().tap();
    await expect(tags(page)).toHaveText([/claude-1/]);
    await expect(box(page)).toBeFocused();
    const remove = button(page, "Remove claude-1, edge-02");
    const rect = (await remove.boundingBox())!;
    expect([rect.width >= 44, rect.height >= 44]).toEqual([true, true]);
    await remove.tap();
    await expect(tags(page)).toHaveCount(0);
    await expect(button(page, "AI")).toHaveAttribute("aria-pressed", "true");
  });
});

test("[TC-PDCOORD-420] [TC-PDCOORD-422] a tagged session alone gets it, the one of its name that was picked, as its own chat would send it", async ({ page }) => {
  const { server, others } = await open(page);
  await pick(page, "lab/iss");
  await box(page).pressSequentially("Only for the lab");
  await expect(line(page)).toContainText("This chat does not get it.");
  await box(page).press("Enter");
  await expect(results(page)).toContainText("Sent to 1 session");
  await expect(results(page)).toContainText("Note left");
  expect(others.got).toEqual([{ to: `${LAB}/$1`, text: "Only for the lab" }]);
  expect(server.posts).toEqual([]);
  await expect(box(page)).toHaveValue("");
  await expect(tags(page)).toHaveCount(0);
  await pick(page, "claude");
  await box(page).pressSequentially("For the AI");
  await button(page, "Send to 1").click();
  await expect(results(page)).toHaveCount(1);
  await expect(results(page)).toContainText("Sent to the AI");
  expect(others.prompts).toMatchObject([{ text: "For the AI" }]);
  expect(others.got).toHaveLength(1);
});

test("[TC-PDCOORD-421] a host is every session it has as it is sent, named before, without a workflow's", async ({ page }) => {
  const { others } = await open(page);
  await pick(page, "edge");
  await pick(page, "claude");
  const reach = page.getByTestId("chat-tag-reach");
  await expect(reach).toContainText("3 sessions receive it");
  await expect(reach.getByRole("listitem")).toHaveText([/AI\s*claude-1/, /Note\s*issues/, /Note\s*\ud55c\uae00 \uc138\uc158/]);
  others.sessions.push({ name: "late", key: "$9" });
  await page.evaluate(() => dispatchEvent(new Event("feed")));
  await expect(reach).toContainText("4 sessions receive it");
  await box(page).pressSequentially("Restart at noon");
  await button(page, "Send to 4").click();
  await expect(results(page)).toContainText("Sent to all 4 sessions");
  expect(others.got.map((one) => one.to)).toEqual([`${OTHER}/$2`, `${OTHER}/$5`, `${OTHER}/$9`]);
  expect(others.prompts).toHaveLength(1);
});

test("[TC-PDCOORD-419] the row that is marked stays so while hosts report others above it", async ({ page }) => {
  const { others } = await open(page);
  await box(page).pressSequentially("@iss");
  await box(page).press("ArrowDown");
  await box(page).press("ArrowDown");
  await expect(options(page).nth(2)).toHaveAttribute("aria-selected", "true");
  others.sessions.unshift({ name: "issues-new", key: "$8" });
  await page.evaluate(() => dispatchEvent(new Event("feed")));
  await expect(options(page)).toHaveCount(4);
  await box(page).press("Enter");
  await expect(tags(page)).toHaveText([/issues\s*lab/]);
});

test("[TC-PDCOORD-423] a tagged host where nobody can receive by then has its own line", async ({ page }) => {
  const { others } = await open(page);
  await pick(page, "claude");
  await pick(page, "lab");
  await box(page).pressSequentially("Hello");
  others.sessions = others.sessions.filter((one) => one.on !== LAB);
  await page.evaluate(() => dispatchEvent(new Event("feed")));
  await expect(tags(page).nth(1)).toContainText("Cannot receive");
  await button(page, "Send to 1").click();
  await expect(results(page)).toContainText("Not sent to 1 of 2");
  await expect(results(page).locator("[data-state='empty']")).toContainText("No session there could receive it.");
  await button(page, "Write again").click();
  await expect(tags(page)).toHaveText([/lab/]);
});

test("[TC-PDCOORD-423] each receiver says its result, and again goes only to those that did not get it", async ({ page }) => {
  const { others } = await open(page, { meets: new Map<string, Meets[]>([[`${OTHER}/$2`, ["NOTE_RATE_LIMITED"]], [`${OTHER}/$1`, ["after"]]]) });
  await pick(page, "edge");
  await box(page).pressSequentially("Hello");
  await box(page).press("Enter");
  await expect(results(page)).toContainText("2 of 3 not sent or not confirmed");
  await expect(results(page).locator("[data-state='failed']")).toContainText("You left many notes for this session");
  await expect(results(page).locator("[data-state='lost']")).toContainText("Sending again does not send it twice.");
  await button(page, "Send again to 2").click();
  await expect(results(page)).toContainText("Sent to all 3 sessions");
  expect([others.prompts.length, others.got.length]).toEqual([1, 2]);
  await button(page, "Close this result").click();
  await expect(results(page)).toHaveCount(0);
});

test("[TC-PDCOORD-423] pressed twice it goes once, and the words that did not go can be written again", async ({ page }) => {
  let free = (): void => undefined;
  const wait = new Promise<void>((done) => (free = done));
  const { others } = await open(page, { meets: new Map<string, Meets[]>([[`${OTHER}/$2`, [wait]], [`${LAB}/$1`, ["NOTE_TARGET_OFF"]]]) });
  await pick(page, "edge-02/iss");
  await pick(page, "lab/iss");
  await box(page).pressSequentially("Hello");
  await button(page, "Send to 2").evaluate((element: HTMLButtonElement) => { element.click(); element.click(); });
  await expect(results(page)).toContainText("Sending to 2 sessions…");
  await box(page).press("Enter");
  free();
  await expect(results(page)).toContainText("Not sent to 1 of 2");
  expect(others.got).toHaveLength(1);
  await button(page, "Write again").click();
  await expect(box(page)).toHaveValue("Hello");
  await expect(tags(page)).toHaveText([/issues\s*lab/]);
  await expect(results(page)).toHaveCount(0);
});

test("[TC-PDCOORD-423] where nobody can say who receives, nothing goes and the words stay", async ({ page }) => {
  const { others } = await open(page);
  await pick(page, "claude");
  await box(page).pressSequentially("Hello");
  others.down = true;
  await box(page).press("Enter");
  await expect(line(page)).toContainText("Nothing was sent. Try again.");
  await expect(box(page)).toHaveValue("Hello");
  others.down = false;
  await button(page, "Send to 1").click();
  await expect(results(page)).toContainText("Sent to 1 session");
  expect(others.prompts).toHaveLength(1);
});

test("[TC-PDCOORD-423] a lost note goes again once, and one left to a server without numbers is the person's to send again", async ({ page }) => {
  const { others } = await open(page, { meets: new Map<string, Meets[]>([[`${LAB}/$1`, ["after"]]]) });
  await pick(page, "lab/iss");
  await box(page).pressSequentially("Hello");
  await box(page).press("Enter");
  await expect(results(page).locator("[data-state='lost']")).toContainText("Sending again does not send it twice.");
  await expect(button(page, "Write again")).toHaveCount(0);
  await button(page, "Send again to 1").click();
  await expect(results(page)).toContainText("Sent to 1 session");
  expect(others.got).toHaveLength(1);
  others.old = true;
  others.meets.set(`${LAB}/$1`, ["after"]);
  await pick(page, "lab/iss");
  await box(page).pressSequentially("Hello");
  await box(page).press("Enter");
  await expect(results(page).locator("[data-state='unsure']")).toContainText("Whether it arrived is not known.");
  await expect(page.getByRole("button", { name: /^Send again/ })).toHaveCount(0);
  await button(page, "Write again").click();
  await expect(tags(page)).toHaveText([/issues\s*lab/]);
  await expect(box(page)).toHaveValue("Hello");
  expect(others.got).toHaveLength(2);
});

test("[TC-PDCOORD-423] the open session tagged itself: an unknown delivery before is looked at first", async ({ page }) => {
  const { server } = await open(page, {}, "", { outcome: "lost" });
  await expect(button(page, "Send to AI")).toBeVisible();
  await box(page).fill("First");
  await button(page, "Send to AI").click();
  await expect(line(page)).toContainText("Delivery is uncertain.");
  await box(page).fill("");
  await pick(page, "build-01/iss");
  await box(page).pressSequentially("Second ");
  await expect(line(page)).toContainText("Delivery is uncertain.");
  await expect(button(page, "Send to 1")).toBeDisabled();
  await box(page).press("Enter");
  // Another session's is not held by it.
  await pick(page, "lab/iss");
  await expect(button(page, "Send to 2")).toBeDisabled();
  await button(page, "Remove issues, build-01").click();
  await expect(button(page, "Send to 1")).toBeEnabled();
  await pick(page, "build-01");
  await expect(button(page, "Send to 3")).toBeDisabled();
  await expect(results(page)).toHaveCount(0);
  expect(server.posts).toHaveLength(1);
  server.outcome = "done";
  await button(page, "I checked the terminal").click();
  await button(page, "Send to 3").click();
  await expect(results(page)).toContainText("Sent to all 3 sessions");
  expect(server.posts.map((post) => post.body.text)).toEqual(["First", "Second "]);
});

test("[TC-PDCOORD-423] the results stay while one is sent again", async ({ page }) => {
  const { others } = await open(page, { meets: new Map<string, Meets[]>([[`${LAB}/$1`, ["NOTE_RATE_LIMITED"]]]) });
  await pick(page, "lab/iss");
  await box(page).pressSequentially("Hello");
  await box(page).press("Enter");
  const close = button(page, "Close this result");
  await expect(close).toBeEnabled();
  let free = (): void => undefined;
  others.wait = new Promise<void>((done) => (free = done));
  const again = button(page, "Send again to 1");
  await again.evaluate((element: HTMLButtonElement) => { element.click(); element.click(); });
  await expect(close).toBeDisabled();
  await close.click({ force: true });
  await expect(results(page)).toHaveCount(1);
  free();
  await expect(results(page)).toContainText("Sent to 1 session");
  await expect(close).toBeEnabled();
  expect(others.got).toHaveLength(1);
});

test("[TC-PDCOORD-419] while Korean is composed the arrow and Escape are the browser's, and the next ones the list's", async ({ page }) => {
  await open(page, { sessions: [{ name: "\ud55c\uae00 1", key: "$1" }, { name: "\ud55c\uae00 2", key: "$2" }] });
  await box(page).pressSequentially("@");
  const keyboard = await page.context().newCDPSession(page);
  await keyboard.send("Input.imeSetComposition", { text: "\ud55c", selectionStart: 1, selectionEnd: 1 });
  await expect(options(page)).toHaveCount(2);
  const composed = (key: string, more: object) => box(page).evaluate((element, [name, init]) => element.dispatchEvent(new KeyboardEvent("keydown", { key: name as string, bubbles: true, cancelable: true, ...(init as object) })), [key, more] as const);
  // True: nobody took it from the browser. Safari marks the key that ends a composition by 229 alone.
  for (const key of ["ArrowDown", "Escape", "Enter", "Tab"]) for (const more of [{ isComposing: true }, { keyCode: 229 }]) expect([key, await composed(key, more)]).toEqual([key, true]);
  await expect(options(page).nth(0)).toHaveAttribute("aria-selected", "true");
  await expect(tags(page)).toHaveCount(0);
  await keyboard.send("Input.insertText", { text: "\ud55c" });
  await expect(box(page)).toHaveValue("@\ud55c");
  await box(page).press("ArrowDown");
  await expect(options(page).nth(1)).toHaveAttribute("aria-selected", "true");
  await box(page).press("Enter");
  await expect(tags(page)).toHaveText([/\ud55c\uae00 2/]);
  await expect(box(page)).toHaveValue("");
});

/** One step of a composition as Safari reports it: the letters so far are in the box and still selected while `input` is sent. */
const composeSelected = (page: Page, before: string, letters: string): Promise<void> =>
  box(page).evaluate((element, { start, composed }) => {
    const field = element as HTMLTextAreaElement;
    field.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
    field.setRangeText(composed, start.length, field.value.length, "select");
    field.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertCompositionText", data: composed, isComposing: true }));
  }, { start: before, composed: letters });
/** What follows that `input`: the caret goes behind the letters and the key goes up. */
const keyUp = (page: Page): Promise<void> =>
  box(page).evaluate((element) => {
    const field = element as HTMLTextAreaElement;
    field.setSelectionRange(field.value.length, field.value.length);
    field.dispatchEvent(new KeyboardEvent("keyup", { bubbles: true }));
  });

test("[TC-PDCOORD-419] the list stays while the browser still has the composed letter selected", async ({ page }) => {
  await open(page, { sessions: [{ name: "\ud55c\uae00 1", key: "$1" }, { name: "\ud55c\uae00 2", key: "$2" }, { name: "other", key: "$3" }] });
  await box(page).pressSequentially("@");
  await expect(options(page).filter({ hasText: "other" })).not.toHaveCount(0);
  await composeSelected(page, "@", "\ud55c");
  // Before the key goes up: a list that only comes back with it flickers at every letter.
  await expect(options(page)).toHaveText([/\ud55c\uae00 1/, /\ud55c\uae00 2/]);
});

test("[TC-PDCOORD-419] a list closed by Escape stays closed while Korean is composed after it", async ({ page }) => {
  await open(page, { sessions: [{ name: "\ud55c\uae00 1", key: "$1" }, { name: "\ud55c\uae00 2", key: "$2" }] });
  await box(page).pressSequentially("@\ud55c");
  await expect(options(page)).toHaveCount(2);
  await box(page).press("Escape");
  await expect(options(page)).toHaveCount(0);
  await composeSelected(page, "@\ud55c", "\uae00");
  await keyUp(page);
  await expect(box(page)).toHaveValue("@\ud55c\uae00");
  await expect(options(page)).toHaveCount(0);
  // Another @ asks anew.
  await box(page).evaluate((element) => element.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true })));
  await box(page).pressSequentially(" @");
  await expect(options(page)).not.toHaveCount(0);
});

test("[TC-PDCOORD-420] names with blanks, @, emoji and letters from the right stand whole beside their own host", async ({ page }) => {
  const hebrew = "\u05d1\u05d3\u05d9\u05e7\u05d4 1";
  const { others } = await open(page, {
    lab: "\u05de\u05e2\u05d1\u05d3\u05d4",
    sessions: [{ name: "ops@night shift", key: "$8" }, { name: "🚀 ship", key: "$2" }, { name: hebrew, key: "$1", on: LAB }, { name: "ended", key: "$7", on: LAB }],
    meets: new Map<string, Meets[]>([[`${LAB}/$1`, ["NOTE_RATE_LIMITED"]]]),
  });
  await pick(page, "ops@night");
  await pick(page, "🚀");
  await pick(page, "\u05d1\u05d3\u05d9");
  await pick(page, "ended");
  await expect(tags(page)).toHaveText([/ops@night shift\s*edge-02/, /🚀 ship\s*edge-02/, new RegExp(hebrew), /ended/]);
  // One ends and one is renamed before they are sent to.
  others.sessions = others.sessions.filter((one) => one.name !== "ended").map((one) => (one.name === "🚀 ship" ? { ...one, name: "landed" } : one));
  await page.evaluate(() => dispatchEvent(new Event("feed")));
  await expect(tags(page).last()).toContainText("Cannot receive");
  await expect(page.getByTestId("chat-tag-reach").getByRole("listitem")).toHaveText([/ops@night shift/, /landed/, new RegExp(hebrew)]);
  await box(page).pressSequentially("Hello");
  await button(page, "Send to 3").click();
  await expect(results(page)).toContainText("Not sent to 2 of 4");
  expect(others.got.map((one) => one.to)).toEqual([`${OTHER}/$8`, `${OTHER}/$2`]);
  const names = results(page).locator("[data-state='failed'] > span:first-child > *");
  const [name, host] = [(await names.nth(0).boundingBox())!, (await names.nth(1).boundingBox())!];
  expect(name.x + name.width).toBeLessThanOrEqual(host.x);
});

test("[TC-PDCOORD-422] a host that is not connected: its AI says so and its notes are left", async ({ page }) => {
  const { others } = await open(page, { offline: true });
  await pick(page, "edge");
  await box(page).pressSequentially("Hello");
  await box(page).press("Enter");
  await expect(results(page)).toContainText("Not sent to 1 of 3");
  await expect(results(page).locator("[data-state='failed']")).toContainText("The host is not connected.");
  others.offline = false;
  await button(page, "Send again to 1").click();
  await expect(results(page)).toContainText("Sent to all 3 sessions");
  expect([others.prompts.length, others.got.length]).toEqual([1, 2]);
});

test("[TC-PDCOORD-421] sixty sessions get it once each, and with a keyboard open the box stays whole over the results", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 300 });
  const many = Array.from({ length: 60 }, (_, at) => ({ name: `a-rather-long-session-name-${at}`, key: `$${at + 10}` }));
  const { others } = await open(page, { sessions: many, meets: new Map(many.slice(0, 9).map((one): [string, Meets[]] => [`${OTHER}/${one.key}`, ["NOTE_RATE_LIMITED"]])) });
  await pick(page, "edge");
  await box(page).pressSequentially("Hello");
  await button(page, "Send to 60").click();
  await expect(results(page)).toContainText("Not sent to 9 of 60");
  expect(new Set(others.got.map((one) => one.to)).size).toBe(51);
  expect(others.got).toHaveLength(51);
  await pick(page, "edge");
  await box(page).pressSequentially("Once more");
  for (const part of [box(page), button(page, "Send to 60"), tags(page).first(), line(page)]) {
    const rect = (await part.boundingBox())!;
    expect([rect.y >= 0, rect.y + rect.height <= 300, rect.x + rect.width <= 320]).toEqual([true, true, true]);
  }
  // What is left of the messages is under the results, not over them.
  const shown = (await page.getByTestId("chat-tag-sent").boundingBox())!;
  expect(await page.evaluate(([x, y]) => !!document.elementFromPoint(x!, y!)?.closest("[data-testid='chat-tag-sent']"), [shown.x + 20, shown.y + 6])).toBe(true);
  const again = button(page, "Send again to 9");
  await again.scrollIntoViewIfNeeded();
  await again.click();
  await expect(results(page)).toContainText("Sent to all 60 sessions");
  expect(others.got).toHaveLength(60);
});

test("[TC-PDCOORD-424] an @ that is not picked is text, and goes where it went before", async ({ page }) => {
  const { server, others } = await open(page);
  await box(page).pressSequentially("Mail me@example.com about @types/node");
  await expect(list(page)).toHaveCount(0);
  await box(page).press("Enter");
  await expect(box(page)).toHaveValue("");
  expect(server.posts.map((post) => [post.path, post.body.text])).toEqual([[`/conversations/${CHAT}/send`, "Mail me@example.com about @types/node"]]);
  expect([others.got, others.prompts]).toEqual([[], []]);
});

test("[TC-PDCOORD-421] on the smallest screen the box, the receivers and the button stay whole, and the list is inside", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 400 });
  await open(page, { sessions: Array.from({ length: 30 }, (_, at) => ({ name: `a-rather-long-session-name-${at}`, key: `$${at + 10}` })) });
  await box(page).pressSequentially("@");
  const shown = (await list(page).boundingBox())!;
  expect([shown.y >= 0, shown.x >= 0, shown.x + shown.width <= 320]).toEqual([true, true, true]);
  await box(page).pressSequentially("edge");
  await box(page).press("Enter");
  await box(page).pressSequentially("Hello");
  for (const part of [box(page), button(page, "Send to 30"), tags(page).first()]) {
    const rect = (await part.boundingBox())!;
    expect([rect.y >= 0, rect.y + rect.height <= 400, rect.x + rect.width <= 320]).toEqual([true, true, true]);
  }
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320);
});

for (const dark of [false, true]) {
  test(`[TC-PDCOORD-421] the tags, the receivers and a failure are readable (${dark ? "dark" : "light"})`, async ({ page }) => {
    await open(page, { meets: new Map<string, Meets[]>([[`${OTHER}/$2`, ["NOTE_RATE_LIMITED"]]]) }, dark ? "dark" : "");
    await pick(page, "edge");
    await box(page).pressSequentially("Hello");
    for (const text of [tags(page).locator("bdi").first(), tags(page).locator("span").first(), page.getByTestId("chat-tag-reach").locator("li").first(), line(page).locator("span").first()]) expect(await contrast(text)).toBeGreaterThanOrEqual(4.5);
    await box(page).press("Enter");
    await expect(results(page)).toContainText("Not sent to 1 of 3");
    for (const text of [results(page).getByRole("status"), results(page).locator("[data-state='failed'] > span").last()]) expect(await contrast(text)).toBeGreaterThanOrEqual(4.5);
  });
}

/** `SHOTS=<folder>` keeps pictures of every state. */
test("tag pictures", async ({ page }) => {
  test.skip(!process.env.SHOTS, "pictures are taken on request");
  test.setTimeout(600_000);
  const states: [string, (page: Page) => Promise<unknown>][] = [
    ["list", (one) => box(one).pressSequentially("@")],
    ["narrowed", (one) => box(one).pressSequentially("Please have a look @iss")],
    ["several", async (one) => {
      await pick(one, "edge");
      await pick(one, "lab/iss");
      await box(one).pressSequentially("Restarting at noon. Save what you are working on before then.");
    }],
    ["partly", async (one) => {
      await pick(one, "edge");
      await pick(one, "lab/iss");
      await box(one).pressSequentially("Restarting at noon. Save what you are working on before then.");
      await box(one).press("Enter");
      await expect(results(one).locator("[data-state='failed']")).toHaveCount(1);
      await expect(results(one).locator("[data-state='sending']")).toHaveCount(0);
    }],
    ["all-sent", async (one) => {
      await pick(one, "claude");
      await box(one).pressSequentially("Hello");
      await box(one).press("Enter");
      await expect(results(one).locator("[data-state='sent']")).toHaveCount(1);
    }],
  ];
  for (const [width, height] of [[1440, 900], [420, 820], [390, 700], [320, 568]] as const) {
    await page.setViewportSize({ width, height });
    for (const [name, act] of states) {
      for (const [lang, dark] of [["ko", false], ["ko", true], ["en", false]] as const) {
        await page.unrouteAll({ behavior: "ignoreErrors" });
        await open(page, { meets: new Map<string, Meets[]>([[`${OTHER}/$2`, ["NOTE_RATE_LIMITED"]], [`${LAB}/$1`, ["before"]]]) }, `lang=${lang}${dark ? "&dark" : ""}`);
        await act(page);
        await page.mouse.move(0, 0);
        await page.screenshot({ path: `${process.env.SHOTS}/${name}-${width}-${lang}-${dark ? "dark" : "light"}.png`, animations: "disabled" });
      }
    }
  }
});
