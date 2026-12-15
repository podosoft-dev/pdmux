import { devices, type Browser, type Locator, type Page } from "@playwright/test";
import { expect, test } from "../helpers/pdmux-test";
import { ready } from "../helpers/pdmux-hydration";
import { mockApprovals, QUIET, WAITING } from "../helpers/attention";

/**
 * What pdmux found in the hosts' Git reports, on home (docs/CLAIMS.md §9): two checkouts of one repository on two
 * hosts with the same file changed. Drawn in the claims section, apart from the claims, quiet (no colour, no count).
 * The answer of `GET /claims` is mocked in the shape the API's own route test reads back ([TC-PDCOORD-112]); the
 * "nothing found" case also runs once against the real route.
 *
 * - [TC-PDWEB-359] shown without any claim, with a long address (wrapped whole, never cut), a cut list of many files
 *   and three pairs, at 1440, 390 and 320; and a reader without file names (null) still reads a sentence.
 * - [TC-PDWEB-360] not there when there is neither a claim nor a found overlap, also from an older server's answer.
 */

const LONG_REPO = "github.com/example-organization/a-repository-with-a-rather-long-name-for-layout-checks";
const MANY = Array.from({ length: 10 }, (_, index) => `packages/server/src/handlers/a-rather-long-folder-name/file-${index + 1}.ts`);
const side = (host: Record<string, unknown>, name: string, branch: string | null) => ({ hostId: String(host.id), host: String(host.label), name, branch });
const SEEN = {
  overlaps: [
    { repo: LONG_REPO, a: side(WAITING, "app", "feature/seen-layout"), b: side(QUIET, "app-copy", "feature/seen-layout"), sameBranch: true, files: MANY, count: 37, countAtLeast: true },
    { repo: "gitlab.example.com/team/api", a: side(WAITING, "api", "main"), b: side(QUIET, "api", "fix/login"), sameBranch: false, files: ["src/auth.ts", "README.md"], count: 2, countAtLeast: false },
    { repo: "github.com/org/docs", a: side(WAITING, "docs", "main"), b: side(QUIET, "docs", "main"), sameBranch: true, files: ["index.md"], count: 1, countAtLeast: false },
  ],
  more: false,
  freshSec: 300,
};
const NO_NAMES = { ...SEEN, overlaps: [{ ...SEEN.overlaps[0]!, repo: null, files: null }] };

async function mock(page: Page, body: unknown): Promise<void> {
  await page.route("**/api/hosts", (route) => (route.request().method() === "GET" ? route.fulfill({ json: [WAITING, QUIET] }) : route.fallback()));
  await mockApprovals(page, 0);
  await page.route("**/api/claims", (route) => (route.request().method() === "GET" ? route.fulfill({ json: body }) : route.fallback()));
}

/** Opens home and waits for the claims read, so "not there" is said after the answer came. Returns that answer. */
async function openHome(page: Page): Promise<unknown> {
  const read = page.waitForResponse((response) => response.url().endsWith("/api/claims") && response.request().method() === "GET");
  await ready(page, "/");
  return (await read).json();
}

type Look = { width: number; height: number; locale: "ko" | "en"; scheme: "light" | "dark" };
async function view(browser: Browser, baseURL: string | undefined, e2eState: string, look: Look, body: unknown | null) {
  const phone = look.width < 600;
  const context = await browser.newContext({ ...(phone ? devices["Pixel 7"] : {}), baseURL, storageState: e2eState, viewport: { width: look.width, height: look.height }, colorScheme: look.scheme });
  await context.addCookies([{ name: "locale", value: look.locale, url: baseURL! }]);
  const page = await context.newPage();
  if (body !== null) await mock(page, body);
  const answer = await openHome(page);
  return { page, answer, section: page.getByTestId(phone ? "phone-home-claims" : "overview-claims"), count: page.getByTestId(phone ? "phone-home-claims-count" : "overview-claims-count"), close: () => context.close() };
}

