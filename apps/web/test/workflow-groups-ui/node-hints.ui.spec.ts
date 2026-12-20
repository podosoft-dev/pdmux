import { readFileSync } from "node:fs";
import { WORKFLOW_NODE_TYPES, WORKFLOW_SCHEMA } from "@pdmux/core";
import { expect, test, type Locator, type Page } from "@playwright/test";
import { clipped, shot } from "./looks";

/** What a node's settings say behind a circled i, what they keep on the page, and that a screen reader gets both: every node type, with every field it can show. */

type Words = { [key: string]: Words | string };
const catalogue = (lang: string) => JSON.parse(readFileSync(new URL(`../../src/lib/i18n/catalogs/app/${lang}.json`, import.meta.url), "utf8")) as { dash: { helpFor: string }; workflows: Words };
const CATALOGUE = { en: catalogue("en"), ko: catalogue("ko") } as const;
const WORDS = { en: CATALOGUE.en.workflows, ko: CATALOGUE.ko.workflows } as const;
type Lang = keyof typeof WORDS;
/** The text at a path written with `/`: a node type has a dot in its name. */
function word(lang: Lang, path: string): string {
  const found = path.split("/").reduce<Words | string | undefined>((at, key) => (typeof at === "object" ? at[key] : undefined), WORDS[lang]);
  if (typeof found !== "string") throw new Error(`no text at workflows/${path}`);
  return found;
}

const HOST = "11111111-1111-4111-8111-111111111111";
const choices = [{ id: "ready", label: "Good to go", description: "Every step has a test" }, { id: "hold", description: "Something is missing" }];
const questions = { by: "ai", rules: "Pick the smaller change", personMinutes: 30 };
/**
 * Every field a type has, also the ones only another setting brings up. A type that is not here has no more than it starts
 * with. Where one setting shuts another out, the second shape stands under the type's name and a `+`.
 */
const FULL: Record<string, Record<string, unknown>> = {
  "trigger.schedule": { cron: "0 9 * * 1-5", timezone: "UTC" },
  "trigger.event": { event: "host.offline" },
  "cleanup.start": { when: "always", timeoutSec: 600 },
  "session.pick": { want: "idle", program: "claude", order: "leastRecent", keepFree: 1 },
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
  condition: { left: "{{ inputs.target }}", op: "equals", right: "web" },
  delay: { ms: 1_000 },
  "http.request": { connection: "deploy", method: "POST", path: "/deploys" },
  "issue.find": { connection: "github", project: "acme/app", withoutLabels: ["hold"], fromMembers: true, skip: { held: "any", maxAttempts: 3, cooldownMinutes: 60, resetOnChange: true, createdBefore: "enabled" } },
  "issue.find+look": { connection: "github", project: "acme/app", fromMembers: true, peek: true, recentMinutes: 30 },
  "issue.get": { connection: "github", issue: "acme/app#7", comments: 5, attachments: true, save: { attachments: true } },
  "issue.update": { connection: "github", issue: "acme/app#7", assignee: "@me", comment: "Done" },
  "claim.set": { repo: "acme/app", stage: "implement" },
  "claim.check": { repo: "acme/app" },
  "session.tag": { tags: ["deploying"] },
};

