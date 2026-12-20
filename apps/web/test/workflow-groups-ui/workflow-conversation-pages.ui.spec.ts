import en from "../../src/lib/i18n/catalogs/app/en.json" with { type: "json" };
import ko from "../../src/lib/i18n/catalogs/app/ko.json" with { type: "json" };
import { readConversationPart, WORKFLOW_SCHEMA } from "@pdmux/core";
import { expect, test, type Page } from "@playwright/test";
import { clipped, shot } from "./looks";

/**
 * Turning back through a long conversation on the run page. What answers it does what the server does with the file on the host
 * (`step-conversation.ts`): a mebibyte at a time, two seconds between two questions of a kind, and a refusal for a file that is another one.
 */
const HOST = "11111111-1111-4111-8111-111111111111";
const at = "2026-12-19T03:00:00Z";
const MEBIBYTE = 1_048_576;
const line = (value: unknown): string => `${JSON.stringify(value)}\n`;
const entry = (index: number): string => {
  const base = { uuid: `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`, timestamp: "2026-12-19T02:11:09.000Z" };
  if (index % 6 === 0) return line({ type: "user", ...base, message: { role: "user", content: `#${index} Find out why the tests of the payment page fail, and say what you changed. 🚀` } });
  if (index % 6 === 2) return line({ type: "assistant", ...base, message: { role: "assistant", content: [{ type: "tool_use", id: `toolu_${index}`, name: "Bash", input: { command: `bun test payments-${index}.spec.ts` } }] } }) + line({ type: "user", uuid: `1${base.uuid.slice(1)}`, message: { role: "user", content: [{ type: "tool_result", tool_use_id: `toolu_${index}`, content: `${index} pass\n0 fail`, is_error: index % 12 === 2 }] } });
  return line({ type: "assistant", ...base, message: { role: "assistant", content: [{ type: "text", text: `#${index} The test compared two times in different zones (時刻).${"\nBoth are in UTC now, and the test runs once more.".repeat(index % 4)}` }] } });
};
const note = (size: number): string => line({ type: "attachment", text: "x".repeat(size) });
/** 800 entries in 2.4 MiB, so that the limit on entries cuts the newest part and the mebibyte the others, and one line that is too long. */
const LONG = Array.from({ length: 800 }, (_, index) => entry(index) + (index % 4 === 1 ? note(5_000) : "") + (index === 120 ? line({ type: "user", message: { content: "日".repeat(400_000) } }) : "")).join("");

