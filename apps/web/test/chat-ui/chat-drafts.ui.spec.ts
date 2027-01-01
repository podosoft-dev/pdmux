import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { HOST } from "./fixtures";

/** What somebody wrote and did not send, over the end of its session, in the window's real panel. */

interface Session {
  tmuxId: string;
  name: string;
  createdAt: number;
}
const DEPLOY: Session = { tmuxId: "$1", name: "deploy", createdAt: 100 };
const PAYROLL: Session = { tmuxId: "$1", name: "payroll", createdAt: 200 };
const LOGS: Session = { tmuxId: "$2", name: "logs", createdAt: 50 };
const AT = "2026-12-25T05:00:00.000Z";
const WORDS = "Check the coupon total 🚀";

/**
 * Sessions with an AI chat and no note, as `chat.service.ts` answers for them: a bare id is the session that runs under
 * it now, and a chat whose session was missing from one report takes nothing more, also once the session is back.
 */
class Fleet {
  /** Every write the page made. */
  readonly writes: string[] = [];
  private running: Session[] = [];
  private readonly closed = new Set<string>();

  report(now: Session[]): void {
    for (const one of this.running) if (!now.includes(one)) this.closed.add(one.name);
    this.running = now;
  }

  private chat(one: Session) {
    const connected = !this.closed.has(one.name);
    return {
      id: `chat-${one.name}`, hostId: HOST, hostLabel: "build-01", backend: "tmux", sessionKey: one.tmuxId, name: one.name, provider: "claude",
      connected, state: connected ? "idle" : "ended", createdAt: AT, updatedAt: AT,
    };
  }

  async serve(page: Page): Promise<void> {
    await page.route("**/api/**", async (route) => {
      const url = new URL(route.request().url());
      const path = url.pathname.replace(/^\/api/, "");
      if (route.request().method() !== "GET" && path !== "/chat/seen") this.writes.push(path);
      const ok = (json: unknown): Promise<void> => route.fulfill({ json });
      if (path === "/notes") return ok({ sessions: [] });
      if (path === "/notes/session") return ok({ notes: [], next: null, retentionDays: 30, endedAt: null, asOf: AT });
      if (path === "/chat/unseen") return ok({ sessions: [], asOf: AT });
      if (path === "/chat/seen") return ok({ seenAt: AT });
      if (path === "/chat/session") {
        const one = this.running.find((running) => running.tmuxId === url.searchParams.get("sessionKey"));
        return ok({ session: one ? { conversations: [this.chat(one)] } : null, asOf: AT });
      }
      const known = [DEPLOY, PAYROLL, LOGS].find((one) => path === `/conversations/chat-${one.name}`);
      if (known) return ok({ conversation: this.chat(known), messages: [{ id: "m1", role: "assistant", text: `The answer of ${known.name}`, createdAt: AT }], next: null });
      return route.fulfill({ status: 404, json: { success: false, error: { code: "NOT_FOUND", message: "no" } } });
    });
  }
}

type Told = "focus" | "show" | "open" | "away" | "saved" | "report" | "person";
const tell = (page: Page, what: Told, ...given: unknown[]): Promise<unknown> =>
  page.evaluate(([name, values]) => (window as never as { panel: Record<string, (...all: unknown[]) => unknown> }).panel[name]!(...values), [what, given] as [string, unknown[]]);

const thread = (page: Page) => page.getByTestId("chat-thread");
const box = (page: Page) => page.getByTestId("chat-composer").getByRole("textbox");
const over = (page: Page) => page.getByTestId("chat-composer-ended");
const left = (page: Page) => page.getByTestId("chat-composer-left").getByRole("textbox");
const pin = (page: Page) => page.getByTestId("chat-pin");
const note = (page: Page) => page.getByRole("button", { name: "Note", exact: true });

async function shot(page: Page, name: string): Promise<void> {
  if (!process.env.SHOTS) return;
  await page.waitForTimeout(400);
  await page.screenshot({ path: join(process.env.SHOTS, `${name}.png`) });
}
async function report(page: Page, fleet: Fleet, ...now: Session[]): Promise<void> {
  fleet.report(now);
  await tell(page, "report", now);
}
async function open(page: Page): Promise<Fleet> {
  await page.setViewportSize({ width: 1440, height: 900 });
  const fleet = new Fleet();
  fleet.report([DEPLOY, LOGS]);
  await fleet.serve(page);
  await page.goto("/?panel");
  await expect(page.getByTestId("chat-panel")).toBeVisible();
  await report(page, fleet, DEPLOY, LOGS);
  return fleet;
}
async function write(page: Page): Promise<void> {
  await expect(thread(page)).toContainText("The answer of deploy");
  await box(page).fill(WORDS);
}

/** The session that has the id now: its own chat, and a box without a word of the one before. */
async function isPayroll(page: Page): Promise<void> {
  await expect(thread(page)).toContainText("The answer of payroll");
  await expect(box(page)).toHaveValue("");
  await expect(left(page)).toHaveCount(0);
}

