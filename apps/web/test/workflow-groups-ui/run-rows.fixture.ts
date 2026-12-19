import { parseWorkflow, WORKFLOW_SCHEMA, type WorkflowDefinition } from "@pdmux/core";
import type { Page } from "@playwright/test";

/** A run as the API gives it, long enough to scroll: a command that was tried four times, a group of three passes, a judge, and a last step that failed. */
export const HOST = "11111111-1111-4111-8111-111111111111";
const DAY = Date.parse("2026-12-18T14:00:02.000Z");
export const after = (seconds: number): string => new Date(DAY + seconds * 1000).toISOString();

type Raw = Record<string, unknown>;
const command = (id: string, name: string, over: Raw = {}): Raw => ({ id, type: "host.exec", name, config: { hostId: HOST, command: "pnpm", args: [id] }, ...over });
const PLAIN = Array.from({ length: 10 }, (_, index) => `prepare-${index + 1}`);

export function definition(): WorkflowDefinition {
  const nodes: Raw[] = [
    { id: "start", type: "trigger.manual", config: {} },
    ...PLAIN.map((id, index) => command(id, `Prepare the working copy, part ${index + 1}`)),
    command("write", "Write the code"),
    { id: "tries", type: "repeat", name: "Until the tests pass", config: { max: 3 } },
    command("tests", "Unit tests", { group: "tries" }),
    command("fix", "Fix what failed", { group: "tries" }),
    { id: "judge", type: "agent.judge", name: "Weigh the risk", config: { hostId: HOST, prompt: "Is it safe?", choices: [{ id: "ready", description: "Go on" }, { id: "hold", description: "Stop" }] } },
    command("changes", "Put the change up"),
    command("last", "Final check"),
    command("tell", "Tell the team"),
  ];
  const path = ["start", ...PLAIN, "write", "tries"];
  const edges = [
    ...path.slice(1).map((to, index) => [path[index], to, "success"]),
    ["tests", "fix", "failure"], ["fix", "tries", "success"], ["tests", "tries", "success"], ["tries", "judge", "done"], ["judge", "changes", "ready"], ["changes", "last", "success"], ["last", "tell", "success"],
  ];
  const parsed = parseWorkflow({
    schema: WORKFLOW_SCHEMA, name: "Handle an issue", inputs: [],
    nodes: nodes.map((node, index) => ({ position: { x: 0, y: index * 110 }, ...node })),
    edges: edges.map(([from, to, when], index) => ({ id: `e${index}`, from, to, when })),
  });
  if (!parsed.ok) throw new Error(JSON.stringify(parsed.issues));
  return parsed.definition;
}

export function step(id: string, nodeId: string, from: number, took: number | null, over: Raw = {}): Raw {
  return {
    id, nodeId, nodeType: "host.exec", status: "succeeded", attempt: 0, branch: null, code: null, message: null, output: printed(`${nodeId} is done\n`), hostId: HOST, waitingFor: null, deadlineAt: null, decision: null,
    started: true, pass: 0, cleanup: false, carriedFromRunId: null, hookNote: null, createdAt: after(from), firstStartedAt: after(from), startedAt: after(from), finishedAt: took === null ? null : after(from + took), ...over,
  };
}
export const printed = (stdout: string, exitCode = 0, over: Raw = {}): Raw => ({ command: "pnpm", argCount: 1, exitCode, stdout, stderr: "", truncated: false, timedOut: false, ...over });
const lines = (word: string, count: number): string => `${Array.from({ length: count }, (_, index) => `${word} ${index + 1} of ${count}`).join("\n")}\n`;
const tried = (from: number, took: number, left: number, costUsd: number): Raw => ({
  startedAt: after(from), at: after(from + took), code: "EXIT_NONZERO", message: "The command exited with 75", exitCode: 75, timedOut: false, durationMs: took * 1000, stdout: lines(`work left ${left}, item`, 14), stderr: "", costUsd,
});