async function open(page: Page, { lang = "en", goesOn = false, dark = false, file = LONG } = {}) {
  /** `lost`: the next question for an earlier part gets no answer, once this is settled. `ended`: the newest part is not given any more. */
  const server = { file: Buffer.from(file), asked: [] as string[], soon: 0, lost: null as Promise<void> | null, held: 0, ended: false };
  const last = new Map<string, number>();
  const steps = [["start", "trigger.manual", {}], ["work", "agent.start", { sessionKey: "$1", conversationId: "00000000-0000-4000-8000-000000000003", transcriptPath: "/home/me/.claude/projects/-home-me-shop/00000000-0000-4000-8000-000000000003.jsonl" }]] as const;
  const definition = { schema: WORKFLOW_SCHEMA, name: "Nightly fix", inputs: [], edges: [{ id: "e", from: "start", to: "work", when: "success" }], nodes: steps.map(([id, type], index) => ({ id, type, name: id === "work" ? "Start Claude" : "Start", config: {}, position: { x: 0, y: index * 120 } })) };
  const view = {
    id: "run-1", workflowId: "w1", workflowName: "Nightly fix", version: 1, revision: 1, status: goesOn ? "running" : "succeeded", trigger: "manual", code: null, message: null, ownerId: "owner", ownerName: "Owner", createdAt: at, startedAt: at, finishedAt: goesOn ? null : at,
    inputs: {}, changes: [], held: false, stopped: [], typedSinceEnd: [], cleanup: { status: "none", deadlineAt: null }, definition,
    steps: steps.map(([id, type, output]) => ({ id: `s-${id}`, nodeId: id, nodeType: type, status: "succeeded", attempt: 0, branch: null, code: null, message: null, output, hostId: id === "work" ? HOST : null, waitingFor: null, deadlineAt: null, decision: null, started: true, createdAt: at, startedAt: at, firstStartedAt: at, finishedAt: at })),
  };
  await page.route("**/api/**", async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === "/api/test/run-page") return route.fulfill({ json: { run: view, definition, programs: [], connections: [], hosts: [{ id: HOST, label: "build-agent-07", tags: [] }], canManage: true, user: { id: "owner", name: "Owner" }, phoneHint: false } });
    if (!url.pathname.endsWith("/conversation")) return route.fulfill({ json: url.pathname === "/api/workflows" ? { workflows: [] } : { run: view } });
    const refuse = (status: number, code: string) => route.fulfill({ status, json: { error: { code, message: code } } });
    const given = url.searchParams.get("before");
    const kind = given === null ? "newest" : "earlier";
    if (Date.now() - (last.get(kind) ?? 0) < 2_000) {
      server.soon += 1;
      return refuse(429, "CONVERSATION_SOON");
    }
    last.set(kind, Date.now());
    server.asked.push(url.search);
    if (kind === "newest" && server.ended) return refuse(403, "HOST_DISABLED");
    if (kind === "earlier" && server.lost) {
      const { lost } = server;
      [server.lost, server.held] = [null, server.held + 1];
      await lost;
      return refuse(502, "CONVERSATION_NO_ANSWER");
    }
    const { file: bytes } = server;
    const version = `v${bytes.length}`;
    if (url.searchParams.get("since") === version) return route.fulfill({ json: { conversation: { version, unchanged: true } } });
    const end = given === null ? bytes.length : Number(given);
    const from = Math.max(0, end - MEBIBYTE);
    const part = bytes.subarray(from, end);
    // A part ends where a line does, or inside one that is longer than a mebibyte.
    const start = from + part.lastIndexOf(10) + 1;
    const inLongLine = (start === from && from > 0) || (bytes.length - start >= MEBIBYTE && !bytes.subarray(start, start + MEBIBYTE).includes(10));
    if (end > bytes.length || (given !== null && part.at(-1) !== 10 && !inLongLine)) return refuse(409, "CONVERSATION_CHANGED");
    return route.fulfill({ json: { conversation: { version, ...readConversationPart(part, { at: from, growing: goesOn && given === null, earlier: given !== null }) } } });
  });
  await page.goto(`/?part=run-page&lang=${lang}${dark ? "&dark" : ""}`);
  await expect(page.getByTestId("workflow-run-page")).toBeVisible();
  if (!(await page.getByTestId("workflow-step-detail").isVisible())) await page.locator('[data-step-id="s-work"] button').first().click();
  await page.getByTestId("workflow-step-conversation-open").click();
  await expect(page.getByTestId("workflow-step-conversation-box")).toBeVisible();
  return server;
}

const boxOf = (page: Page) => page.getByTestId("workflow-step-conversation-box");
const entries = (page: Page) => page.getByTestId("workflow-conversation-entry");
/** The first line in sight in the box, by its words, and how far below the box's top it is. */
const read = (page: Page) => boxOf(page).evaluate((box) => {
  const top = box.getBoundingClientRect().top;
  const held = [...box.querySelectorAll("li")].find((one) => one.getBoundingClientRect().bottom > top + 1)!;
  return { words: held.textContent!.slice(0, 60), below: Math.round(held.getBoundingClientRect().top - top), boxTop: Math.round(top) };
});
/** Presses the button until there is no earlier part. */
async function toTheStart(page: Page, press: (button: ReturnType<Page["getByTestId"]>) => Promise<void>): Promise<void> {
  const button = page.getByTestId("workflow-step-conversation-earlier");
  const asked = async () => ((await button.count()) ? await button.getAttribute("aria-disabled", { timeout: 1_000 }).catch(() => null) : "gone");
  for (let parts = 0; (await asked()) !== "gone"; parts++) {
    expect(parts).toBeLessThan(10);
    await press(button);
    await expect.poll(asked, { timeout: 10_000 }).not.toBe("true");
  }
}
const atEnd = (page: Page) => boxOf(page).evaluate((box) => box.scrollHeight - box.scrollTop - box.clientHeight < 2);

