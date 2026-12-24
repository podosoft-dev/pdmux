/**
 * One commit from the branch to the test environment and, once it was checked there, the same commit to production.
 * WORKFLOWS.md §3.22.2 tells it for whoever edits it.
 *
 * Where a run can end:
 * - Nothing new, and a dry run: silently, as a run that only checked.
 * - A host or a checkout that is not ready, or that goes away before the first deployment: a notice at most every six hours, and the next look comes as usual.
 * - Every end after that but a finished release is a hand-over, a failure or a cancel, and each turns the workflow off
 *   (`pauseOn`): no deployment follows one that nobody has looked at. Nothing is rolled back.
 *
 * ⚠ THE FOUR COMMANDS HAVE NO `retry` AND NO `retryLost`. One whose answer is lost may have done its work, so the run stops at
 * it (`needs-attention`), keeps its one place under `maxRuns`, and a person says how it goes on.
 *
 * ⚠ ONLY THE CHECK OF PRODUCTION LEADS TO `record`: what is recorded there is what the next release starts counting from.
 */
import { CLEANUP_ENTRY_TYPE, HANDOFF_TYPE, type WorkflowDefinition, type WorkflowNode } from "@pdmux/core";
import type { Messages } from "#lib/i18n/messages.js";
import { labelsIn } from "./outcome-labels";
import { COMMITS, LOOK, RECORD, RELEASED_REF, RUN, TIDY } from "./release-scripts";
import { build, node } from "./template-parts";
import type { ReleaseAnswers } from "./templates";
import { storedScheduleConfig } from "./time";

/** A notice about the same trouble at most every six hours. */
const SELDOM = 360;
const COMMIT = "{{ nodes.look.output.stdout }}";
const WORKFLOW = "{{ run.workflowId }}";
const DRY = "{{ run.dryRun }}";
/** How long a command may run. The host may have 240 at most (WORKFLOWS.md §3.16.4). */
const COMMAND_MINUTES = 120;

