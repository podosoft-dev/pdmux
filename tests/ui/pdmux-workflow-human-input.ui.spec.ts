import type { APIRequestContext, Locator, Page } from "@playwright/test";
import { test, expect } from "../helpers/pdmux-test";
import { text } from "../helpers/catalogue";
import { ready } from "../helpers/pdmux-hydration";
import { readLayout, writeLayout } from "../helpers/pdmux-layout";
import { ensureWorkerSession, workerSessionSlot } from "../helpers/worker-session";

/**
 * A person types into the session a run holds, with a real session on the e2e host: the run's page, open all
 * along, says so by itself, and its owner lets the run go on from there (docs/WORKFLOWS.md §4). The host keeps
 * reporting the same typing with every heartbeat, so the hold must stay free of it, and typing after that
 * must stop the run again. What the run's next prompt does is the API's own spec; no CLI runs here.
 *
 * ⚠ EXCLUSIVE: it turns the server-wide `workflowsEnabled` and `automationEnabled` flags on and puts back
 * what it found. Only this worker's session may be automated, so the run's pick can only land on it.
 */
interface SessionRow {
  name: string;
  backend?: string;
  sessionId?: string;
  tmuxId?: string;
  automation?: { enabled?: boolean; lease?: { intervenedAt: string | null } | null } | null;
}
interface HostRow {
  id: string;
  online: boolean;
  enabled: boolean;
  terminal?: { nativeSessions: boolean };
  sessions?: SessionRow[];
}

const SLOT = "human-input";
const holding = (name: string): Record<string, unknown> => ({
  schema: "pdmux.workflow/v1",
  name,
  inputs: [],
  nodes: [
    { id: "start", type: "trigger.manual", config: {}, position: { x: 0, y: 0 } },
    { id: "pick", type: "session.pick", name: "Pick a session", config: { want: "shell", leaseTtlSec: 600 }, position: { x: 0, y: 110 } },
    { id: "hold", type: "delay", config: { ms: 300_000 }, position: { x: 0, y: 220 } },
  ],
  edges: [
    { id: "e1", from: "start", to: "pick", when: "success" },
    { id: "e2", from: "pick", to: "hold", when: "success" },
  ],
});

/** Takes a session and then fails at a number that is none, every time it is tried. */
const failing = (name: string): Record<string, unknown> => ({
  ...holding(name),
  nodes: [
    ...(holding(name).nodes as Array<{ id: string }>).filter((node) => node.id !== "hold"),
    { id: "hold", type: "condition", name: "Compare", config: { left: "many", op: "gt", right: "3" }, position: { x: 0, y: 220 } },
  ],
});

interface Held {
  runId: string;
  mine: SessionRow;
  pane: Locator;
  type(line: string): Promise<void>;
  /** When a person typed into the hold, as the host list says it; null while nobody did or it was let go on. */
  typedAt(): Promise<string | null>;
}