const VARIABLES = ["sheet/variables", "sheet/templateHint"] as const;
const about = (type: string): readonly [string, string] => [`nodeTypes/${type}/label`, `nodeTypes/${type}/description`];
/** Every circled i of the fullest form: what it stands beside, and every text behind it. A type that is not here explains nothing. */
const HINTS: Record<string, readonly (readonly [string, ...string[]])[]> = {
  "trigger.webhook": [about("trigger.webhook")],
  "trigger.event": [about("trigger.event")],
  "cleanup.start": [about("cleanup.start")],
  "session.pick": [about("session.pick"), ["typeFields/session.pick/order", "typeFieldHints/session.pick/order"], ["fields/keepFree", "fieldHints/keepFree"]],
  "agent.start": [about("agent.start"), ["fields/permissionMode", "typeFieldHints/agent.start/permissionMode"], VARIABLES],
  "agent.prompt": [VARIABLES],
  "agent.answer": [about("agent.answer"), VARIABLES],
  "agent.wait": [about("agent.wait"), ["fields/waitBackground", "fieldHints/waitBackground"]],
  "agent.task": [about("agent.task"), VARIABLES, ["fields/waitBackground", "fieldHints/waitBackground"]],
  "agent.stop": [about("agent.stop"), ["typeFields/agent.stop/interrupt", "typeFieldHints/agent.stop/interrupt"]],
  "session.check": [about("session.check"), ["fields/since", "fieldHints/since"], ["fields/rules", "fieldHints/rules"]],
  "host.exec": [VARIABLES, ["fields/retryLost", "fieldHints/retryLost"], ["typeFields/host.exec/outcomes", "typeFieldHints/host.exec/outcomes"]],
  "agent.judge": [about("agent.judge"), VARIABLES, ["fields/votes", "typeFieldHints/agent.judge/votes"]],
  "agent.run": [about("agent.run"), ["typeFields/agent.run/prompt", "typeFieldHints/agent.run/prompt", "sheet/templateHint"], ["typeFields/agent.run/timeLimitMinutes", "typeFieldHints/agent.run/timeLimitMinutes"]],
  approval: [[...VARIABLES, "sheet/valueNotRunMessage"], ["typeFields/approval/timeLimitMinutes", "fieldHints/timeLimitMinutes"], ["typeFields/approval/facts", "fieldHints/facts"]],
  repeat: [about("repeat"), ["fields/max", "fieldHints/max"]],
  handoff: [about("handoff"), [...VARIABLES, "sheet/valueNotRunMessage"]],
  notify: [about("notify"), [...VARIABLES, "sheet/valueNotRunMessage"], ["typeFields/notify/key", "typeFieldHints/notify/key"]],
  condition: [VARIABLES],
  "http.request": [about("http.request"), VARIABLES],
  "issue.find": [about("issue.find"), ["fields/skip", "fieldHints/skip"]],
  "issue.find+look": [about("issue.find"), ["fields/recentMinutes", "fieldHints/recentMinutes"]],
  "issue.get": [about("issue.get"), VARIABLES, ["fields/attachments", "fieldHints/attachments"]],
  "issue.update": [about("issue.update"), [...VARIABLES, "sheet/valueNotRunComment"], ["fields/assignee", "fieldHints/assignee"]],
  "claim.set": [about("claim.set"), VARIABLES],
  "claim.check": [about("claim.check"), VARIABLES],
  "claim.release": [about("claim.release"), VARIABLES],
  "session.tag": [about("session.tag"), VARIABLES],
};
/** What a person goes wrong or gets stuck without stands on the page, where nobody has to ask for it. */
const ON_THE_PAGE: Record<string, readonly string[]> = {
  "agent.wait": ["fieldRules/waitBackground", "sheet/questionsPersonMinutesEmpty"],
  "agent.task": ["fieldRules/waitBackground", "typeFieldRules/agent.task/result", "typeFieldRules/agent.task/folder", "typeFieldRules/agent.task/nudges"],
  "session.check": ["fieldRules/rules", "checkRule/scopeRunHint"],
  "host.exec": ["fieldRules/readOnly", "fieldRules/report", "fieldRules/retryLost"],
  "agent.judge": ["typeFieldRules/agent.judge/hostId", "typeFieldRules/agent.judge/votes"],
  "agent.run": ["typeFieldRules/agent.run/permissionMode", "typeFieldRules/agent.run/cwd"],
  approval: ["sheet/optionGrantsHint", "sheet/approversHint", "fieldRules/timeLimitMinutes", "sheet/languagesEmpty"],
  "issue.find+look": ["fieldRules/peek", "fieldRules/recentMinutes"],
  "issue.find": ["fieldRules/fromMembers", "sheet/skipCountHint", "sheet/skipResetHint", "sheet/skipCreatedHint"],
  "issue.get": ["sheet/saveGate", "sheet/saveFolderHint"],
};
const TYPES = [...Object.keys(WORKFLOW_NODE_TYPES), "issue.find+look"];

const program = { id: "claude", label: "Claude Code", source: "builtin", startable: true, detects: true, model: true, effort: true, efforts: ["low", "high"], permissions: ["acceptEdits", "plan", "bypass"], models: ["sonnet"] };
const connection = (name: string, kind: string) => ({ id: name, name, baseUrl: `https://${name}.example.test`, origin: `https://${name}.example.test`, methods: ["GET", "POST"], headerNames: [], internal: false, kind, deployment: null, siteUrl: null, createdAt: "2026-12-16T03:00:00Z", updatedAt: "2026-12-16T03:00:00Z" });
const position = { x: 0, y: 0 };

