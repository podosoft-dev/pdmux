import { devices, type Page } from "@playwright/test";
import { expect, test } from "../helpers/pdmux-test";
import { ready } from "../helpers/pdmux-hydration";
import { readLayout, writeLayout, type SavedLayout } from "../helpers/pdmux-layout";
import { ensureWorkerSession, workerSessionSlot } from "../helpers/worker-session";

/**
 * One size per terminal session (2026-12-14), on a phone. The same session can be open on a
 * desktop and a phone at once, and a terminal has one size: the screen that last typed or pressed
 * "fit to this screen" owns it. A phone showing the session at another screen's size says so in
 * its header with one 44px button, which takes the size.
 *
 * The host's answer is played here: the relay socket is passed through to the server, the host's own
 * `size` frames are dropped, and a `size` frame saying another screen owns a 180x48 session follows
 * each `ready`. What the phone sends back
 * is recorded, so the press is asserted by the frame it sends.
 * Engine: this project's Chromium with the iPhone's UA, touch and coarse pointer.
 */
const { defaultBrowserType: _engine, ...iphone } = devices["iPhone 13"];
void _engine;
test.use({ ...iphone, locale: "en-US" });

interface HostRow { id: string; online: boolean; enabled: boolean; terminal?: { nativeSessions: boolean } }

/** Pass the relay through, say another screen owns the session after every `ready`, and record what the page sends. */
async function anotherScreenOwns(page: Page): Promise<string[]> {
  const sent: string[] = [];
  await page.routeWebSocket(/\/terminal\/ws/, (socket) => {
    const server = socket.connectToServer();
    socket.onMessage((message) => {
      sent.push(String(message));
      server.send(message);
    });
    server.onMessage((message) => {
      const frame = JSON.parse(String(message)) as { type?: string; termId?: string };
      // The played answer replaces the host's: a host with size owners sends its own `size`
      // frames (this phone, alone in the session, owns it), and forwarding them would undo it.
      if (frame.type === "size") return;
      socket.send(message);
      if (frame.type === "ready" && frame.termId) socket.send(JSON.stringify({ type: "size", termId: frame.termId, cols: 180, rows: 48, owner: false }));
    });
  });
  return sent;
}

let saved: SavedLayout | null = null;
let paneHost: HostRow | null = null;
test.beforeEach(async ({ request }) => {
  saved = await readLayout(request);
  const hosts = (await (await request.get("/api/hosts")).json()) as HostRow[];
  paneHost = hosts.find((row) => row.online && row.enabled) ?? null;
  test.skip(!paneHost, "no online host to put a pane on");
});
test.afterEach(async ({ request }) => {
  await writeLayout(request, saved);
});

test("[TC-PDWEB-142] the phone header offers this screen's size in one 44px button, and the press takes it", async ({ page, request }) => {
  await ensureWorkerSession(page, request, paneHost!, true);
  // No `mockWorkflowsSwitch` here: it serves the document itself, and Chromium then blocks the
  // page's sockets to this local stack, so the pane would never connect (helpers/workflows-switch.ts).
  const sent = await anotherScreenOwns(page);
  const tags = [
    { name: "on-call", color: "#f59e0b" },
    { name: "canary", color: "#16a34a" },
    { name: "production-eu-west-1", color: "#e11d48" },
    { name: "customer-facing-checkout", color: "#0ea5e9" },
    { name: "lab", color: "#7c3aed" },
    { name: "nightly", color: "#0891b2" },
  ];
  const slot = { ...workerSessionSlot(paneHost!, "size-owner"), label: "Checkout API release train for the storefront", tags };
  await writeLayout(request, { name: saved?.name ?? "default", isDefault: true, payload: { mode: "split4", page: 0, slots: [slot], focusId: slot.id, zoomId: null } });

  for (const [width, height] of [[390, 844], [320, 568]] as const) {
    await page.setViewportSize({ width, height });
    await ready(page, "/terminals");
    const head = page.getByTestId("phone-terminal-head");
    const control = head.getByTestId("phone-size-take");
    await expect(control).toBeVisible({ timeout: 20_000 });
    await expect(page.getByTestId("phone-session-tags")).toHaveAttribute("data-tags-ready", "true");
    const probe = await head.evaluate((element) => {
      const box = element.getBoundingClientRect();
      const drawn = [...element.querySelectorAll("*")].filter((node) => !node.closest("[data-tags-measure]") && node.getClientRects().length > 0);
      const button = element.querySelector<HTMLElement>("[data-testid='phone-size-take']")!;
      const name = element.querySelector<HTMLElement>("[data-testid='phone-session-name']")!;
      return {
        height: box.height,
        outside: drawn.filter((node) => { const r = node.getBoundingClientRect(); return r.left < box.left - 0.5 || r.right > box.right + 0.5 || r.top < box.top - 0.5 || r.bottom > box.bottom + 0.5; }).map((node) => node.getAttribute("class") ?? node.tagName),
        button: { width: button.getBoundingClientRect().width, height: button.getBoundingClientRect().height, label: button.getAttribute("aria-label") ?? "", color: getComputedStyle(button).color, fill: getComputedStyle(button).backgroundColor },
        name: { width: name.getBoundingClientRect().width, whole: name.scrollWidth <= name.clientWidth + 0.5 },
        more: element.querySelector("[data-testid='phone-session-tags-more']")?.textContent ?? null,
        chips: [...element.querySelectorAll("[data-testid='phone-session-tags'] .pdmux-pane-tag:not(.pdmux-pane-tag-more)")].filter((chip) => !chip.closest("[data-tags-measure]")).length,
        kindShown: (element.querySelector("[data-testid='phone-session-kind']")?.getClientRects().length ?? 0) > 0,
      };
    });
    const where = `${width}px`;
    expect(probe.height, `${where}: the header is one 44px line`).toBe(44);
    expect(probe.outside, `${where}: everything inside the header`).toEqual([]);
    expect(probe.button.width, `${where}: button width`).toBeGreaterThanOrEqual(43.5);
    expect(probe.button.height, `${where}: button height`).toBeGreaterThanOrEqual(43.5);
    expect(probe.button.label, `${where}: the button names both sizes`).toMatch(/Fit to this screen\..*180×48.*\d+×\d+/);
    expect(probe.button.fill, `${where}: not a filled button`).toBe("rgba(0, 0, 0, 0)");
    if (!probe.name.whole) expect(probe.name.width, `${where}: the name is under its floor beside the button`).toBeGreaterThanOrEqual(63.5);
    // The kind icon gives its room to the line while the button is there; the tags keep "+N".
    expect(probe.kindShown, `${where}: the kind icon is drawn beside the button`).toBe(false);
    expect(probe.chips + (probe.more ? 1 : 0), `${where}: the tags are gone, not even "+N"`).toBeGreaterThanOrEqual(1);
    await page.screenshot({ path: test.info().outputPath(`phone-size-${width}.png`) });
  }

  const before = sent.filter((line) => line.includes('"take":true')).length;
  await page.getByTestId("phone-size-take").click();
  await expect.poll(() => sent.filter((line) => line.includes('"take":true')).length, { message: "the press sends a resize with take" }).toBe(before + 1);
  const take = JSON.parse(sent.filter((line) => line.includes('"take":true')).at(-1)!) as { type: string; cols: number; rows: number; take: boolean };
  expect(take.type).toBe("resize");
  expect(take.cols).toBeGreaterThan(20);
  expect(take.cols).not.toBe(180);
});
