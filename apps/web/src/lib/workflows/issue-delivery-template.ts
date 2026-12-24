/**
 * One GitHub issue at a time from the queue to a pull request, or to its merge: judged, planned, reviewed, changed, tested and
 * reviewed again, with no person on the way. WORKFLOWS.md §3.22.1 tells it for whoever edits it.
 *
 * Where a run can end, and what then becomes of the issue:
 * - Before the issue is taken (no session, a host that is not ready): a notice at most every six hours, and the run ends
 *   succeeded, which `countStatuses` leaves out, so that a host's trouble uses up none of an issue's tries. Reading and
 *   judging an issue do count: an issue that fails there each time would otherwise hold up the queue for good. So does an
 *   issue that cannot be taken.
 * - Not for a machine: the stage for a person, before any CLI starts.
 * - Failed before anything is published: `giveBack` returns the issue. It counts as one of three tries. ⚠ ONLY ONCE THE CLI IS
 *   GONE: `halt` ends it, and only then does `gaveUp` end the run as failed. A CLI that cannot be ended may go on with the
 *   issue, so that run is handed over.
 * - Handed over or cancelled: ⚠ NOT GIVEN BACK. Work is left on the host and a person has to choose, so the clean-up moves the
 *   issue to the stage for a person. A cancel presses the CLI's stop key (`onCancel`), and nobody waits for how that went.
 * - From `keep` on the run holds no promise to return the issue: what is published stays published. However it then ends, the
 *   clean-up's `kept` finds an issue the run held and did not give back, so none stays in the stage for work.
 *
 * Where a hand-over sends the person to the session, the CLI is left open for them. Everywhere else it is ended: after `ship`
 * it has nothing left to do.
 *
 * ⚠ A NAMED OUTCOME WITHOUT A LINE TAKES `success`, and so does exit 0 with a first line no outcome knows: every command that
 * chooses has a line for each of its words and one for `success`, to a person.
 */
import { CLEANUP_ENTRY_TYPE, HANDOFF_TYPE, REPEAT_TYPE, TASK_TYPE, type IssueStage, type WorkflowDefinition, type WorkflowNode } from "@pdmux/core";
import type { Messages } from "#lib/i18n/messages.js";
import { CHECK_WORK, CLEAR, MERGE, PLACE, PLACE_FOLDER, VERIFY } from "./checkout-scripts";
import { labelsIn } from "./outcome-labels";
import { AI_ANSWERS, GALLERY_ISSUE_SKIP, build, githubWeb, namedProgram, node, pullRequestPattern } from "./template-parts";
import type { DeliveryAnswers, TemplateAnswers, TemplateCoder } from "./templates";
import { storedScheduleConfig } from "./time";

/** A notice about the same trouble at most every six hours. */
const SELDOM = 360;
const FOLDER = "{{ nodes.folder.output.stdout }}";
const DRY = "{{ run.dryRun }}";
/** One run at a time: up to three sessions with work left for a person keep no new issue from this host. */
const ALONE = { maxRuns: 1, maxPerHost: 4 };

type Link = [from: string, to: string, when: string];

