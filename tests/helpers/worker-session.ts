import type { APIRequestContext, Page } from "@playwright/test";
import { expect, workerSession } from "./pdmux-test";
import { ready } from "./pdmux-hydration";
import { showPhoneView } from "./shell";

/**
 * This worker's own session on the e2e host, brought into being and waited for.
 *
 * ⚠ A SPEC THAT READS THE SESSION FROM THE HOST'S LIST MUST MAKE IT FIRST. A layout slot that
 * names the session creates it only when a page attaches the pane, and the host lists it with its
 * next heartbeat (up to 15 s later). In a full run an earlier spec had made the session long
 * before, so a phone spec that only wrote the slot and read the header passed; run alone on a
 * freshly reset stack it read "No terminal yet" on every attempt (2026-12-13).
 */
export interface SessionHost {
  id: string;
  terminal?: { nativeSessions: boolean };
}

interface ListedHost {
  id: string;
  sessions?: { name: string; backend?: string }[];
}

/** The slot that joins this worker's session or creates it on the host. */
export interface WorkerSessionSlot {
  id: string;
  hostId: string;
  kind: "new";
  session: string;
  backend?: "native";
  intent?: "ensure";
}

/**
 * The slot that joins this worker's session or creates it: the native `ensure` target (reopen by
 * name) on a host with native sessions, else the tmux `new` target, which is `new -A`. Neither
 * refuses a session that already exists (a strict native `new` answers SESSION_EXISTS).
 */
export function workerSessionSlot(host: SessionHost, id: string): WorkerSessionSlot {
  const session = workerSession();
  return host.terminal?.nativeSessions
    ? { id, hostId: host.id, kind: "new", session, backend: "native", intent: "ensure" }
    : { id, hostId: host.id, kind: "new", session };
}

/**
 * Open the terminals with the layout already holding `workerSessionSlot(host, …)`, so the pane
 * attaches and the session exists, then wait until the host lists it. A page opened after this
 * has the session in its first paint.
 */
export async function ensureWorkerSession(page: Page, request: APIRequestContext, host: SessionHost, phone = false): Promise<void> {
  const own = workerSession();
  const backend = host.terminal?.nativeSessions ? "native" : "tmux";
  await ready(page, "/terminals");
  // A phone attaches the pane it shows.
  if (phone) await showPhoneView(page, "terminal");
  await expect
    .poll(
      async () => {
        const response = await request.get("/api/hosts");
        if (!response.ok()) return false;
        const row = ((await response.json()) as ListedHost[]).find((entry) => entry.id === host.id);
        return row?.sessions?.some((session) => session.name === own && (session.backend ?? "tmux") === backend) ?? false;
      },
      { message: `the host does not list this worker's session ${own} (${backend})`, timeout: 45_000, intervals: [500, 1_000] },
    )
    .toBe(true);
}
