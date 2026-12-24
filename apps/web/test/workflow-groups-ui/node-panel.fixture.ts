import { readFileSync } from "node:fs";
import { WORKFLOW_SCHEMA } from "@pdmux/core";
import { expect, type Locator, type Page } from "@playwright/test";

/** The editor's panel of one node, in every shape its type can have, and the words it is drawn with. */

type Words = { [key: string]: Words | string };
const catalogue = (lang: string) => JSON.parse(readFileSync(new URL(`../../src/lib/i18n/catalogs/app/${lang}.json`, import.meta.url), "utf8")) as { dash: { helpFor: string }; workflows: Words };
export const CATALOGUE = { en: catalogue("en"), ko: catalogue("ko") } as const;
export const WORDS = { en: CATALOGUE.en.workflows, ko: CATALOGUE.ko.workflows } as const;
export type Lang = keyof typeof WORDS;
/** The text at a path written with `/`: a node type has a dot in its name. */
export function word(lang: Lang, path: string): string {
  const found = path.split("/").reduce<Words | string | undefined>((at, key) => (typeof at === "object" ? at[key] : undefined), WORDS[lang]);
  if (typeof found !== "string") throw new Error(`no text at workflows/${path}`);
  return found;
}

export const HOST = "11111111-1111-4111-8111-111111111111";
const choices = [{ id: "ready", label: "Good to go", description: "Every step has a test" }, { id: "hold", description: "Something is missing" }];
const questions = { by: "ai", rules: "Pick the smaller change", personMinutes: 30 };
/**
 * Every field a type has, also the ones only another setting brings up. A type that is not here has no more than it starts
 * with. Where one setting shuts another out, the second shape stands under the type's name and a `+`.
 */
export const FULL: Record<string, Record<string, unknown>> = {
  "trigger.schedule": { cron: "0 9 * * 1-5", timezone: "UTC" },
  "trigger.event": { event: "host.offline" },
  "cleanup.start": { when: "always", timeoutSec: 600 },
  "session.pick": { want: "idle", program: "claude", order: "leastRecent", offered: "chosen", maxPerHost: 1, keepFree: 1, prefer: "build-agent-07.example.test" },
  "session.look": { pick: "pick", closePct: 5 },
  "agent.start": { program: "claude", cwd: "~/app" },
  "agent.prompt": { text: "Read the plan" },
  "agent.answer": { choice: 1 },
  "agent.wait": { waitBackground: "all", questions },
  "agent.task": { text: "Fix it, then write DONE to {{ task.resultPath }}", result: "json", field: "status", outcomes: [{ name: "done", pattern: "^DONE" }, { name: "blocked", pattern: "^BLOCKED" }], nudges: 2, questions },
  "session.check": { since: "ask", rules: [{ id: "reviewed", kind: "ran", tool: "Skill", input: [{ field: "skill", pattern: "review" }] }, { id: "clean", kind: "git", test: "clean", scope: "run" }, { id: "clean-2", kind: "git", test: "clean", scope: "run" }] },
  "host.exec": { hostId: HOST, command: "tools/check.sh", args: ["{{ inputs.target }}"], readOnly: true, report: true, retryLost: true, outcomes: [{ name: "nothing-to-do", when: { exit: [3] } }, { name: "later", when: { match: "^WAIT" } }] },
  "agent.judge": { hostId: HOST, prompt: "Ready?", choices, votes: 3, undecided: "hold" },
  "agent.run": { hostId: HOST, prompt: "Fix the failing test", timeLimitMinutes: 60 },
  approval: { title: "Ship it?", message: "The build is {{ nodes.ask.output.text }}", options: [{ id: "yes", label: "Deploy", grants: ["push-main"] }, { id: "no", label: "Hold" }], timeLimitMinutes: 60, remindAfterMinutes: 20, facts: [{ label: "Branch", value: "main" }], approvers: ["u1"] },
  repeat: { max: 3 },
  handoff: { message: "Three passes did not settle it." },
  notify: { title: "Host is down", message: "Again", key: "host", minIntervalMinutes: 60 },
  condition: { left: "{{ inputs.target }}", op: "eq", right: "web" },
  delay: { ms: 1_000 },
  "http.request": { connection: "deploy", method: "POST", path: "/deploys" },
  "issue.find": { connection: "github", project: "acme/app", withoutLabels: ["hold"], fromMembers: true, lastCommentBy: "others", quietMinutes: 10, skip: { held: "any", maxAttempts: 3, cooldownMinutes: 60, resetOnChange: true, createdBefore: "enabled" } },
  "issue.find+look": { connection: "github", project: "acme/app", fromMembers: true, peek: true, recentMinutes: 30 },
  "issue.get": { connection: "github", issue: "acme/app#7", comments: 5, attachments: true, save: { attachments: true } },
  "issue.update": { connection: "github", issue: "acme/app#7", assignee: "@me", comment: "Done" },
  "claim.set": { repo: "acme/app", stage: "implement" },
  "claim.check": { repo: "acme/app" },
  "session.tag": { tags: ["deploying"] },
};

