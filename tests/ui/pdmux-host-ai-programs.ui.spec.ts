import { WebSocket } from "ws";
import { agentDownstreamSchema, agentUpstreamSchema, type AiPrograms } from "@pdmux/protocol";
import type { APIRequestContext, Page } from "@playwright/test";
import { expect, test } from "../helpers/pdmux-test";
import { mockAppearance } from "../helpers/appearance";
import { text } from "../helpers/catalogue";
import { expectControlsInside, expectOnScreen, expectViewportBound } from "../helpers/geometry";
import { ready } from "../helpers/pdmux-hydration";

// The host settings card that lists the AI CLIs a host's agent found and takes the
// account label each one bills to. The look arrives the way an agent sends it — in the
// hello of a socket on a throwaway host — so the spec covers protocol → row → view →
// screen, not a mocked response. The host is removed at the end.

const LOOK: AiPrograms = {
  checkedAt: Math.floor(Date.now() / 1000) - 60,
  programs: [
    { id: "claude", version: "2.1.340" },
    { id: "codex", version: "0.175.0" },
    { id: "opencode", version: "1.19.6", models: ["local/qwen3-27b", "local/gpt-oss-120b"] },
  ],
};

// The agent says offPath of a CLI that pdmux installed and the host's shell does not find.
const OFF_PATH: AiPrograms = {
  checkedAt: LOOK.checkedAt,
  programs: [{ id: "claude", version: "2.1.340", offPath: true }, { id: "codex", version: "0.175.0" }],
};

/** A picture of the card, only where a folder is given for them. */
async function shot(page: Page, name: string): Promise<void> {
  const folder = process.env.PDMUX_SHOT_DIR;
  if (folder) await page.getByTestId("host-ai-programs").screenshot({ path: `${folder}/${name}.png` });
}

interface FakeAgent {
  hostId: string;
  close(): Promise<void>;
}

async function hostWithAgent(request: APIRequestContext, baseURL: string, look: AiPrograms | null): Promise<FakeAgent> {
  const created = await request.post("/api/hosts", { data: { label: `e2e-ai-programs-${Date.now()}` } });
  expect(created.ok(), "create an isolated test host").toBeTruthy();
  const { id: hostId } = (await created.json()) as { id: string };
  const minted = await request.post(`/api/hosts/${hostId}/tokens`, { data: { name: "ai-programs-test" } });
  expect(minted.ok(), "mint an ephemeral test credential").toBeTruthy();
  const { token } = (await minted.json()) as { token: string };
  const url = new URL("/agent/ws", baseURL);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  const socket = new WebSocket(url, { headers: { "x-api-key": token } });
  let welcomed = false;
  const send = (value: unknown): void => socket.send(JSON.stringify(agentUpstreamSchema.parse(value)));
  socket.on("open", () => send({ type: "hello", hello: {
    protocolVersion: 1, agentVersion: "0.12.3", hostname: "test-agent", os: "linux", arch: "amd64", capabilities: [],
    ...(look ? { aiPrograms: look } : {}),
  } }));
  socket.on("message", (raw) => {
    const parsed = agentDownstreamSchema.safeParse(JSON.parse(raw.toString()) as unknown);
    if (!parsed.success) return;
    if (parsed.data.type === "welcome") welcomed = true;
    if (parsed.data.type === "ping") send({ type: "pong", ts: Math.floor(Date.now() / 1000) });
  });
  await expect.poll(() => welcomed, { timeout: 10_000 }).toBe(true);
  return {
    hostId,
    async close() {
      socket.close();
      expect((await request.delete(`/api/hosts/${hostId}`).catch(() => null))?.ok(), "remove the test host").toBe(true);
    },
  };
}

async function openHost(page: Page, hostId: string): Promise<void> {
  await ready(page, `/?preferences=hosts&host=${hostId}`);
  await expect(page.getByTestId("host-ai-programs")).toBeVisible();
}

function row(page: Page, program: string) {
  return page.locator(`[data-testid="host-ai-program"][data-program="${program}"]`);
}

