import { DrainSwitch } from "./drain-switch";
import { engineFixture, type EngineFixture } from "./run-places.fixture";
import { WorkflowDrain } from "./workflow-drain";
import type { EngineDependencies } from "./workflow-engine";
import { WorkflowRun } from "./workflow.entity";

export interface DrainFixture extends EngineFixture {
  turn: DrainSwitch;
  serverDrain: WorkflowDrain;
  /** What the rest of the server says: the workflow switch, and the organizations whose automation is paused. */
  server: { workflows: boolean; paused: Set<string> };
}

/** `engineFixture` with the server's drain, over the settings table PodoKit's own migration makes. */
export async function drainFixture(extra: Partial<EngineDependencies> = {}): Promise<DrainFixture> {
  const server = { workflows: true, paused: new Set<string>() };
  let turn: DrainSwitch | null = null;
  const made = await engineFixture(undefined, {
    drain: { read: () => turn!.read() },
    flags: { workflows: async () => server.workflows, automation: async () => true },
    ...extra,
  });
  await made.db.query(`CREATE TABLE "app_setting" ("key" text NOT NULL PRIMARY KEY, "value" text NOT NULL, "updatedAt" datetime NOT NULL DEFAULT CURRENT_TIMESTAMP)`);
  turn = new DrainSwitch(made.db.manager, () => made.clock.now);
  const serverDrain = new WorkflowDrain({
    switch: turn, runs: made.db.getRepository(WorkflowRun), engine: made.engine, workflows: async () => server.workflows,
    settings: { resolve: async (organizationId) => ({ automationPaused: server.paused.has(organizationId) }) }, now: () => made.clock.now,
  });
  return Object.assign(made, { turn, serverDrain, server });
}