const program = { id: "claude", label: "Claude Code", source: "builtin", startable: true, detects: true, model: true, effort: true, efforts: ["low", "high"], permissions: ["acceptEdits", "plan", "bypass"], models: ["sonnet"] };
const connection = (name: string, kind: string) => ({ id: name, name, baseUrl: `https://${name}.example.test`, origin: `https://${name}.example.test`, methods: ["GET", "POST"], headerNames: [], internal: false, kind, deployment: null, siteUrl: null, createdAt: "2026-12-16T03:00:00Z", updatedAt: "2026-12-16T03:00:00Z" });
const position = { x: 0, y: 0 };

export async function openNode(page: Page, shape: string, { look = "lang=en", config = FULL[shape] ?? {}, name }: { look?: string; config?: Record<string, unknown>; name?: string } = {}): Promise<Locator> {
  const type = shape.split("+")[0]!;
  const trigger = type.startsWith("trigger.");
  const node = { id: "node", type, config, position, ...(name ? { name } : {}) };
  const definition = {
    schema: WORKFLOW_SCHEMA, name: "Nightly fix", inputs: [{ key: "target", label: "Target", type: "string", default: "web" }],
    nodes: trigger ? [node] : [{ id: "start", type: "trigger.manual", config: {}, position }, { id: "pick", type: "session.pick", config: { want: "idle" }, position }, { id: "ask", type: "agent.prompt", config: { text: "Read it" }, position }, node],
    edges: trigger ? [] : [{ id: "e1", from: "start", to: "pick", when: "success" }, { id: "e2", from: "pick", to: "ask", when: "success" }, { id: "e3", from: "ask", to: "node", when: "success" }],
  };
  return openIn(page, definition, "node", look);
}

/** The panel of one node of a workflow the test hands over. */
export async function openIn(page: Page, definition: unknown, nodeId: string, look = "lang=en", more: Record<string, unknown> = {}): Promise<Locator> {
  await page.unrouteAll();
  await page.route("**/api/**", (route) => {
    if (new URL(route.request().url()).pathname === "/api/test/node-hints")
      return route.fulfill({ json: { definition, nodeId, programs: [program], connections: [connection("github", "github"), connection("deploy", "http")], hosts: [{ id: HOST, label: "build-agent-07.example.test", tags: [], os: "linux" }], enabledAt: "2026-12-15T03:00:00Z", ...more } });
    return route.fulfill({ json: { members: [{ userId: "u1", user: { name: "Robin Example" } }, { userId: "u2", user: { name: "Sam Example" } }] } });
  });
  // Loading the page takes far longer than drawing a panel: a test that looks at every node type loads it once.
  const address = `/?part=node-hints&${look}`;
  const part = page.getByTestId("part");
  if (page.url().endsWith(address)) {
    const turn = Number(await part.getAttribute("data-turn"));
    await page.evaluate(() => void dispatchEvent(new Event("another-node")));
    await expect(part).toHaveAttribute("data-turn", String(turn + 1));
  } else await page.goto(address);
  const panel = page.getByTestId("workflow-node-panel");
  await expect(panel).toBeVisible();
  return panel;
}
