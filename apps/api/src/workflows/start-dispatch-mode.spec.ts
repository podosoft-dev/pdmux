import { afterEach, describe, expect, it, setDefaultTimeout } from "bun:test";

import { AutomationSlot } from "../automation/automation-slot.entity";
import { SessionDispatch } from "../automation/session-dispatch.entity";
import { cleanEngineRuns, flow, type Json } from "./engine-run.fixture";
import { heldSession, stopHeldSessions, type HeldSession } from "./held-session.fixture";

/**
 * An `agent.start` saved in a permission mode, through the real engine and the real dispatch service, to the frame
 * the host's agent receives: the engine passes the mode on (`permissionModeOf`), and the dispatch service decides
 * what an agent of the host's version is sent (`cliAgentVersion`, `sentPermissionMode`).
 */

setDefaultTimeout(20_000);
afterEach(async () => {
  stopHeldSessions();
  await cleanEngineRuns();
});

const launch = (permissionMode: string): Json => flow(
  [{ id: "pick", type: "session.pick", config: { want: "shell" } }, { id: "launch", type: "agent.start", config: { program: "claude", permissionMode } }],
  [["start", "pick"], ["pick", "launch"]],
  { name: "Launch" },
);

/** A held session at an empty shell, on a host whose agent reports `version`. */
async function shellAt(version: string | null): Promise<HeldSession> {
  const h = await heldSession();
  h.agent.version = version;
  await h.beat({ state: "shell", profile: undefined });
  return h;
}

const startsSent = (h: HeldSession): Array<string | undefined> => h.sent().filter((frame) => frame.action === "start").map((frame) => frame.permissionMode);

describe("[TC-PDAUTO-292] a start saved to follow the CLI's settings, as each agent receives it", () => {
  it.each([
    ["0.1.52", "cli"],
    ["0.1.51", "default"],
  ])("[TC-PDAUTO-292] an agent at %s is sent %s", async (version, sent) => {
    const h = await shellAt(version);
    await h.start(launch("cli"));
    expect(startsSent(h)).toEqual([sent]);
  });

  it("[TC-PDAUTO-292] Ask first goes as it is, whatever the version", async () => {
    const h = await shellAt("0.1.52");
    await h.start(launch("default"));
    expect(startsSent(h)).toEqual(["default"]);
  });
});

describe("[TC-PDAUTO-298] the host read just before a start is sent fails", () => {
  it("[TC-PDAUTO-298] ends the start refused with nothing sent, frees its slots and fails the step", async () => {
    const h = await shellAt("0.1.52");
    h.broken.sending = true;
    // Before the read moved, the job itself threw here and left the row behind.
    const run = await h.start(launch("cli")).catch((error: unknown) => error);
    expect(run).not.toBeInstanceOf(Error);
    const rows = await h.db.getRepository(SessionDispatch).find({ where: { action: "start" } });
    // Refused, not failed: a row closed before it was sent certainly typed nothing.
    expect(rows.map((row) => [row.status, row.code])).toEqual([["refused", "HOST_READ_FAILED"]]);
    expect(rows[0]?.sentAt ?? null).toBeNull();
    expect(await h.db.getRepository(AutomationSlot).count({ where: { kind: "dispatch" } })).toBe(0);
    expect(startsSent(h)).toEqual([]);
    const steps = await h.steps((run as { id: string }).id);
    expect(steps.get("launch")).toMatchObject({ status: "failed", code: "HOST_READ_FAILED" });
  });

  it("[TC-PDAUTO-298] the step retried after it takes the run's folder note: the row closed unsent is not the run's first note", async () => {
    const h = await shellAt("0.1.52");
    h.broken.sending = true;
    const raw = flow(
      [
        { id: "pick", type: "session.pick", config: { want: "shell" } },
        { id: "launch", type: "agent.start", config: { program: "claude", permissionMode: "cli" }, retry: { attempts: 1, delayMs: 1_000 } },
        { id: "check", type: "session.check", config: { rules: [{ id: "mine", kind: "git", test: "clean", scope: "run" }] } },
      ],
      [["start", "pick"], ["pick", "launch"], ["launch", "check"]],
      { name: "Launch and check" },
    );
    const run = await h.start(raw);
    const repo = h.db.getRepository(SessionDispatch);
    expect((await repo.find({ where: { action: "start" } })).map((row) => [row.sentAt, row.request?.noteFolder === true])).toEqual([[null, true]]);
    h.broken.sending = false;
    h.clock.now += 5_000;
    await h.sweep();
    await h.settleAll();
    const rows = await repo.find({ where: { action: "start" }, order: { createdAt: "ASC" } });
    // A failed-looking row would be taken as the note already asked for, and the retried start would ask for none.
    expect(rows.map((row) => row.request?.noteFolder === true)).toEqual([true, true]);
    expect(rows[1]?.status).toBe("done");
    expect((await h.steps(run.id)).get("launch")?.status).toBe("succeeded");
  });
});
