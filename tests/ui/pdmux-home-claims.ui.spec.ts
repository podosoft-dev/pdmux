import { devices, type Browser, type Locator, type Page } from "@playwright/test";
import { expect, test } from "../helpers/pdmux-test";
import { ready } from "../helpers/pdmux-hydration";
import { mockApprovals, QUIET, WAITING } from "../helpers/attention";
import { e2eOwnerState } from "../helpers/pdmux-accounts";

/**
 * The work claims section on home (docs/CLAIMS.md): a quiet section, drawn only when the
 * organization has a claim, grouped by repository. Everything here is mocked at the browser:
 * the claims, the hosts and the approvals. Nothing is set or released on the server.
 *
 * - [TC-PDWEB-147] the section is not there without claims, on a PC and a phone.
 * - [TC-PDWEB-148] at 1440, 390 and 320 every row's parts sit side by side or wrap, never on
 *   top of each other and never past the row; at 1440 a row is one line.
 * - [TC-PDWEB-149] an overlapping row carries one warning chip naming the other session, and
 *   the counts that ask a person to act do not change because of it.
 * - [TC-PDWEB-150] an administrator releases a row behind a confirm; a member has no release.
 * - [TC-PDWEB-271] the longest issue key a run can name (a GitHub owner of 39 and a repository of
 *   100) shows whole, folded on lines of its own, and nothing in its row reaches past it.
 */

const LONG_REPO = "github.com/example-organization/a-repository-with-a-rather-long-name-for-layout";
const now = Date.now();
const at = (minutesAgo: number): string => new Date(now - minutesAgo * 60_000).toISOString();
const owner = (host: Record<string, unknown>, name: string, tmuxId: string) => ({
  hostId: String(host.id), hostLabel: String(host.label), backend: "tmux", sessionId: null, tmuxId, runId: null, name,
});

const API = owner(WAITING, "api-implementation-session-with-a-long-name", "$3");
const DOCS = owner(QUIET, "docs", "$5");

const CLAIM_A = {
  id: "00000000-0000-4000-8000-00000000c001", repo: LONG_REPO, issue: "PROJ-12345", branch: "feature/claims-layout-with-a-long-branch-name",
  paths: ["src/api/**", "docs/*.md"], stage: "implement", revision: 1, owner: API, createdAt: at(30), updatedAt: at(5), expiresAt: at(-600),
};
const CLAIM_B = {
  id: "00000000-0000-4000-8000-00000000c002", repo: LONG_REPO, issue: null, branch: null,
  paths: ["src/*/server.ts"], stage: "review", revision: 1, owner: DOCS, createdAt: at(20), updatedAt: at(2), expiresAt: at(-600),
};
const CLAIM_C = {
  id: "00000000-0000-4000-8000-00000000c003", repo: "org/quiet", issue: "PD-7", branch: "main",
  paths: [], stage: "plan", revision: 1, owner: DOCS, createdAt: at(90), updatedAt: at(60), expiresAt: at(-600),
};
const overlap = (other: typeof CLAIM_A | typeof CLAIM_B, mine: string, theirs: string) => ({
  claimId: other.id, repo: other.repo, issue: other.issue, branch: other.branch, stage: other.stage, owner: other.owner, pairs: [{ mine, theirs }], truncated: false,
});
const CLAIMS = [
  { ...CLAIM_A, overlaps: [overlap(CLAIM_B, "src/api/**", "src/*/server.ts")] },
  { ...CLAIM_B, overlaps: [overlap(CLAIM_A, "src/*/server.ts", "src/api/**")] },
  { ...CLAIM_C, overlaps: [] },
];
const QUIET_CLAIMS = CLAIMS.map((claim) => ({ ...claim, overlaps: [] }));
const LONGEST_KEY = `${"o".repeat(39)}/${"r".repeat(100)}#1234567`;
const LONG_KEY_CLAIMS = CLAIMS.map((claim) => (claim.id === CLAIM_A.id ? { ...claim, issue: LONGEST_KEY } : claim));