/** Every part of every row stays inside its row, the page does not scroll sideways, and nothing in it is coloured. */
async function expectQuietFit(section: Locator, label: string): Promise<void> {
  const problems = await section.evaluate((element) => {
    const found: string[] = [];
    for (const row of element.querySelectorAll("[data-testid='home-seen-row']")) {
      const box = row.getBoundingClientRect();
      for (const part of row.querySelectorAll("[data-testid^='home-seen-']")) {
        const rect = part.getBoundingClientRect();
        if (rect.width === 0 || rect.height === 0) found.push(`${part.getAttribute("data-testid")} is not drawn`);
        if (rect.left < box.left - 0.5 || rect.right > box.right + 0.5) found.push(`${part.getAttribute("data-testid")} reaches past its row`);
      }
    }
    for (const node of element.querySelectorAll("[data-testid='home-seen'] *")) {
      if (/\b(bg-status|text-status|status-chip|bg-primary|text-destructive|bg-destructive)/.test(node.getAttribute("class") ?? "")) found.push(`coloured: ${node.getAttribute("class")}`);
    }
    const page = document.scrollingElement!;
    if (page.scrollWidth > page.clientWidth + 1) found.push(`the page scrolls sideways (${page.scrollWidth} > ${page.clientWidth})`);
    return found;
  });
  expect(problems, `${label}: the found overlaps do not fit or are not quiet`).toEqual([]);
}

const LOOKS: Look[] = [
  { width: 1440, height: 900, locale: "ko", scheme: "light" },
  { width: 1440, height: 900, locale: "ko", scheme: "dark" },
  { width: 390, height: 844, locale: "ko", scheme: "light" },
  { width: 390, height: 844, locale: "ko", scheme: "dark" },
  { width: 390, height: 844, locale: "en", scheme: "light" },
  { width: 320, height: 568, locale: "ko", scheme: "light" },
  { width: 320, height: 568, locale: "ko", scheme: "dark" },
];

/**
 * The count of files not named ("and 27 more") is drawn, not cut by the two-line clamp: a range over its digits lies
 * inside every box between the text and the files line. `toContainText` cannot see this, since a clipped text is
 * still in the page.
 */
async function expectRestShown(files: Locator, rest: number, label: string): Promise<void> {
  const problem = await files.evaluate((element, digits) => {
    const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
    let last: { node: Text; at: number } | null = null;
    for (let node = walker.nextNode() as Text | null; node; node = walker.nextNode() as Text | null) {
      const at = node.data.lastIndexOf(digits);
      if (at >= 0) last = { node, at };
    }
    if (!last) return `no ${digits} in the files line`;
    const range = document.createRange();
    range.setStart(last.node, last.at);
    range.setEnd(last.node, last.at + digits.length);
    const rect = range.getBoundingClientRect();
    for (let box: Element | null = last.node.parentElement; box && box !== element.parentElement; box = box.parentElement) {
      const outer = box.getBoundingClientRect();
      if (rect.top < outer.top - 0.5 || rect.bottom > outer.bottom + 0.5 || rect.left < outer.left - 0.5 || rect.right > outer.right + 0.5) return `${digits} is cut by <${box.tagName.toLowerCase()} class="${box.getAttribute("class")}">`;
    }
    return null;
  }, String(rest));
  expect(problem, `${label}: the count of files not named is cut`).toBeNull();
}