for (const where of ["on screen", "behind another chat"]) {
  test(`[TC-PDCOORD-322] an AI chat that ended ${where} says so on the way back, with what was in the box to copy`, async ({ page }) => {
    await page.addInitScript(() => Object.defineProperty(navigator, "clipboard", { value: { writeText: async (text: string) => void Object.assign(window, { copied: text }) } }));
    const fleet = await open(page);
    await write(page);
    if (where === "on screen") {
      await report(page, fleet, LOGS);
      await expect(left(page)).toHaveValue(WORDS);
      await tell(page, "focus", "$2");
    } else {
      await tell(page, "focus", "$2");
      await report(page, fleet, LOGS);
    }
    await expect(thread(page)).toContainText("The answer of logs");
    await expect(box(page)).toHaveValue("");
    await tell(page, "focus", "$1");
    await expect(over(page)).toBeVisible();
    await expect(page.getByTestId("chat-ended")).toBeVisible();
    await expect(box(page)).toHaveCount(0);
    await expect(left(page)).toHaveValue(WORDS);
    await expect(thread(page)).not.toContainText("Nothing has been said");
    await shot(page, `ended-${where.replaceAll(" ", "-")}`);
    await page.getByTestId("chat-composer-left").getByRole("button", { name: "Copy", exact: true }).click();
    expect(await page.evaluate(() => (window as never as { copied: string }).copied)).toBe(WORDS);
    await report(page, fleet, PAYROLL, LOGS);
    await isPayroll(page);
    expect(fleet.writes).toEqual([]);
  });
}

for (const how of ["an opened", "a pinned"]) {
  test(`[TC-PDCOORD-323] what was written in ${how} chat stays with it when its id is another's in one report`, async ({ page }) => {
    const fleet = await open(page);
    await tell(page, "focus", "$2");
    await tell(page, "show", "$1", "deploy");
    await write(page);
    if (how === "a pinned") await pin(page).click();
    await report(page, fleet, PAYROLL, LOGS);
    await expect(over(page)).toBeVisible();
    await expect(left(page)).toHaveValue(WORDS);
    await expect(thread(page)).toContainText("The answer of deploy");
    await tell(page, "show", "$1", "payroll");
    await isPayroll(page);
  });
}

for (const from of ["another page", "a closed panel"]) {
  test(`[TC-PDCOORD-323] a pinned chat whose id became another's has its words on the way back from ${from}`, async ({ page }) => {
    const fleet = await open(page);
    await write(page);
    await pin(page).click();
    await tell(page, "focus", "$2");
    if (from === "another page") await tell(page, "away", true);
    else await page.getByTestId("chat-close").click();
    await expect(page.getByTestId("chat-panel")).toHaveCount(0);
    await report(page, fleet, PAYROLL, LOGS);
    if (from === "another page") await tell(page, "away", false);
    else await tell(page, "open");
    await expect(over(page)).toBeVisible();
    await expect(left(page)).toHaveValue(WORDS);
    await expect(box(page)).toHaveCount(0);
    await expect(thread(page)).not.toContainText("payroll");
    await expect(pin(page)).toHaveAttribute("aria-pressed", "true");
    await pin(page).click();
    await expect(thread(page)).toContainText("The answer of logs");
    await tell(page, "focus", "$1");
    await isPayroll(page);
  });
}

test("[TC-PDCOORD-323] a panel that follows the pane turns to its new session, with an empty box", async ({ page }) => {
  const fleet = await open(page);
  await write(page);
  await report(page, fleet, PAYROLL, LOGS);
  await isPayroll(page);
});

test("[TC-PDCOORD-322] [TC-PDCOORD-324] a chat opened again while its session is missing runs on once that is back", async ({ page }) => {
  const fleet = await open(page);
  await write(page);
  await tell(page, "focus", "$2");
  await report(page, fleet, LOGS);
  await tell(page, "focus", "$1");
  await expect(over(page)).toBeVisible();
  await report(page, fleet, DEPLOY, LOGS);
  await expect(box(page)).toHaveValue(WORDS);
  await expect(over(page)).toHaveCount(0);
  await expect(thread(page)).toContainText("The answer of deploy");
});

for (const how of ["followed", "opened", "pinned"]) {
  test(`[TC-PDCOORD-324] a session missing from one report has its ${how} chat as before once it is back`, async ({ page }) => {
    const fleet = await open(page);
    if (how !== "followed") {
      await tell(page, "focus", "$2");
      await tell(page, "show", "$1", "deploy");
    }
    await write(page);
    await note(page).click();
    if (how === "pinned") await pin(page).click();
    await report(page, fleet, LOGS);
    // Said at once: a session that really ended looks the same.
    await expect(over(page)).toBeVisible();
    await report(page, fleet, DEPLOY, LOGS);
    await expect(box(page)).toHaveValue(WORDS);
    await expect(over(page)).toHaveCount(0);
    await expect(page.getByTestId("chat-ended")).toHaveCount(0);
    await expect(thread(page)).toContainText("The answer of deploy");
    await expect(note(page)).toHaveAttribute("aria-pressed", "true");
    await expect(pin(page)).toHaveAttribute("aria-pressed", String(how === "pinned"));
    expect(await tell(page, "saved")).toEqual(how === "pinned" ? ["$1", 100] : null);
    // The end that comes later is still one.
    await report(page, fleet, LOGS);
    await expect(over(page)).toBeVisible();
    await expect(left(page)).toHaveValue(WORDS);
    expect(fleet.writes).toEqual([]);
  });
}

test("[TC-PDDESKTOP-101] the box of a session both people can see is each one's own", async ({ page }) => {
  await open(page);
  await write(page);
  await tell(page, "person", "second");
  await expect(thread(page)).toContainText("The answer of deploy");
  await expect(box(page)).toHaveValue("");
  await box(page).fill("the second one's");
  await tell(page, "person", "first");
  await expect(box(page)).toHaveValue(WORDS);
  await tell(page, "person", "second");
  await expect(box(page)).toHaveValue("the second one's");
});