async function open(page: Page, shape: string, { look = "lang=en", config = FULL[shape] ?? {}, name }: { look?: string; config?: Record<string, unknown>; name?: string } = {}): Promise<Locator> {
  const type = shape.split("+")[0]!;
  const trigger = type.startsWith("trigger.");
  const node = { id: "node", type, config, position, ...(name ? { name } : {}) };
  const definition = {
    schema: WORKFLOW_SCHEMA, name: "Nightly fix", inputs: [{ key: "target", label: "Target", type: "string", default: "web" }],
    nodes: trigger ? [node] : [{ id: "start", type: "trigger.manual", config: {}, position }, { id: "pick", type: "session.pick", config: { want: "idle" }, position }, { id: "ask", type: "agent.prompt", config: { text: "Read it" }, position }, node],
    edges: trigger ? [] : [{ id: "e1", from: "start", to: "pick", when: "success" }, { id: "e2", from: "pick", to: "ask", when: "success" }, { id: "e3", from: "ask", to: "node", when: "success" }],
  };
  await page.unrouteAll();
  await page.route("**/api/**", (route) => {
    if (new URL(route.request().url()).pathname === "/api/test/node-hints")
      return route.fulfill({ json: { definition, nodeId: "node", programs: [program], connections: [connection("github", "github"), connection("deploy", "http")], hosts: [{ id: HOST, label: "build-agent-07.example.test", tags: [], os: "linux" }], enabledAt: "2026-12-15T03:00:00Z" } });
    return route.fulfill({ json: { members: [{ userId: "u1", user: { name: "Robin Example" } }, { userId: "u2", user: { name: "Sam Example" } }] } });
  });
  await page.goto(`/?part=node-hints&${look}`);
  const panel = page.getByTestId("workflow-node-panel");
  await expect(panel).toBeVisible();
  return panel;
}

const hint = (page: Page): Locator => page.getByTestId("info-hint-content");
const flat = (text: string): string => text.replace(/\s+/g, " ").trim();
const helpFor = (lang: Lang, label: string): string => CATALOGUE[lang].dash.helpFor.replace("{topic}", label);
/** Only what a person sees: not what a screen reader alone is given. */
const seen = (panel: Locator): Promise<string> => panel.evaluate((root) => {
  const copy = root.cloneNode(true) as HTMLElement;
  for (const hidden of copy.querySelectorAll(".sr-only")) hidden.remove();
  return (copy.textContent ?? "").replace(/\s+/g, " ");
});

test("[TC-PDWEB-515] every node type is looked at, and none has more than three explanations with all its fields shown", () => {
  expect(Object.keys(HINTS).filter((type) => !TYPES.includes(type))).toEqual([]);
  expect(Object.entries(HINTS).filter(([, hints]) => hints.length > 3).map(([type]) => type)).toEqual([]);
});

for (const type of TYPES) {
  for (const lang of ["en", "ko"] as const) {
    test(`[TC-PDWEB-507] [TC-PDWEB-515] ${type} explains itself behind the circled i, and only there (${lang})`, async ({ page }) => {
      await page.setViewportSize({ width: 1440, height: 1000 });
      const panel = await open(page, type, { look: `lang=${lang}` });
      const hints = HINTS[type] ?? [];
      const names = hints.map(([label]) => helpFor(lang, word(lang, label)));
      expect((await panel.getByTestId("info-hint").evaluateAll((all) => all.map((one) => one.getAttribute("aria-label")))).sort()).toEqual([...names].sort());
      const page1 = await seen(panel);
      for (const [index, [, ...texts]] of hints.entries()) {
        const button = panel.getByRole("button", { name: names[index]!, exact: true });
        await button.click();
        await expect(hint(page)).toBeVisible();
        expect(flat((await hint(page).textContent())!)).toBe(flat(texts.map((path) => word(lang, path)).join("")));
        for (const path of texts) expect(page1, `${path} is drawn in the open`).not.toContain(flat(word(lang, path)));
        // Escape puts the text away and leaves the panel, with what was typed in it, where it is.
        await page.keyboard.press("Escape");
        await expect(hint(page)).toHaveCount(0);
      }
      await expect(page.getByTestId("cancelled")).toHaveText("0");
      for (const path of ON_THE_PAGE[type] ?? []) expect(page1, path).toContain(flat(word(lang, path)));
    });
  }
}