// One width per test: each opens home once, so the first page of a cold server fits the test's time (all seven in one
// test ran past 30 s).
for (const look of LOOKS) {
  const label = `${look.width}x${look.height} ${look.locale} ${look.scheme}`;
  test(`[TC-PDWEB-359] home shows what pdmux found without any claim, quiet and whole: ${label}`, async ({ browser, baseURL, e2eState }) => {
    const { section, count, page, close } = await view(browser, baseURL, e2eState, look, { claims: [], seen: SEEN });
    try {
      await expect(section, label).toBeVisible();
      await expect(count, `${label}: no claim, so no count`).toHaveCount(0);
      await expect(section.getByTestId("home-claims-list")).toHaveCount(0);
      await expect(section.getByTestId("home-seen-row")).toHaveCount(3);
      const first = section.getByTestId("home-seen-row").first();
      await expect(first.getByTestId("home-seen-repo")).toHaveText(LONG_REPO);
      // Whole, wrapped: cut, a phone had no way to read the rest of the address (no pointer, no tooltip).
      const cut = await first.getByTestId("home-seen-repo").evaluate((node) => node.scrollWidth - node.clientWidth);
      expect(cut, `${label}: the repository address is cut`).toBeLessThanOrEqual(0);
      await expect(first.getByTestId("home-seen-hosts")).toContainText(String(WAITING.label));
      await expect(first.getByTestId("home-seen-hosts")).toContainText(String(QUIET.label));
      await expect(first.getByTestId("home-seen-hosts")).toContainText("feature/seen-layout");
      await expect(first.getByTestId("home-seen-files")).toContainText("file-1.ts");
      // The words are the catalogue's; the numbers are what the row must carry in every language.
      await expect(first.getByTestId("home-seen-files")).toContainText("37");
      await expect(first.getByTestId("home-seen-files")).toContainText("27");
      if (look.locale === "en") await expect(first.getByTestId("home-seen-files")).toContainText("Same files (at least 37): packages/");
      // Different branches are not said.
      await expect(section.getByTestId("home-seen-hosts").nth(1)).not.toContainText("fix/login");
      await expectRestShown(first.getByTestId("home-seen-files"), 27, label);
      await expectQuietFit(section, label);
      await page.waitForTimeout(300);
      await section.screenshot({ path: test.info().outputPath(`seen-${look.width}-${look.locale}-${look.scheme}.png`) });
    } finally {
      await close();
    }
  });
}

test("[TC-PDWEB-359] without file names (a reader that may not see them) the row still reads as a sentence", async ({ browser, baseURL, e2eState }) => {
  for (const locale of ["ko", "en"] as const) {
    const { section, close } = await view(browser, baseURL, e2eState, { width: 390, height: 844, locale, scheme: "light" }, { claims: [], seen: NO_NAMES });
    try {
      await expect(section.getByTestId("home-seen-row")).toHaveCount(1);
      await expect(section.getByTestId("home-seen-repo")).toHaveText("app");
      if (locale === "en") await expect(section.getByTestId("home-seen-files")).toHaveText("Same files (at least 37)");
      else await expect(section.getByTestId("home-seen-files")).toHaveText(/^[^:/]*37[^:/]*$/);
      await section.screenshot({ path: test.info().outputPath(`seen-null-files-390-${locale}.png`) });
    } finally {
      await close();
    }
  }
});

test("[TC-PDWEB-360] home has no claims section when nothing is claimed and nothing is found", async ({ browser, baseURL, e2eState }) => {
  // The real route first: the answer carries `seen`, and with nothing in it the section stays away.
  const real = await view(browser, baseURL, e2eState, LOOKS[0]!, null);
  try {
    expect(real.answer).toMatchObject({ claims: [], seen: { overlaps: [], more: false } });
    await expect(real.page.getByTestId("overview-dashboard")).toBeVisible();
    await expect(real.section).toHaveCount(0);
  } finally {
    await real.close();
  }
  for (const body of [{ claims: [], seen: { overlaps: [], more: false, freshSec: 300 } }, { claims: [] }]) {
    for (const look of [LOOKS[0]!, LOOKS[2]!]) {
      const { page, section, close } = await view(browser, baseURL, e2eState, look, body);
      try {
        await expect(page.getByTestId(look.width < 600 ? "phone-home" : "overview-dashboard")).toBeVisible();
        await expect(section).toHaveCount(0);
        await expect(page.getByTestId("home-seen")).toHaveCount(0);
      } finally {
        await close();
      }
    }
  }
});