export function release(copy: Messages["workflows"]["templates"], locale: string, answers: ReleaseAnswers): WorkflowDefinition {
  const words = copy.release;
  const { hostId, folder } = answers;
  const asks = answers.approval === "person";

  const script = (id: keyof typeof words.steps, text: string, values: string[], config: Record<string, unknown> = {}, extra: Partial<WorkflowNode> = {}): WorkflowNode =>
    node(id, "host.exec", { hostId, command: "sh", args: ["-c", text, id, folder, ...values], ...config }, { name: words.steps[id], ...extra });
  const command = (id: "deployTest" | "checkTest" | "deployProduction" | "checkProduction", environment: "test" | "production", does: "deploy" | "check"): WorkflowNode =>
    script(id, RUN, [COMMIT, environment, WORKFLOW, does, answers[id], DRY], {
      detached: true,
      timeLimitMinutes: COMMAND_MINUTES,
      // Not a check that failed: it never ran, for the deployment made or took another commit in its folder.
      ...(does === "check" ? { outcomes: [{ name: "moved", when: { exit: 69, match: "^MOVED\\b" }, ...labelsIn(locale, words.outcomes.moved) }] } : {}),
    });
  const outcome = (name: string, match: string, label: string): Record<string, unknown> => ({ name, when: { match }, ...labelsIn(locale, label) });
  const tell = (id: keyof typeof words.tells, level: string, seldom = false): WorkflowNode =>
    node(id, "notify", { title: words.tells[id].title, message: words.tells[id].message, level, ...(seldom ? { key: id, minIntervalMinutes: SELDOM } : {}) }, { onError: "continue" });
  const person = (id: keyof typeof words.people): WorkflowNode => node(id, HANDOFF_TYPE, { message: words.people[id] });

  const nodes = [
    node("schedule", "trigger.schedule", storedScheduleConfig({ kind: "minutes", every: 30, start: 0 })),
    script("look", LOOK, ["", RELEASED_REF, DRY], {
      outcomes: [
        outcome("new", "^[0-9a-f]{40,64}$", words.outcomes.new),
        outcome("nothing", "^(?:NOTHING|DRY)\\b", words.outcomes.nothing),
      ],
      readOnly: true,
      retryLost: true,
      execTimeoutMs: 600_000,
    }),
    // The quiet end: an outcome without a line would take `success`, which is for an answer nobody knows.
    node("quiet", "condition", { left: "{{ nodes.look.output.stdout }}", op: "exists" }, { name: words.quiet }),
    script("commits", COMMITS, [RELEASED_REF, COMMIT, words.firstRelease], { readOnly: true, retryLost: true }),
    command("deployTest", "test", "deploy"),
    command("checkTest", "test", "check"),
    ...(asks
      ? [
          node("approve", "approval", {
            title: words.approve.title,
            message: words.approve.message,
            options: [{ id: "release", label: words.approve.release }, { id: "stop", label: words.approve.stop }],
            timeLimitMinutes: 4320,
            remindAfterMinutes: 120,
            remindEveryMinutes: 1440,
            remindTimes: 3,
          }),
        ]
      : []),
    command("deployProduction", "production", "deploy"),
    command("checkProduction", "production", "check"),
    script("record", RECORD, [RELEASED_REF, COMMIT, DRY], { retryLost: true }, { retry: { attempts: 3, delayMs: 30_000 } }),
    script("tidy", TIDY, [WORKFLOW, DRY], { retryLost: true }, { onError: "continue" }),
    tell("tellReleased", "info"),

    tell("tellLook", "warning", true),
    person("oddLook"),
    person("stuckTest"),
    person("stuckTestCheck"),
    ...(asks ? [person("declined"), person("unanswered")] : []),
    person("stuckMoved"),
    person("stuckProduction"),
    person("stuckProductionCheck"),
    person("stuckRecord"),

    node("cleanup", CLEANUP_ENTRY_TYPE, { when: ["failed", "cancelled", "handed-over"] }),
    node("over", "condition", { left: "{{ end.status }}", op: "eq", right: "handed-over" }),
    tell("tellPerson", "warning"),
    tell("tellStopped", "error"),
  ];

  const links: Array<[from: string, to: string, when: string]> = [
    ["schedule", "look", "success"],
    ["look", "commits", "new"],
    ["look", "quiet", "nothing"],
    ["look", "tellLook", "failure"],
    ["look", "oddLook", "success"],
    ["commits", "deployTest", "success"],
    ["commits", "tellLook", "failure"],
    ["deployTest", "checkTest", "success"],
    ["deployTest", "stuckTest", "failure"],
    ["checkTest", asks ? "approve" : "deployProduction", "success"],
    ["checkTest", "stuckTestCheck", "failure"],
    ["checkTest", "stuckMoved", "moved"],
    ...(asks
      ? ([
          ["approve", "deployProduction", "release"],
          ["approve", "declined", "stop"],
          ["approve", "unanswered", "timeout"],
        ] as Array<[string, string, string]>)
      : []),
    ["deployProduction", "checkProduction", "success"],
    ["deployProduction", "stuckProduction", "failure"],
    ["checkProduction", "record", "success"],
    ["checkProduction", "stuckProductionCheck", "failure"],
    ["checkProduction", "stuckMoved", "moved"],
    ["record", "tidy", "success"],
    ["record", "stuckRecord", "failure"],
    ["tidy", "tellReleased", "success"],

    ["cleanup", "over", "success"],
    ["over", "tellPerson", "true"],
    ["over", "tellStopped", "false"],
  ];
  // The way every step went well: the picture's one column.
  const straight = new Set(["new", "release"]);
  const edges = links.map(([from, to, when], index) => ({ id: `e${index + 1}`, from, to, when, ...(straight.has(when) ? { main: true as const } : {}) }));
  return build(words.name, nodes, edges, {
    description: asks ? words.about : words.aboutItself,
    concurrency: { maxRuns: 1 },
    pauseOn: ["failed", "cancelled", "handed-over"],
  });
}