test("[TC-PDWEB-507] a press elsewhere in the panel puts the explanation away and keeps the panel", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  const panel = await open(page, "host.exec");
  await panel.getByRole("button", { name: "Help: Run again if its answer is lost" }).click();
  await expect(hint(page)).toBeVisible();
  await panel.getByTestId("workflow-node-panel-id").click();
  await expect(hint(page)).toHaveCount(0);
  await expect(panel).toBeVisible();
  await expect(page.getByTestId("cancelled")).toHaveText("0");
});

test("[TC-PDWEB-507] a problem stays under its field, beside what the field explains", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  const panel = await open(page, "approval", { config: { ...FULL.approval, timeLimitMinutes: 10, remindAfterMinutes: 30 } });
  const field = panel.locator('[data-field="remindAfterMinutes"]');
  await expect(field.getByTestId("workflow-field-problem")).toHaveText("The first reminder would go out after the approval stops waiting.");
  await field.scrollIntoViewIfNeeded();
  await shot(page, "error-approval-1440-en");
});

for (const lang of ["en", "ko"] as const) {
  test(`[TC-PDWEB-512] a screen reader gets what stands behind the circled i with the field and with the panel (${lang})`, async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 1000 });
    test.setTimeout(120_000);
    for (const [shape, hints] of Object.entries(HINTS)) {
      const type = shape.split("+")[0]!;
      const panel = await open(page, shape, { look: `lang=${lang}` });
      const title = panel.getByTestId("workflow-node-panel-title");
      const own = hints.find(([, text]) => text?.startsWith("nodeTypes/"));
      // The panel opens with the focus on its title, so what the node does is read first.
      await expect(title).toBeFocused();
      await expect(title, shape).toHaveAccessibleDescription(own ? flat(word(lang, own[1]!)) : "");
      for (const [label, path] of hints) {
        const name = /^(?:typeFieldHints\/[^/]+|fieldHints)\/(\w+)$/.exec(path!)?.[1];
        if (!name) continue;
        const field = panel.locator(`[data-testid="workflow-field"][data-field="${name}"]`);
        const control = (await field.getAttribute("role")) === "group" ? field : field.locator(`[id="node-node-${name}"]`);
        await expect(control, `${type} ${name}`).toHaveAccessibleName(new RegExp(`^${word(lang, label).replace(/[()]/g, "\\$&")}`));
        const rule = [`typeFieldRules/${type}/${name}`, ...(path!.startsWith("fieldHints/") ? [`fieldRules/${name}`] : [])].map((at) => { try { return word(lang, at); } catch { return ""; } }).find(Boolean);
        await expect(control, `${type} ${name}`).toHaveAccessibleDescription(flat([word(lang, path!), rule ?? ""].join(" ")));
      }
    }
  });
}

/** Boxes of the form that lie over one another, and a hint that has left the line of its name. */
async function crowded(panel: Locator): Promise<string[]> {
  return panel.evaluate((root) => {
    const FORM = "[data-testid='workflow-node-panel-body']";
    const wrong: string[] = [];
    const named = (element: Element): string => element.getAttribute("aria-label") ?? element.getAttribute("data-testid") ?? element.textContent!.trim().slice(0, 30);
    const solid = [...root.querySelectorAll<HTMLElement>("button, input, textarea, label, h2, h3, legend, p")].filter((element) => !element.closest(".sr-only") && element.getClientRects().length > 0);
    for (const one of root.querySelectorAll<HTMLElement>("[data-testid='info-hint']")) {
      const box = one.getBoundingClientRect();
      const beside = (one.closest("span.inline-flex, span.relative")?.closest("div") ?? one.parentElement!).querySelector("label, h2, h3, p")!.getBoundingClientRect();
      if (box.left - beside.right > 8 || box.left < beside.right - 0.5) wrong.push(`${named(one)}: ${Math.round(box.left - beside.right)}px from its name`);
      if (Math.abs((box.top + box.bottom) / 2 - (beside.top + beside.bottom) / 2) > 2) wrong.push(`${named(one)}: not on the line of its name`);
      for (const other of solid) {
        if (other === one || other.contains(one) || one.contains(other)) continue;
        // The form scrolls under the panel's head and foot: only what scrolls along with it can be covered by it.
        if (one.closest(FORM) !== other.closest(FORM)) continue;
        const its = other.getBoundingClientRect();
        // A pulled-in button may reach over the empty line above and below its name, never over a control or its name's words.
        const over = Math.min(box.right, its.right) - Math.max(box.left, its.left) > 0.5 && Math.min(box.bottom, its.bottom) - Math.max(box.top, its.top) > 0.5;
        if (over) wrong.push(`${named(one)} lies over ${named(other)}`);
      }
    }
    const body = root.querySelector<HTMLElement>(FORM)!;
    if (body.scrollWidth > body.clientWidth) wrong.push("the form scrolls sideways");
    return wrong;
  });
}

