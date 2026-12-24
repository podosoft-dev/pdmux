/**
 * Every top-level key the workflow engine writes into a step's output, decided once.
 *
 * `engine`: the engine's own bookkeeping — the state it reads back on its next look at a waiting step
 * (`desk`, a task's `phase`), clocks and ids it matches later steps by (`sentAt`, `leaseId`), and the raw
 * answer it holds until it replaces it with the step's result (`result`, `request`). None of it is said
 * to a person: what is in it for one (the decisions, why a question went to a person, the held question)
 * is said in its own place once the engine makes it public. `shown`: a result, listed as output unless
 * the page says it another way. A key that is the engine's own only on some node types names them
 * (a type ending in `.` stands for every type it begins).
 *
 * [TC-PDWEB-394] reads the engine's source and fails on a key it writes that this table does not decide.
 */
export type OutputKeyDecision = "engine" | "shown" | { engineOn: readonly string[] };

/** The agent steps that work in a session the pick chose: there `sessionKey` only repeats the pick's. */
const SESSION_STEPS = ["agent.start", "agent.prompt", "agent.answer", "agent.task", "agent.wait", "agent.stop", "agent.interrupt", "session.screen", "session.keys"];

export const OUTPUT_KEYS: Readonly<Record<string, OutputKeyDecision>> = {
  // The engine's own.
  desk: "engine",
  deskResult: "engine",
  // What a judge's attempts cost that are no longer listed: in the run's own sum.
  earlierCostUsd: "engine",
  earlierApiKey: "engine",
  // When a command's first attempt began: the step itself says it (`firstStartedAt`).
  firstStartedAt: "engine",
  // When the command of the attempt it is on was sent: the step's own `startedAt`.
  launchedAt: "engine",
  askUnseen: "engine",
  sawWork: "engine",
  // What the CLI left running: said as a sentence where the step waits for it (`background-wait.ts`).
  background: "engine",
  // A prompt the agent refused while the CLI worked, sent once more when it is idle.
  resend: "engine",
  phase: "engine",
  after: "engine",
  // What the agent said of the input box after the stop key, and the draft it compared (`agent-stop.ts`): read
  // back on the stop step's next look to choose between STOP_PROMPT_RETURNED and STOP_DRAFT, whose messages
  // say it. Never listed.
  boxSent: "engine",
  boxSince: "engine",
  boxOutputAt: "engine",
  doneAt: "engine",
  // What follows the first word of `value`, for a later step's template; a person reads `value`.
  detail: "engine",
  promptId: "engine",
  heldFor: "engine",
  hostWait: "engine",
  answeredAsk: "engine",
  leaseId: "engine",
  leaseIds: "engine",
  sentAt: "engine",
  // When tmux made the session: a retry compares it, so as not to take another session with its number.
  sessionCreatedAt: "engine",
  // A person worked in the session after an earlier end of the run: `sessionEnd` says so again once the run is over.
  sessionTyped: "engine",
  sessionKey: { engineOn: SESSION_STEPS },
  check: { engineOn: ["session.check"] },
  from: { engineOn: ["handoff"] },
  result: { engineOn: ["host.exec", "agent.judge", "http.request", "issue."] },
  request: { engineOn: ["http.request", "issue."] },
  verdict: { engineOn: ["agent.judge"] },
  // What a step keeps of its job on the host while it waits; the page says it in sentences.
  job: { engineOn: ["agent.run", "host.exec"] },
  transcriptPath: "shown", permissionModeShown: "shown", autoModeOff: "shown", autoModeByDefault: "shown", account: "shown", granted: "shown",
  localized: "shown", grantsTo: "shown", timeLimit: "shown",
  // Results: listed as output, unless the page says them another way (`hiddenOutputKeys`, `saidKeys`, `shownOutputKey`).
  giveBack: "shown", giveBackReason: "shown",
  // How the CLI behind an AI's answer was signed in, the attempts before a command's last, and what it reported that was not used.
  apiKeySource: "shown", earlierAttempts: "shown", judgeApiKey: "shown", reportProblem: "shown", totalCostUsd: "shown",
  // The AI a pick chose by name, and why it passed the others.
  ai: "shown", aiPassed: "shown",
  actions: "shown", added: "shown", adopted: "shown", alreadyStopped: "shown", approvers: "shown", argCount: "shown", ask: "shown", assignee: "shown", backend: "shown", branch: "shown",
  bytes: "shown", changed: "shown", choice: "shown", claimId: "shown", claims: "shown", code: "shown", command: "shown", comment: "shown",
  continuedBy: "shown", conversationId: "shown", costUsd: "shown", created: "shown", decidedAt: "shown", decidedBy: "shown", decision: "shown",
  decisions: "shown", durationMs: "shown", effort: "shown", ended: "shown", exitCode: "shown", failure: "shown", found: "shown", headers: "shown", held: "shown", heldCount: "shown",
  hostId: "shown", hostLabel: "shown", humanAnswerAt: "shown", humanInputAt: "shown", humanInputBy: "shown", interrupted: "shown", issue: "shown", json: "shown",
  kept: "shown", key: "shown", lastSentAt: "shown", lines: "shown", lostAnswers: "shown", max: "shown", message: "shown", model: "shown", nodeId: "shown", nudges: "shown",
  options: "shown", outcome: "shown", overlapCount: "shown", overlaps: "shown", pass: "shown", passed: "shown", path: "shown", paths: "shown", previousAttempts: "shown",
  opened: "shown", opening: "shown", program: "shown", reason: "shown", released: "shown", reminders: "shown", removed: "shown", repo: "shown", saved: "shown", sent: "shown", sessionEnd: "shown", sessionEndsAt: "shown", sessionName: "shown",
  since: "shown", skipped: "shown", skippedMore: "shown", stage: "shown", start: "shown", state: "shown", status: "shown", stderr: "shown", stdout: "shown", tags: "shown",
  text: "shown", textBytes: "shown", timedOut: "shown", title: "shown", trigger: "shown", truncated: "shown", unanswered: "shown", unconnected: "shown", url: "shown", usage: "shown",
  value: "shown", values: "shown", verdicts: "shown", votes: "shown", waitedMs: "shown", wouldSend: "shown",
  // Who wrote an issue's last comment, and the account its connection is.
  lastComment: "shown", connectionAccount: "shown",
  // The issue a subject.set step wrote to.
  subject: "shown",
  // What `session.look` finds.
  hosts: "shown", count: "shown", hostsMore: "shown", unclear: "shown",
  // What became of the hosts a `session.pick` was to try first.
  prefer: "shown",
  // The hosts a judge chose among (`choicesFrom`), and whether the model was asked at all.
  offered: "shown", offeredMore: "shown", asked: "shown",
  // What `agent.run` ends with.
  answer: "shown", goneAt: "shown", turns: "shown",
  // The tool a question the stop key refused was about (`agent-stop.ts`): a result a person reads, said as the stop
  // step's sentence (`stop-view.ts`), so its raw row is not listed again (`STOP_SAID`).
  refusedTool: "shown",
};

/** Whether a key of a step's output is the engine's own, never listed as output. A key nobody decided is shown. */
export function engineOutputKey(nodeType: string, key: string): boolean {
  const decision = Object.hasOwn(OUTPUT_KEYS, key) ? OUTPUT_KEYS[key] : "shown";
  if (decision === "engine") return true;
  if (decision === "shown") return false;
  return decision.engineOn.some((type) => (type.endsWith(".") ? nodeType.startsWith(type) : nodeType === type));
}