test("[TC-PDAUTO-511] each press puts the part before above what is read, which stays where it is, up to the first entry", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await open(page);
  const copy = en.workflows.runView.conversation;
  const button = page.getByTestId("workflow-step-conversation-earlier");
  const said = page.getByTestId("workflow-step-conversation-earlier-said");
  await expect(page.getByTestId("workflow-step-conversation-start")).toHaveText(copy.startMissing);
  await expect.poll(() => atEnd(page)).toBe(true);
  // From the top of the box, from the middle of it, and again from the top: by the mouse and by the keyboard.
  for (const [press, top] of [[0, 0], [1, 777], [2, 0]] as const) {
    if (!(await button.count())) break;
    await boxOf(page).evaluate((box, to) => { box.scrollTop = to; }, top);
    const [before, count] = [await read(page), await entries(page).count()];
    if (press === 1) await button.click();
    else await button.press("Enter");
    await expect(said).not.toBeEmpty({ timeout: 10_000 });
    expect(await entries(page).count()).toBeGreaterThan(count);
    const after = await read(page);
    expect([press, after.words]).toEqual([press, before.words]);
    expect(Math.abs(after.below - before.below)).toBeLessThanOrEqual(1);
    expect(await boxOf(page).evaluate((box) => box.scrollTop)).toBeGreaterThan(top);
  }
  await toTheStart(page, (one) => one.press("Enter"));
  await expect(said).toContainText(copy.fromStart);
  await expect(page.getByTestId("workflow-step-conversation-start")).toHaveCount(0);
  // The button went with the last part, and who pressed it by keyboard is now in the conversation.
  await expect(boxOf(page)).toBeFocused();
  // All 800, the line that is left out among them, each once and in order.
  const words = await entries(page).allTextContents();
  expect(words.filter((one) => one.includes(copy.longLine))).toHaveLength(1);
  const numbers = words.flatMap((one) => /#(\d+) |payments-(\d+)\./.exec(one)?.slice(1).filter(Boolean).map(Number) ?? []);
  expect(numbers).toEqual(Array.from({ length: 800 }, (_, index) => index));
  expect(words.filter((one) => one.includes(copy.toolUnknown))).toEqual([]);
});

test("[TC-PDAUTO-511] who follows the end goes on to follow it, and the live refresh keeps the pages that were read", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const server = await open(page, { goesOn: true });
  const said = page.getByTestId("workflow-step-conversation-earlier-said");
  await expect.poll(() => atEnd(page)).toBe(true);
  await page.getByTestId("workflow-step-conversation-earlier").click();
  await expect(said).not.toBeEmpty({ timeout: 10_000 });
  expect(await atEnd(page)).toBe(true);
  const count = await entries(page).count();
  const first = await entries(page).first().textContent();
  expect(count).toBeGreaterThan(400);
  // The newest part moves on with every entry that is added; what it loses stays on the page.
  server.file = Buffer.concat([server.file, Buffer.from(Array.from({ length: 30 }, (_, index) => entry(801 + index)).join(""))]);
  await expect(entries(page)).toHaveCount(count + 30, { timeout: 15_000 });
  expect(await atEnd(page)).toBe(true);
  // Somebody who reads further up stays there.
  await boxOf(page).evaluate((box) => { box.scrollTop = 1_000; });
  const reading = await read(page);
  // More than one part at once, as after an hour in another tab: what is between is read as well.
  server.file = Buffer.concat([server.file, Buffer.from(Array.from({ length: 900 }, (_, index) => entry(831 + index)).join(""))]);
  await expect(entries(page)).toHaveCount(count + 930, { timeout: 30_000 });
  await expect(boxOf(page)).not.toContainText(en.workflows.runView.conversation.gap);
  expect(await read(page)).toEqual(reading);
  expect(await entries(page).first().textContent()).toBe(first);
});