/** Mocks the hosts (one session waiting), no approvals, and the claims; records release calls. */
async function mock(page: Page, claims: unknown[]): Promise<{ released: Array<{ id: string; body: unknown }> }> {
  const released: Array<{ id: string; body: unknown }> = [];
  let list = claims as Array<{ id: string }>;
  await page.route("**/api/hosts", (route) => (route.request().method() === "GET" ? route.fulfill({ json: [WAITING, QUIET] }) : route.fallback()));
  await mockApprovals(page, 0);
  await page.route("**/api/claims", (route) => (route.request().method() === "GET" ? route.fulfill({ json: { claims: list } }) : route.fallback()));
  await page.route("**/api/claims/*/release", async (route) => {
    const id = decodeURIComponent(new URL(route.request().url()).pathname.split("/").at(-2) ?? "");
    released.push({ id, body: route.request().postDataJSON() });
    list = list.filter((claim) => claim.id !== id);
    await route.fulfill({ json: { released: true, claimId: id } });
  });
  return { released };
}

/** Opens home and waits for the claims read, so "not there" is said after the answer came. */
async function openHome(page: Page): Promise<void> {
  const read = page.waitForResponse((response) => response.url().endsWith("/api/claims") && response.request().method() === "GET");
  await ready(page, "/");
  await read;
}

/**
 * Every part of every row: none overlaps another, none reaches past its row, and the page does
 * not scroll sideways. At `oneLine` each row's parts share one line.
 */
async function expectRowsFit(section: Locator, label: string, oneLine: boolean): Promise<void> {
  const report = await section.evaluate((element, single) => {
    const problems: string[] = [];
    for (const row of element.querySelectorAll("[data-testid='home-claim']")) {
      const box = row.getBoundingClientRect();
      const parts = [...row.querySelectorAll("[data-testid^='home-claim-']")]
        .filter((part) => !part.closest("[data-testid$='-content']"))
        .map((part) => ({ name: part.getAttribute("data-testid") ?? "", rect: part.getBoundingClientRect() }))
        .filter((part) => part.rect.width > 0 && part.rect.height > 0);
      if (parts.length < 3) problems.push(`${row.getAttribute("data-pdmux-claim")}: only ${parts.length} parts drawn`);
      for (const part of parts) {
        if (part.rect.left < box.left - 0.5 || part.rect.right > box.right + 0.5) problems.push(`${part.name} reaches past its row (${part.rect.left.toFixed(1)}..${part.rect.right.toFixed(1)} in ${box.left.toFixed(1)}..${box.right.toFixed(1)})`);
      }
      for (let i = 0; i < parts.length; i += 1) {
        for (let j = i + 1; j < parts.length; j += 1) {
          const a = parts[i]!.rect;
          const b = parts[j]!.rect;
          const overlapX = Math.min(a.right, b.right) - Math.max(a.left, b.left);
          const overlapY = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
          if (overlapX > 0.5 && overlapY > 0.5) problems.push(`${parts[i]!.name} overlaps ${parts[j]!.name}`);
        }
      }
      if (single) {
        const centres = parts.map((part) => part.rect.top + part.rect.height / 2);
        if (Math.max(...centres) - Math.min(...centres) > 6) problems.push(`${row.getAttribute("data-pdmux-claim")} is not one line`);
      }
    }
    const page = document.scrollingElement!;
    if (page.scrollWidth > page.clientWidth + 1) problems.push(`the page scrolls sideways (${page.scrollWidth} > ${page.clientWidth})`);
    return problems;
  }, oneLine);
  expect(report, `${label}: rows do not fit`).toEqual([]);
}

async function phone(browser: Browser, baseURL: string | undefined, e2eState: string, width: number): Promise<{ page: Page; close: () => Promise<void> }> {
  const context = await browser.newContext({ ...devices["Pixel 7"], baseURL, storageState: e2eState, viewport: { width, height: 844 } });
  return { page: await context.newPage(), close: () => context.close() };
}

test("[TC-PDWEB-147] home has no claims section when nothing is claimed", async ({ page, browser, baseURL, e2eState }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await mock(page, []);
  await openHome(page);
  await expect(page.getByTestId("overview-dashboard")).toBeVisible();
  await expect(page.getByTestId("overview-claims")).toHaveCount(0);

  const { page: small, close } = await phone(browser, baseURL, e2eState, 390);
  try {
    await mock(small, []);
    await openHome(small);
    await expect(small.getByTestId("phone-home")).toBeVisible();
    await expect(small.getByTestId("phone-home-claims")).toHaveCount(0);
  } finally {
    await close();
  }
});