/** Runs `definition` on this worker's own session, with the dashboard open beside it, and puts everything back. */
async function withHeld(page: Page, request: APIRequestContext, definition: (name: string) => Record<string, unknown>, body: (held: Held) => Promise<void>): Promise<void> {
  const flags = ((await (await request.get("/api/account/capabilities")).json()) as { appFlags?: { workflowsEnabled?: boolean; automationEnabled?: boolean } }).appFlags ?? {};
  const saved = await readLayout(request);
  const hosts = async (): Promise<HostRow[]> => (await (await request.get("/api/hosts")).json()) as HostRow[];
  const host = (await hosts()).find((row) => row.online && row.enabled && row.terminal?.nativeSessions);
  test.skip(!host, "no online host with native sessions");
  const allow = (entry: SessionRow, enabled: boolean) =>
    request.post(`/api/terminal/${host!.id}/sessions/automation`, { data: { backend: entry.backend ?? "tmux", sessionId: entry.sessionId, tmuxId: entry.tmuxId, enabled } });
  let allowedBefore: SessionRow[] = [];
  let workflowId = "";
  let runId = "";
  try {
    expect((await request.put("/api/account/settings", { data: { workflowsEnabled: true, automationEnabled: true } })).ok()).toBe(true);
    await writeLayout(request, { name: saved?.name ?? "default", isDefault: true, payload: { mode: "tab", page: 0, slots: [workerSessionSlot(host!, SLOT)], focusId: SLOT, zoomId: null, sidebarOpen: true } });
    await page.setViewportSize({ width: 1440, height: 900 });
    await ensureWorkerSession(page, request, host!);
    await ready(page, "/terminals");
    const sessions = (await hosts()).find((row) => row.id === host!.id)!.sessions!;
    const mine = sessions.find((entry) => entry.name.startsWith("pdmux-e2e-w") && (entry.backend ?? "tmux") === "native")!;
    allowedBefore = sessions;
    for (const entry of sessions) await allow(entry, entry === mine);
    const typedAt = async (): Promise<string | null> =>
      (await hosts()).flatMap((row) => row.sessions ?? []).find((entry) => entry.sessionId === mine.sessionId)?.automation?.lease?.intervenedAt ?? null;

    const name = `Human input ${Date.now().toString(36)}`;
    const created = await request.post("/api/workflows", { data: { definition: definition(name) } });
    expect(created.status(), await created.text()).toBe(201);
    workflowId = ((await created.json()) as { id: string }).id;
    // The API reads the switches through a short cache: a start right after they are turned on may be refused.
    await expect
      .poll(async () => {
        const started = await request.post(`/api/workflows/${workflowId}/runs`, { data: { inputs: {} } });
        if (started.status() === 202) runId = ((await started.json()) as { run: { id: string } }).run.id;
        return started.status();
      }, { timeout: 15_000 })
      .toBe(202);
    const pane = page.locator(`[data-pdmux-pane="${SLOT}"]`);
    await body({
      runId, mine, pane, typedAt,
      type: async (line) => {
        await pane.locator("[data-pdmux-surface] .xterm-rows").click();
        await page.keyboard.type(line);
      },
    });
  } finally {
    // Each of these runs whatever the one before it did: a switch left on would show in the next spec.
    if (runId) await request.post(`/api/workflows/runs/${runId}/cancel`, { data: {} }).catch(() => undefined);
    if (workflowId) await request.delete(`/api/workflows/${workflowId}`).catch(() => undefined);
    for (const entry of allowedBefore) await allow(entry, entry.automation?.enabled === true).catch(() => undefined);
    await writeLayout(request, saved).catch(() => undefined);
    await request.put("/api/account/settings", { data: { workflowsEnabled: flags.workflowsEnabled ?? false, automationEnabled: flags.automationEnabled ?? false } }).catch(() => undefined);
  }
}