test("[TC-PDWEB-545] pressed while a part in between is read, and that reading fails: the part that was asked for is read all the same", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const server = await open(page, { goesOn: true });
  const button = page.getByTestId("workflow-step-conversation-earlier");
  const said = page.getByTestId("workflow-step-conversation-earlier-said");
  await button.click();
  await expect(said).not.toBeEmpty({ timeout: 10_000 });
  let lose = (): void => undefined;
  server.lost = new Promise<void>((settle) => { lose = settle; });
  server.file = Buffer.concat([server.file, Buffer.from(Array.from({ length: 900 }, (_, index) => entry(801 + index)).join(""))]);
  await expect.poll(() => server.held, { timeout: 15_000 }).toBe(1);
  await button.click();
  await expect(button).toHaveAttribute("aria-disabled", "true");
  await expect(said).toBeEmpty();
  // The page stops asking by itself, so nothing but the press is left to get the part.
  server.ended = true;
  await expect(page.getByTestId("workflow-step-conversation-problem")).toBeVisible({ timeout: 15_000 });
  const count = await entries(page).count();
  lose();
  await expect(said).not.toBeEmpty({ timeout: 15_000 });
  expect(await entries(page).count()).toBeGreaterThan(count);
  await expect(page.locator("[data-testid='workflow-step-conversation-earlier'][aria-disabled='true']")).toHaveCount(0);
});

test("[TC-PDAUTO-512] a file that became shorter says so and is read from its end again", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const server = await open(page, { lang: "ko" });
  const copy = ko.workflows.runView.conversation;
  server.file = Buffer.from(entry(0) + entry(1));
  await page.getByTestId("workflow-step-conversation-earlier").click();
  await expect(page.getByTestId("workflow-step-conversation-earlier-said")).toHaveText(copy.problems.CONVERSATION_CHANGED);
  await expect(entries(page)).toHaveCount(2, { timeout: 10_000 });
  await expect(page.getByTestId("workflow-step-conversation-earlier")).toHaveCount(0);
  await expect(page.getByTestId("workflow-step-conversation-earlier-said")).toHaveText(copy.problems.CONVERSATION_CHANGED);
  await shot(page, "conversation-changed-390-ko");
});

for (const [width, height] of [[1440, 900], [768, 1024], [390, 844], [320, 568]] as const) {
  for (const lang of ["ko", "en"] as const) {
    test(`[TC-PDAUTO-511] the way back fits the screen (${width}, ${lang})`, async ({ page }) => {
      await page.setViewportSize({ width, height });
      await open(page, { lang, dark: width === 390 && lang === "en" });
      const button = page.getByTestId("workflow-step-conversation-earlier");
      const look = async (state: string): Promise<void> => {
        expect(await clipped(page, '[data-testid="workflow-step-conversation"]')).toEqual([]);
        await button.or(page.getByTestId("workflow-step-conversation-earlier-said")).first().evaluate((one) => one.scrollIntoView({ block: "center" }));
        await shot(page, `conversation-${state}-${width}-${lang}`);
      };
      await look("opened");
      await boxOf(page).evaluate((box) => { box.scrollTop = 0; });
      await button.click();
      await expect(page.getByTestId("workflow-step-conversation-earlier-said")).not.toBeEmpty({ timeout: 10_000 });
      await look("earlier");
      await toTheStart(page, (one) => one.click());
      await boxOf(page).getByText(lang === "ko" ? ko.workflows.runView.conversation.longLine : en.workflows.runView.conversation.longLine).evaluate((one) => one.scrollIntoView({ block: "center" }));
      await look("start");
    });
  }
}