/** The steps up to the group's third pass. */
export function upToTheGroup(): Raw[] {
  const passes = [1, 2, 3].flatMap((pass) => {
    const from = 950 + pass * 270;
    const failing = pass < 3;
    return [
      step(`s-tests-${pass}`, "tests", from, 64, { pass, ...(failing ? { status: "failed", code: "EXIT_NONZERO", message: "The command exited with 1" } : {}), output: printed(lines(`pass ${pass}, test`, 30), failing ? 1 : 0, { stderr: failing ? `pass ${pass}: cart.test.ts failed\n` : "" }) }),
      ...(failing ? [step(`s-fix-${pass}`, "fix", from + 64, 200, { pass, output: printed(`pass ${pass} fixed the cart\n`) })] : []),
    ];
  });
  return [
    step("s-start", "start", 0, 0, { nodeType: "trigger.manual", hostId: null, output: { type: "manual" } }),
    ...PLAIN.map((nodeId, index) => step(`s-${nodeId}`, nodeId, 1 + index * 12, 11)),
    step("s-write", "write", 128, 821, {
      attempt: 3, startedAt: after(753), output: printed(lines("wrote file", 40), 0, {
        costUsd: 0.91, transcriptPath: "/home/dev/.claude/projects/-home-dev-work-shop-42/7c1e5b02-93aa-4f0e-8d51-2b6f0c9a1e44.jsonl", firstStartedAt: after(128), previousAttempts: [tried(128, 242, 9, 1.2), tried(430, 155, 6, 0.9), tried(645, 48, 3, 0.4)],
      }),
    }),
    step("s-tries", "tries", 950, 1140, { nodeType: "repeat", hostId: null, branch: "done", output: { pass: 3, max: 3 } }),
    ...passes,
  ];
}

const base: Raw = {
  id: "run-1", workflowId: "w1", workflowName: "Handle an issue", version: 14, revision: 4, trigger: "manual", code: null, message: null, ownerId: "owner", ownerName: "Owner", startedByName: "Owner",
  createdAt: after(0), startedAt: after(0), finishedAt: null, inputs: {}, definition: null, changes: [], held: false, continuedBy: [], stopped: [], subject: null,
  judgeCostUsd: 0.31, judgeApiKey: "none", commandCostUsd: 3.41, cleanup: { status: "none" },
};
const judged = step("s-judge", "judge", 2100, 22, { nodeType: "agent.judge", branch: "ready", output: { choice: "ready", reason: "Every changed file has a test.", costUsd: 0.31, apiKeySource: "none", durationMs: 21_000 } });

/** The run while its last check runs. */
export const running = (): Raw => ({
  ...base, status: "running",
  steps: [...upToTheGroup(), judged, step("s-changes", "changes", 2125, 9), step("s-last", "last", 2140, null, { status: "running", waitingFor: "exec", output: null })],
});
/** The run that its last check ended. */
export const failed = (): Raw => ({
  ...base, status: "failed", code: "STEP_FAILED", message: "A step failed", finishedAt: after(2300),
  steps: [...upToTheGroup(), judged, step("s-changes", "changes", 2125, 9), step("s-last", "last", 2140, 151, { status: "failed", code: "EXIT_NONZERO", message: "The command exited with 1", output: printed("3 of 4 things are right\n", 1, { stderr: "error: the changelog says nothing of this change\n" }) })],
});
/** The run while it waits for a person to look at its last check. */
export const attention = (): Raw => ({ ...failed(), status: "needs-attention", code: null, message: null, finishedAt: null, steps: (failed().steps as Raw[]).map((one) => (one.id === "s-last" ? { ...one, status: "needs-attention" } : one)) });
export const succeeded = (): Raw => ({ ...running(), status: "succeeded", finishedAt: after(2400), steps: (running().steps as Raw[]).map((one) => (one.id === "s-last" ? step("s-last", "last", 2140, 60) : one)) });

export interface Served {
  run: Raw;
  sent: { path: string; body: unknown }[];
  /** The organization's runs changed: the page reads its run again. */
  changed: (next: Raw) => Promise<void>;
}

export async function openRun(page: Page, query: string, run: Raw): Promise<Served> {
  const flow = definition();
  const served: Served = {
    run, sent: [],
    changed: async (next) => {
      served.run = next;
      const read = page.waitForResponse((response) => new URL(response.url()).pathname === "/api/workflows/runs/run-1");
      await page.evaluate(() => dispatchEvent(new Event("workflows-changed")));
      await read;
      // The page draws what it read before the next frame is over.
      await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
    },
  };
  await page.route("**/api/**", async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/api/test/run-page") return route.fulfill({ json: { run: served.run, definition: flow, programs: [], connections: [], hosts: [{ id: HOST, label: "build-01" }], canManage: true, user: { id: "owner", name: "Owner" }, phoneHint: false } });
    if (path === "/api/workflows") return route.fulfill({ json: { workflows: [] } });
    if (route.request().method() !== "GET") {
      served.sent.push({ path, body: route.request().postDataJSON() });
      if (path.endsWith("/retry")) return route.fulfill({ json: { run: served.run, outcome: "retried" } });
    }
    return route.fulfill({ json: { run: served.run } });
  });
  await page.goto(`/?part=run-page&${query}`);
  await page.getByTestId("workflow-run-page").waitFor();
  return served;
}