test("[TC-PDWEB-148] claim rows fit at 1440 on one line, and wrap without overlapping on a phone", async ({ page, browser, baseURL, e2eState }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await mock(page, CLAIMS);
  await openHome(page);
  const section = page.getByTestId("overview-claims");
  await expect(section.getByTestId("home-claim")).toHaveCount(3);
  await expect(section.getByTestId("home-claims-repo")).toHaveText([LONG_REPO, "org/quiet"]);
  await expectRowsFit(section, "1440", true);
  await page.screenshot({ path: test.info().outputPath("home-claims-1440.png"), fullPage: true });

  for (const width of [390, 320]) {
    const { page: small, close } = await phone(browser, baseURL, e2eState, width);
    try {
      await mock(small, CLAIMS);
      await openHome(small);
      const list = small.getByTestId("phone-home-claims");
      await expect(list.getByTestId("home-claim")).toHaveCount(3);
      await expectRowsFit(list, String(width), false);
      // Touch targets: the paths count, the overlap chip and the release are 44px high.
      for (const target of ["home-claim-paths", "home-claim-overlap", "home-claim-release"]) {
        const box = (await list.getByTestId(target).first().boundingBox())!;
        expect(box.height, `${target} at ${width}px is not a fingertip target`).toBeGreaterThanOrEqual(44);
      }
      await small.screenshot({ path: test.info().outputPath(`home-claims-${width}.png`), fullPage: true });
    } finally {
      await close();
    }
  }
});

/** The issue key is drawn whole: every character is in the element, and the element is not cut; where it is wider than its part, folded. */
async function expectIssueWhole(section: Locator, label: string, folded: boolean): Promise<void> {
  const issue = section.locator(`[data-pdmux-claim='${CLAIM_A.id}']`).getByTestId("home-claim-issue");
  await expect(issue).toHaveText(LONGEST_KEY);
  const fit = await issue.evaluate((element) => ({ cut: element.scrollWidth > element.clientWidth + 0.5, lines: Math.round(element.getBoundingClientRect().height / parseFloat(getComputedStyle(element).lineHeight)) }));
  expect(fit.cut, `${label}: the issue key is cut`).toBe(false);
  if (folded) expect(fit.lines, `${label}: the issue key is not folded`).toBeGreaterThan(1);
}

test("[TC-PDWEB-271] the longest issue key a run can name shows whole and folded, and its row does not spill", async ({ page, browser, baseURL, e2eState }) => {
  for (const width of [1440, 1024]) {
    await page.setViewportSize({ width, height: 900 });
    await mock(page, LONG_KEY_CLAIMS);
    await openHome(page);
    const section = page.getByTestId("overview-claims");
    await expect(section.getByTestId("home-claim")).toHaveCount(3);
    await expectRowsFit(section, String(width), false);
    await expectIssueWhole(section, String(width), false);
    await page.screenshot({ path: test.info().outputPath(`home-claims-long-key-${width}.png`), fullPage: true });
  }
  for (const width of [390, 320]) {
    const { page: small, close } = await phone(browser, baseURL, e2eState, width);
    try {
      await mock(small, LONG_KEY_CLAIMS);
      await openHome(small);
      const list = small.getByTestId("phone-home-claims");
      await expect(list.getByTestId("home-claim")).toHaveCount(3);
      await expectRowsFit(list, String(width), false);
      await expectIssueWhole(list, String(width), true);
      await small.screenshot({ path: test.info().outputPath(`home-claims-long-key-${width}.png`), fullPage: true });
    } finally {
      await close();
    }
  }
});

