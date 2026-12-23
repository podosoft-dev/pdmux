import type { EngineDependencies } from "./workflow-engine";
import type { EngineRun, Json } from "./engine-run.fixture";
import { flow } from "./engine-run.fixture";
import { FakeGithub } from "./issue-flow.fixture";
import type { WorkflowRun } from "./workflow.entity";

/** A schedule over a GitHub project, for the specs of its `fill`. */

const TEN_MINUTES = 600_000;

/** The tracker behind the connection `tracker`. ⚠ NOTHING A RUN DOES TAKES AN ISSUE OFF ITS LIST, as on a real one until somebody closes it. */
export function issues(count: number): { github: FakeGithub; http: Pick<EngineDependencies, "http"> } {
  const made = Date.parse("2026-12-15T00:00:00Z");
  const github = new FakeGithub(() => made);
  for (let number = 1; number <= count; number++) github.add(number, made + number * 1_000);
  return {
    github,
    http: {
      http: async (request) => {
        const { status, json } = github.answer({ method: request.method, path: request.url.pathname, query: request.url.searchParams, body: {} });
        return { status, headers: { "content-type": "application/json" }, body: Buffer.from(JSON.stringify(json)), truncated: false, address: "203.0.113.1" };
      },
    },
  };
}

export const FIND = { id: "find", type: "issue.find", config: { connection: "tracker", project: "acme/app", skip: { held: "workflow" } } };
export const PICK = { id: "pick", type: "session.pick", config: { want: "shell" } };
/** Keeps a run going until somebody answers. */
export const HOLD = { id: "ask", type: "approval", config: { title: "Hold", options: [{ id: "ok", label: "OK" }] } };

/** The steps one after another, from a schedule of ten minutes. */
export function scheduled(steps: Json[], { fill, maxRuns = 9, ...extra }: Json & { fill?: boolean; maxRuns?: number } = {}): Json {
  const ids = ["start", ...steps.map(({ id }) => String(id))];
  return flow(steps, steps.map((_step, n) => [ids[n]!, ids[n + 1]!, ids[n] === "find" ? "found" : ids[n] === "ask" ? "ok" : "success"]), {
    trigger: { type: "trigger.schedule", config: { cron: "*/10 * * * *", timezone: "UTC", ...(fill === undefined ? {} : { fill }) } }, concurrency: { maxRuns }, ...extra,
  });
}

/** The schedule fires, ten minutes after the last time. */
export async function fire(f: EngineRun, workflowId: string, settle: () => Promise<void> = () => f.settle()): Promise<string> {
  f.clock.now += TEN_MINUTES;
  await f.engine.start({ workflowId, scheduled: true });
  await settle();
  return new Date(Math.floor(f.clock.now / 60_000) * 60_000).toISOString();
}

/** Each run's issue number and status, in the order of the firing. */
export function said(runs: readonly WorkflowRun[]): string[] {
  const turn = (run: WorkflowRun): string => (run.deliveryId ?? "").replace(/Z$/, "Z:1").replace(/:(\d+)$/, (_all, n: string) => `:${n.padStart(3, "0")}`);
  return [...runs].sort((a, b) => turn(a).localeCompare(turn(b))).map((run) => `${run.subjectKey?.split("#")[1] ?? "-"} ${run.status}`);
}