/** The widest words there are, so that a name never meets its hint. */
const LONG_NAME = "Ask the customer portal's reviewers whether the nightly build may go out";

test.describe("at 320px, with a finger", () => {
  test.use({ hasTouch: true, isMobile: true, viewport: { width: 320, height: 568 } });
  for (const lang of ["en", "ko"] as const) {
    test(`[TC-PDWEB-513] no title, name or control is cut or covered, and every circled i is 44px (${lang})`, async ({ page }) => {
      test.setTimeout(180_000);
      for (const type of TYPES) {
        const panel = await open(page, type, { look: `lang=${lang}`, name: LONG_NAME });
        for (const one of await panel.getByTestId("info-hint").all()) {
          const box = (await one.boundingBox())!;
          expect([box.width, box.height], type).toEqual([44, 44]);
        }
        expect(await crowded(panel), type).toEqual([]);
        expect(await clipped(page), type).toEqual([]);
      }
    });
  }

  test("[TC-PDWEB-513] a tap shows the text whole, and a tap on the same button puts it away", async ({ page }) => {
    const panel = await open(page, "agent.task", { look: "lang=ko" });
    const button = panel.getByRole("button", { name: helpFor("ko", word("ko", "fields/waitBackground")) });
    await button.tap();
    await expect(hint(page)).toBeVisible();
    await page.waitForTimeout(250);
    const box = (await hint(page).boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(320);
    expect(box.y).toBeGreaterThanOrEqual(0);
    expect(box.y + box.height).toBeLessThanOrEqual(568);
    await shot(page, "open-agent.task-320-ko");
    await button.tap();
    await expect(hint(page)).toHaveCount(0);
  });
});

test("[TC-PDWEB-513] with a mouse the circled i keeps the line of its name as high as a name without one", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  for (const type of TYPES) expect(await crowded(await open(page, type, { name: LONG_NAME })), type).toEqual([]);
  const panel = await open(page, "agent.run");
  const gap = (name: string): Promise<number> => panel.locator(`[data-field="${name}"]`).evaluate((field) => {
    const [label, control] = [field.querySelector("label")!, field.querySelector("input, textarea, button[role='combobox'], button[aria-haspopup]")!].map((one) => one.getBoundingClientRect());
    return Math.round(control!.top - label!.bottom);
  });
  expect(await gap("timeLimitMinutes")).toBe(await gap("cwd"));
});

if (process.env.SHOTS) {
  // Pictures to look at, not a check: the whole form, as long as it is.
  const LOOKED = ["issue.find", "issue.find+look", "agent.task", "approval", "host.exec", "agent.judge", "agent.run", "session.check", "issue.get", "agent.start", "notify", "session.screen", "session.pick", "claim.set"];
  for (const { name, width, finger } of [{ name: "1440", width: 1440, finger: false }, { name: "390", width: 390, finger: true }, { name: "320", width: 320, finger: true }]) {
    test.describe(`pictures at ${name}`, () => {
      test.use({ hasTouch: finger, isMobile: finger });
      for (const type of LOOKED) for (const look of ["lang=ko", "lang=en", ...(["issue.find", "approval", "session.pick"].includes(type) ? ["lang=ko&dark", "lang=en&dark"] : [])]) test(`picture ${type} ${look}`, async ({ page }) => {
        if (width === 320 && look !== "lang=ko" && look !== "lang=en") return;
        await page.setViewportSize({ width, height: 900 });
        const panel = await open(page, type, { look });
        // As tall as its form: a picture of the first screen shows only the first fields.
        const height = await panel.getByTestId("workflow-node-panel-body").evaluate((body) => body.scrollHeight + 130);
        await page.setViewportSize({ width, height: Math.ceil(finger ? Math.max(height / 0.62, height + 130) : height) });
        await page.waitForTimeout(150);
        await panel.screenshot({ path: `${process.env.SHOTS}/${type}-${name}-${look.replace(/lang=|\W/g, "").replace("dark", "-dark")}.png` });
      });
    });
  }
}