test("[TC-PDWEB-149] an overlap is one warning chip naming the other session, and asks nothing of the counts", async ({ page, browser, baseURL, e2eState }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await mock(page, QUIET_CLAIMS);
  await openHome(page);
  const needs = page.getByTestId("overview-needs-count");
  await expect(needs).toHaveText("1");
  const navCount = page.locator("[data-testid='shell-nav-count']");
  const before = { needs: await needs.textContent(), nav: await navCount.allTextContents() };

  await mock(page, CLAIMS);
  await openHome(page);
  const section = page.getByTestId("overview-claims");
  const rows = section.getByTestId("home-claim");
  await expect(rows.filter({ has: page.getByTestId("home-claim-overlap") })).toHaveCount(2);
  await expect(section.locator(`[data-pdmux-claim='${CLAIM_A.id}']`).getByTestId("home-claim-overlap")).toHaveText(`Overlaps ${DOCS.name}`);
  await expect(section.locator(`[data-pdmux-claim='${CLAIM_C.id}']`).getByTestId("home-claim-overlap")).toHaveCount(0);
  // Nothing else in the section is coloured.
  const coloured = await section.evaluate((element) => [...element.querySelectorAll("[class*='text-status-']")].length);
  expect(coloured, "only the two overlap chips carry a status colour").toBe(2);
  await section.locator(`[data-pdmux-claim='${CLAIM_A.id}']`).getByTestId("home-claim-overlap").hover();
  await expect(page.getByTestId("home-claim-overlap-content")).toContainText("src/api/** ↔ src/*/server.ts");
  // The counts are what they were without the overlap.
  await expect(needs).toHaveText(before.needs ?? "");
  expect(await navCount.allTextContents()).toEqual(before.nav);

  const { page: small, close } = await phone(browser, baseURL, e2eState, 390);
  try {
    await mock(small, CLAIMS);
    await openHome(small);
    await small.getByTestId("phone-home-claims").locator(`[data-pdmux-claim='${CLAIM_B.id}']`).getByTestId("home-claim-overlap").tap();
    await expect(small.getByTestId("home-claim-overlap-content")).toContainText("src/*/server.ts ↔ src/api/**");
  } finally {
    await close();
  }
});

test("[TC-PDWEB-150] an administrator releases a claim behind a confirm", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const { released } = await mock(page, CLAIMS);
  await openHome(page);
  const row = page.getByTestId("overview-claims").locator(`[data-pdmux-claim='${CLAIM_C.id}']`);
  await row.getByTestId("home-claim-release").click();
  const dialog = page.getByTestId("home-claim-release-confirm");
  await expect(dialog).toBeVisible();
  // Cancel releases nothing.
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  expect(released).toEqual([]);
  await row.getByTestId("home-claim-release").click();
  await page.getByTestId("home-claim-release-confirm-confirm").click();
  await expect.poll(() => released).toEqual([{ id: CLAIM_C.id, body: { force: true } }]);
  await expect(page.getByTestId("overview-claims").locator(`[data-pdmux-claim='${CLAIM_C.id}']`)).toHaveCount(0);
});

test("[TC-PDWEB-150] a member of the organization has no release", async ({ browser, baseURL }) => {
  const headers = { origin: baseURL ?? "" };
  const owner = await browser.newContext({ baseURL, storageState: e2eOwnerState });
  const member = await browser.newContext({ baseURL });
  const email = `claims-member-${Date.now()}@example.com`;
  const password = "Podokit3e-Str0ng!pw";
  let userId = "";
  try {
    const organizationId = ((await (await owner.request.get("/api/auth/get-session")).json()) as { session?: { activeOrganizationId?: string } }).session?.activeOrganizationId;
    expect(organizationId, "the e2e owner acts in an organization").toBeTruthy();
    const created = await owner.request.post("/api/auth/admin/create-user", { headers, data: { email, password, name: "Claims Member", role: "user" } });
    expect(created.ok(), await created.text()).toBeTruthy();
    userId = ((await created.json()) as { user?: { id?: string } }).user?.id ?? "";
    const joined = await owner.request.post("/api/account/org-member", { headers, data: { organizationId, userId, role: "member" } });
    expect(joined.ok(), await joined.text()).toBeTruthy();
    expect((await member.request.post("/api/auth/sign-in/email", { headers, data: { email, password } })).ok()).toBeTruthy();
    expect((await member.request.post("/api/auth/organization/set-active", { headers, data: { organizationId } })).ok()).toBeTruthy();
    expect(await (await member.request.get("/api/fleet/scope")).json()).toEqual({ personal: false, canManage: false });

    const page = await member.newPage();
    await page.setViewportSize({ width: 1440, height: 900 });
    await mock(page, CLAIMS);
    await openHome(page);
    await expect(page.getByTestId("overview-claims").getByTestId("home-claim")).toHaveCount(3);
    await expect(page.getByTestId("home-claim-release")).toHaveCount(0);
  } finally {
    if (userId) await owner.request.post("/api/auth/admin/remove-user", { headers, data: { userId } });
    await member.close();
    await owner.close();
  }
});