test("[TC-PDWEB-468] [TC-PDWEB-469] a run's page says that a person typed into its session, and its owner lets the run go on", { tag: "@exclusive" }, async ({ page, request }) => {
  test.setTimeout(240_000);
  await withHeld(page, request, holding, async ({ runId, mine, pane, type, typedAt }) => {
    await expect(pane.locator("[data-pdmux-run-chip]").first()).toBeVisible({ timeout: 30_000 });
    const runPage = await page.context().newPage();
    await runPage.setViewportSize({ width: 1440, height: 900 });
    await ready(runPage, `/workflows/runs/${runId}`);
    await expect(runPage.getByTestId("workflow-run-page")).toHaveAttribute("data-status", "running");
    const stopped = runPage.getByTestId("workflow-run-stopped-lease");
    await expect(stopped).toHaveCount(0);

    await type("echo a person was here");
    // Nobody reloads the run's page: it says it once the host has reported the typing.
    await expect(stopped).toHaveCount(1, { timeout: 60_000 });
    await expect(stopped).toContainText(mine.name);
    await expect(stopped).toContainText(text("en", "humanInput.keys"));
    // What was typed is nowhere on the page, nor in what the API answers about the run.
    await expect(runPage.locator("body")).not.toContainText("a person was here");
    expect(await (await request.get(`/api/workflows/runs/${runId}`)).text()).not.toContain("a person was here");
    await runPage.screenshot({ path: test.info().outputPath("stopped.png") });

    // The pane's menu points to the run's page instead of saying that letting go of the session helps.
    await pane.locator("[data-pdmux-pane-more]").first().click();
    await expect(page.locator("[data-pdmux-automation-note]")).toContainText(text("en", "pdmux.pane.automation.run.stopped"));
    await page.keyboard.press("Escape");

    const first = await typedAt();
    expect(first).not.toBeNull();
    await stopped.getByTestId("workflow-run-let-go-on").click();
    await expect(stopped).toHaveCount(0);
    await expect(runPage.getByTestId("workflow-run-page")).toHaveAttribute("data-status", "running");
    // The heartbeats go on reporting that typing; none of them may stop the run again.
    await runPage.waitForTimeout(12_000);
    expect(await typedAt()).toBeNull();
    await expect(stopped).toHaveCount(0);

    await type(" again");
    await expect(stopped).toHaveCount(1, { timeout: 60_000 });
    expect(Date.parse((await typedAt())!)).toBeGreaterThan(Date.parse(first!));
    await runPage.close();
  });
});

test("[TC-PDWEB-471] [TC-PDAUTO-187] a failed run whose session a person typed into since is tried again only by a person who read that", { tag: "@exclusive" }, async ({ page, request }) => {
  test.setTimeout(240_000);
  await withHeld(page, request, failing, async ({ runId, mine, type }) => {
    interface Run { status: string; revision: number; steps: Array<{ id: string; nodeId: string; status: string }>; typedSinceEnd: Array<{ nodeId: string; typedAt: string }>; changes: Array<{ action: string; typed?: unknown }> }
    const read = async (): Promise<Run> => ((await (await request.get(`/api/workflows/runs/${runId}`)).json()) as { run: Run }).run;
    await expect.poll(async () => (await read()).status, { timeout: 30_000 }).toBe("failed");
    const runPage = await page.context().newPage();
    await runPage.setViewportSize({ width: 1440, height: 900 });
    await ready(runPage, `/workflows/runs/${runId}`);
    await expect(runPage.getByTestId("workflow-run-page")).toHaveAttribute("data-status", "failed");
    await type("echo a person was here");
    await expect.poll(async () => (await read()).typedSinceEnd.length, { timeout: 60_000 }).toBe(1);
    const before = await read();
    const failed = before.steps.find((step) => step.nodeId === "hold")!;
    const blind = await request.post(`/api/workflows/runs/${runId}/steps/${failed.id}/retry`, { data: { revision: before.revision } });
    expect([blind.status(), ((await blind.json()) as { error: { code: string } }).error.code]).toEqual([409, "LEASE_INTERVENED"]);
    expect((await read()).revision).toBe(before.revision);

    // The page was open all along and nothing told it: the dialog still says what the host reports now.
    await runPage.getByTestId("workflow-step-retry").click();
    const dialog = runPage.getByTestId("workflow-step-retry-confirm");
    await expect(dialog).toContainText(mine.name);
    await expect(dialog.locator("time")).toHaveAttribute("datetime", before.typedSinceEnd[0]!.typedAt);
    await expect(dialog).not.toContainText("a person was here");
    await runPage.screenshot({ path: test.info().outputPath("retry.png") });
    await runPage.getByTestId("workflow-step-retry-confirm-confirm").click();
    await expect(dialog).toHaveCount(0);
    // Taken again, it fails at the same number: what counts is that it ran, with the person's word on its record.
    await expect.poll(async () => (await read()).changes.filter((change) => change.action === "retry"), { timeout: 30_000 }).toMatchObject([{ typed: [{ nodeId: "pick", seen: before.typedSinceEnd[0]!.typedAt }] }]);
    await runPage.close();
  });
});