test.describe.serial("host AI programs card", () => {
  test("[TC-PDAUTO-008] shows the AI CLIs and versions the agent reported", async ({ page, request, baseURL }) => {
    const agent = await hostWithAgent(request, baseURL!, LOOK);
    try {
      await openHost(page, agent.hostId);
      await expect(row(page, "claude").getByTestId("host-ai-program-version")).toHaveText("2.1.340");
      await expect(row(page, "codex").getByTestId("host-ai-program-version")).toHaveText("0.175.0");
      await expect(row(page, "opencode")).toContainText("2 models");
      // A profile the look did not find is "not found" — the look was made.
      await expect(row(page, "gemini").getByTestId("host-ai-program-version")).toHaveText("Not found");
    } finally {
      await agent.close();
    }
  });

  test("[TC-PDAUTO-008] says not reported, never not found, for an agent that has not looked", async ({ page, request, baseURL }) => {
    const agent = await hostWithAgent(request, baseURL!, null);
    try {
      await openHost(page, agent.hostId);
      await expect(page.getByTestId("host-ai-programs-checked")).toHaveText("This host's agent has not reported its AI programs yet.");
      await expect(row(page, "claude").getByTestId("host-ai-program-version")).toHaveText("Not reported");
    } finally {
      await agent.close();
    }
  });

  test("[TC-PDWEB-607] says which command a shell does not find and what to add to PATH, of that CLI alone", async ({ page, request, baseURL }) => {
    const said = { command: "claude", folder: "$HOME/.local/bin" };
    const older = await hostWithAgent(request, baseURL!, LOOK);
    try {
      await openHost(page, older.hostId);
      await expect(row(page, "claude").getByTestId("host-ai-program-version")).toHaveText("2.1.340");
      await expect(page.getByTestId("host-ai-program-off-path")).toHaveCount(0);
    } finally {
      await older.close();
    }
    const agent = await hostWithAgent(request, baseURL!, OFF_PATH);
    try {
      await openHost(page, agent.hostId);
      await expect(page.getByTestId("host-ai-program-off-path")).toHaveCount(1);
      const english = text("en", "dash.aiPrograms.offPath", said);
      expect(english).toContain("claude");
      expect(english).toContain("$HOME/.local/bin");
      await expect(row(page, "claude").getByTestId("host-ai-program-off-path")).toHaveText(english);
      await expect(row(page, "claude").getByTestId("host-ai-program-version")).toHaveText("2.1.340");
      await shot(page, "off-path-en");

      await page.context().addCookies([{ name: "locale", value: "ko", url: baseURL! }]);
      await mockAppearance(page, { theme: "light", locale: "ko" });
      await openHost(page, agent.hostId);
      await expect(row(page, "claude").getByTestId("host-ai-program-off-path")).toHaveText(text("ko", "dash.aiPrograms.offPath", said));
      await shot(page, "off-path-ko");
    } finally {
      await agent.close();
    }
  });

  test("[TC-PDWEB-608] keeps the whole note and the folder on a 320px phone", async ({ page, request, baseURL }) => {
    await page.setViewportSize({ width: 320, height: 568 });
    const agent = await hostWithAgent(request, baseURL!, OFF_PATH);
    try {
      await openHost(page, agent.hostId);
      const note = row(page, "claude").getByTestId("host-ai-program-off-path");
      await note.scrollIntoViewIfNeeded();
      await expect(note).toContainText("$HOME/.local/bin");
      await expectOnScreen(note, "the PATH note");
      const facts = await note.evaluate((el: HTMLElement) => {
        const box = el.getBoundingClientRect();
        const card = el.closest('[data-testid="host-ai-programs"]')!.getBoundingClientRect();
        return { cut: el.scrollWidth - el.clientWidth, left: box.left - card.left, right: card.right - box.right, wide: document.documentElement.scrollWidth };
      });
      expect(facts.cut, "text cut off at the side").toBeLessThanOrEqual(0);
      expect(facts.left, "starts left of its card").toBeGreaterThanOrEqual(0);
      expect(facts.right, "ends right of its card").toBeGreaterThanOrEqual(0);
      expect(facts.wide, "the page scrolls sideways").toBeLessThanOrEqual(320);
      await shot(page, "off-path-320");
    } finally {
      await agent.close();
    }
  });

  test("[TC-PDAUTO-019] saves account labels with the card's button and drops unsaved ones", async ({ page, request, baseURL }) => {
    const agent = await hostWithAgent(request, baseURL!, LOOK);
    try {
      await openHost(page, agent.hostId);
      const card = page.getByTestId("host-ai-programs");
      // The host is a page now (2026-12 redesign), not a tab of the settings dialog, so
      // the card owns its Save; there is no window footer to hand it to.
      await expect(card.getByTestId("host-ai-accounts-save")).toBeDisabled();
      await row(page, "claude").getByTestId("host-ai-account").fill(" work ");
      const saved = page.waitForResponse((r) => r.request().method() === "PATCH" && r.url().endsWith(`/api/hosts/${agent.hostId}`));
      await card.getByTestId("host-ai-accounts-save").click();
      expect((await saved).ok()).toBeTruthy();
      const stored = (await (await request.get(`/api/hosts/${agent.hostId}`)).json()) as { accountLabels: Record<string, string> };
      expect(stored.accountLabels).toEqual({ claude: "work" });

      await row(page, "codex").getByTestId("host-ai-account").fill("discard-me");
      await openHost(page, agent.hostId);
      await expect(row(page, "claude").getByTestId("host-ai-account")).toHaveValue("work");
      await expect(row(page, "codex").getByTestId("host-ai-account")).toHaveValue("");

      // Geometry: every field is usable, inside the card, and nothing scrolls sideways.
      await expectControlsInside(card, "AI programs card");
      for (const program of ["claude", "codex", "opencode", "gemini"]) {
        const box = await row(page, program).getByTestId("host-ai-account").boundingBox();
        expect(box?.width ?? 0, `${program} label field width`).toBeGreaterThan(120);
        expect(box?.height ?? 0, `${program} label field height`).toBeGreaterThan(24);
      }
      await expectViewportBound(page);
    } finally {
      await agent.close();
    }
  });
});