export function issueDelivery(copy: Messages["workflows"]["templates"], locale: string, connection: string, answers: TemplateAnswers, delivery: DeliveryAnswers, coder: TemplateCoder): WorkflowDefinition {
  const words = copy.issueDelivery;
  const repo = answers.project;
  const web = githubWeb(answers);
  const host = new URL(web).host;
  const merges = delivery.merges === "itself";
  const atOnce = Number(delivery.atOnce);
  // Several at once are one on each host: two test runs on one host could share a port or a database.
  const { maxRuns, maxPerHost } = atOnce > 1 ? { maxRuns: atOnce, maxPerHost: 1 } : ALONE;

  const script = (id: string, text: string, values: string[], config: Record<string, unknown> = {}, extra: Partial<WorkflowNode> = {}): WorkflowNode =>
    node(id, "host.exec", { session: "pick", command: "sh", args: ["-c", text, id, ...values], ...config }, { name: words.steps[id as keyof typeof words.steps] ?? id, ...extra });
  const outcome = (name: string, match: string, label: string): Record<string, unknown> => ({ name, when: { match }, ...labelsIn(locale, label) });
  const judge = (id: string, prompt: string, choices: Array<{ id: string; label: string; description: string }>, group?: string): WorkflowNode =>
    // ⚠ NO `ai` HERE: a judge that names one is given no tools, and these read files in the worktree (WORKFLOWS.md §4.3).
    node(id, "agent.judge", { session: "pick", cwd: FOLDER, prompt: `${prompt}\n\n${words.material}`, choices, timeoutSec: 600 }, { name: words.steps[id as keyof typeof words.steps] ?? id, ...(group ? { group } : {}) });
  const task = (id: string, text: string, outcomes: Array<Record<string, unknown>>, timeoutMs: number, group?: string): WorkflowNode =>
    node(id, TASK_TYPE, { session: "pick", text, result: "line", outcomes, ...AI_ANSWERS }, { name: words.steps[id as keyof typeof words.steps] ?? id, timeoutMs, ...(group ? { group } : {}) });
  const move = (id: string, from: string[], to: string, config: Record<string, unknown> = {}): WorkflowNode => node(id, "issue.move", { connection, from, to, ...config });
  const tell = (id: keyof typeof words.tells, level: string, seldom = false): WorkflowNode =>
    node(id, "notify", { title: words.tells[id].title, message: words.tells[id].message, level, ...(seldom ? { key: id, minIntervalMinutes: SELDOM } : {}) }, { onError: "continue" });
  const person = (id: keyof typeof words.people): WorkflowNode => node(id, HANDOFF_TYPE, { message: words.people[id] });
  const blocked = { name: "blocked", pattern: "^BLOCKED\\b", ...labelsIn(locale, words.outcomes.blocked) };

  const published = ["{{ nodes.ship.output.value }}", "{{ nodes.check.output.stdout }}", `${host}/${repo}`, DRY];
  const again = (limitMinutes: number): Partial<WorkflowNode> => ({ retry: { pending: { exitCodes: [75], everySec: 60, limitMinutes } } });
  const halt = (id: "halt" | "haltShip", extra: Partial<WorkflowNode> = {}): WorkflowNode => node(id, "agent.stop", { session: "pick", interrupt: true }, { name: words.steps[id], timeoutMs: 120_000, ...extra });

  const nodes = [
    node("schedule", "trigger.schedule", { ...storedScheduleConfig({ kind: "minutes", every: 30, start: 0 }), ...(atOnce > 1 ? { fill: true } : {}) }),
    node("find", "issue.find", { connection, project: repo, stage: ["queued"], fromMembers: true, order: "oldest", skip: { ...GALLERY_ISSUE_SKIP, maxAttempts: 3, countStatuses: ["failed", "handed-over"] } }),
    node("pick", "session.pick", {
      want: "shell",
      ...coder,
      ...(delivery.tag ? { tags: [delivery.tag] } : {}),
      // Round the hosts, so that one that is not ready costs its own turns only.
      order: "leastRecent",
      maxPerHost,
      open: true,
      closeLeftAfterHours: 1,
      // One account on several hosts would otherwise let one of them work at a time.
      ...(atOnce > 1 ? { holdAccount: false } : {}),
    }),
    node("read", "issue.get", { connection, issue: "{{ subject.key }}", attachments: true, session: "pick", save: { attachments: true, keep: "untilSucceeded" } }),
    script("place", PLACE, [delivery.folder, repo, "{{ nodes.find.output.number }}", "{{ run.id }}", "{{ nodes.read.output.saved.folder }}", DRY, host], {
      outcomes: [outcome("ready", "^READY /", words.outcomes.ready), outcome("not-ready", "^NOT READY\\b", words.outcomes.notReady), outcome("dry", "^DRY\\b", words.outcomes.dry)],
      retryLost: true,
      execTimeoutMs: 600_000,
    }),
    script("folder", PLACE_FOLDER, ["{{ nodes.place.output.stdout }}"], { readOnly: true, retryLost: true }),
    judge("triage", words.triage.prompt, [{ id: "ready", ...words.triage.ready }, { id: "hold", ...words.triage.hold }]),
    move("take", ["queued"], "working", { giveBack: ["failed"] }),
    node("launch", "agent.start", { session: "pick", ...namedProgram(coder), permissionMode: "auto", cwd: FOLDER }),
    node("plans", REPEAT_TYPE, { max: 3 }),
    task("plan", words.plan, [{ name: "planned", pattern: "^PLANNED\\b", ...labelsIn(locale, words.outcomes.planned) }, blocked], 3_600_000, "plans"),
    judge("judge", words.judge.prompt, [{ id: "approve", ...words.judge.approve }, { id: "revise", ...words.judge.revise }, { id: "hold", ...words.judge.hold }], "plans"),
    node("works", REPEAT_TYPE, { max: 3 }),
    task("work", words.work, [{ name: "done", pattern: "^DONE\\b", ...labelsIn(locale, words.outcomes.done) }, blocked], 10_800_000, "works"),
    script("check", CHECK_WORK, [FOLDER, delivery.tests, DRY], {
      outcomes: [outcome("pass", "^PASS [0-9a-f]+$", words.outcomes.pass), outcome("missing", "^MISSING\\b", words.outcomes.missing)],
      detached: true,
      timeLimitMinutes: 240,
      retryLost: true,
    }, { group: "works" }),
    judge("review", words.review.prompt, [{ id: "approve", ...words.review.approve }, { id: "revise", ...words.review.revise }, { id: "hold", ...words.review.hold }], "works"),
    move("keep", ["working"], "working"),
    task("ship", words.ship, [{ name: "opened", pattern: pullRequestPattern(repo, web), ...labelsIn(locale, words.outcomes.opened) }], 1_800_000),
    node("stop", "agent.stop", { session: "pick" }, { onError: "continue" }),
    merges
      ? script("merge", MERGE, published, { outcomes: [outcome("merged", "^MERGED$", words.outcomes.merged), outcome("refused", "^REFUSED\\b", words.outcomes.refused)], retryLost: true }, again(240))
      : script("verify", VERIFY, published, { outcomes: [outcome("same", "^AS REVIEWED$", words.outcomes.same), outcome("refused", "^REFUSED\\b", words.outcomes.other)], retryLost: true }, again(30)),
    move("finish", ["working"], "finished"),
    script("clear", CLEAR, [FOLDER, "published", DRY], { retryLost: true }, { onError: "continue" }),
    tell(merges ? "tellMerged" : "tellOpened", "info"),

    // Before the issue is taken.
    tell("tellFind", "warning", true),
    tell("tellPick", "warning", true),
    tell("tellPlace", "warning", true),
    tell("tellDry", "info"),
    move("hold", ["queued"], "person"),
    tell("tellHeld", "warning"),
    move("putBack", ["working"], "queued"),
    tell("tellLaunch", "warning", true),
    script("tidyHeld", CLEAR, [FOLDER, "unused", DRY], { retryLost: true }, { onError: "continue" }),
    script("tidyLaunch", CLEAR, [FOLDER, "unused", DRY], { retryLost: true }, { onError: "continue" }),
    script("tidyTake", CLEAR, [FOLDER, "unused", DRY], { retryLost: true }, { onError: "continue" }),

    // A step that failed after the CLI was started: the CLI is ended, and then the run is.
    halt("halt"),
    script("gaveUp", "exit 1", [], { readOnly: true, retryLost: true }),
    halt("haltShip", { onError: "continue" }),

    person("oddPlace"),
    person("stuckTake"),
    person("stillOpen"),
    person("stuckPlan"),
    person("stuckWork"),
    person("stopped"),
    person("stuckKeep"),
    person("stuckShip"),
    person(merges ? "stuckMerge" : "stuckVerify"),
    person(merges ? "stuckMerged" : "stuckOpened"),

    node("cleanup", CLEANUP_ENTRY_TYPE, { when: ["failed", "cancelled", "handed-over"] }),
    script("swept", CLEAR, [FOLDER, "{{ end.status }}", DRY], { retryLost: true }, { onError: "continue" }),
    node("kept", "condition", { left: "{{ end.giveBackReason }}", op: "eq", right: "released" }, { name: words.steps.kept }),
    move("decide", ["working"], "person", { issue: "{{ subject.key }}" }),
    tell("tellPerson", "warning"),
    tell("tellStopped", "error"),
  ];

  const to = (from: string, target: string, whens: string[]): Link[] => whens.map((when) => [from, target, when]);
  const links: Link[] = [
    ["schedule", "find", "success"],
    ["find", "pick", "found"],
    ["find", "tellFind", "failure"],
    ["pick", "read", "success"],
    ["pick", "tellPick", "failure"],
    ["read", "place", "success"],
    ["place", "folder", "ready"],
    ["place", "tellPlace", "not-ready"],
    ["place", "tellPlace", "failure"],
    ["place", "tellDry", "dry"],
    ["place", "oddPlace", "success"],
    ["folder", "triage", "success"],
    ["triage", "take", "ready"],
    ["triage", "hold", "hold"],
    ["take", "launch", "moved"],
    ["take", "tidyTake", "elsewhere"],
    ["tidyTake", "stuckTake", "success"],
    ["launch", "plans", "success"],
    ["launch", "putBack", "failure"],
    ...to("putBack", "tellLaunch", ["moved", "elsewhere", "failure"]),
    ["tellLaunch", "tidyLaunch", "success"],
    ["hold", "tellHeld", "moved"],
    ["hold", "tidyTake", "elsewhere"],
    ["tellHeld", "tidyHeld", "success"],

    ["plan", "judge", "planned"],
    ["plan", "plans", "no-result"],
    ["judge", "plans", "revise"],
    ["plans", "works", "approve"],
    ...to("plans", "stuckPlan", ["exhausted", "blocked", "hold"]),

    ["work", "check", "done"],
    ["work", "works", "no-result"],
    ["check", "review", "pass"],
    ["check", "works", "missing"],
    ["review", "works", "revise"],
    ["works", "keep", "approve"],
    ...to("works", "stuckWork", ["exhausted", "blocked", "hold"]),

    ["keep", "ship", "moved"],
    ["keep", "stuckKeep", "elsewhere"],
    ["keep", "halt", "failure"],
    ["ship", "stop", "opened"],
    ["ship", "stuckShip", "success"],
    ["haltShip", "stuckShip", "success"],
    ["stop", merges ? "merge" : "verify", "success"],
    ...(merges
      ? ([["merge", "finish", "merged"], ...to("merge", "stuckMerge", ["refused", "success", "failure"])] as Link[])
      : ([["verify", "finish", "same"], ...to("verify", "stuckVerify", ["refused", "success", "failure"])] as Link[])),
    ["finish", "clear", "moved"],
    ...to("finish", merges ? "stuckMerged" : "stuckOpened", ["elsewhere", "failure"]),
    ["halt", "gaveUp", "success"],
    ["halt", "stillOpen", "failure"],
    ["clear", merges ? "tellMerged" : "tellOpened", "success"],

    ["cleanup", "swept", "success"],
    ["swept", "kept", "success"],
    ["kept", "decide", "true"],
    ["kept", "tellStopped", "false"],
    ...to("decide", "tellPerson", ["moved", "elsewhere", "failure"]),
  ];
  // The way every step went well: the picture's one column.
  const straight = new Set(["ready", "approve", "opened", "merged", "same"]);
  const edges = links.map(([from, target, when], index) => ({ id: `e${index + 1}`, from, to: target, when, ...(straight.has(when) ? { main: true as const } : {}) }));
  const stage = (id: string, label: string): IssueStage => ({ id, github: { state: "open", label } });
  return build(words.name, nodes, edges, {
    description: merges ? words.aboutMerges : words.about,
    concurrency: { maxRuns },
    onCancel: "interrupt",
    defaults: {
      kinds: {
        // However a pass of either group ends without an answer the lines name: a person typed or was asked, or a command
        // answered with a word nobody knows (`done`, a pass with no line left to follow).
        [REPEAT_TYPE]: { waiting: "stopped", intervened: "stopped", interrupted: "stopped", done: "stopped", failure: "halt" },
        // The one task outside a group: everything but the address of a pull request (its `success` is a line). Where it failed,
        // such as at its time limit, the CLI may still be at work.
        [TASK_TYPE]: { "no-result": "stuckShip", waiting: "stuckShip", intervened: "stuckShip", interrupted: "stuckShip", failure: "haltShip" },
      },
    },
    // An open issue with none of the three labels is waiting: nobody has to label an issue to queue it.
    issues: { stages: [{ id: "queued", github: { state: "open" } }, stage("working", delivery.stages.working), stage("finished", delivery.stages.finished), stage("person", delivery.stages.person)] },
  });
}
