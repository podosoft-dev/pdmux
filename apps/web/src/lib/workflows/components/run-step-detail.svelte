<script lang="ts">
  /**
   * One step of a run under its open line: what it said, what can be done about it, what it left and what it cost. Its
   * name, its state and its times are the line's. Above everything stands what a person reads first: why it stopped.
   *
   * The output is shown as the API recorded it, bounded: a command's stdout or a screen's lines can be long, and they
   * scroll in a box of their own rather than pushing the rest of the timeline away.
   */
  import type { WorkflowNode } from "@pdmux/core";
  import { fmt, formatDateTime, getI18n } from "#lib/i18n/index.js";
  import { formatFlowClock, formatFlowDateTime, sameFlowDay } from "#lib/workflows/time.js";
  import CircleCheckIcon from "@lucide/svelte/icons/circle-check";
  import CircleXIcon from "@lucide/svelte/icons/circle-x";
  import ExternalLinkIcon from "@lucide/svelte/icons/external-link";
  import { checkLines } from "../node-form";
  import { ACCEPTED_KEYS, acceptedText, approvalTimeText, claimLines, decisionText, formatElapsed, grantedOf, grantedText, hiddenOutputKeys, saidKeys, startWaitingText, stepWaitingFor, tellsEarlierAttempt, type FolderSentence, type RunSession } from "../run-model";
  import type { WorkflowRunView, WorkflowStepView } from "../types";
  import { failureWords } from "../error-words";
  import { decisionHeldText, shownOutputKey, stepOutcomeText } from "../task-view";
  import { commentUrlOf, issueLinkOf, shortReason } from "../run-end";
  import { execResult, saidElsewhere } from "../exec-attempts";
  import { lastAttempt, NO_OFFER, rowStart, type StepAct, type StepOffer } from "../run-rows";
  import { noticeHoldSentence } from "../notice-hold";
  import { heldBackWords, shownHeldBackKey, temporaryWords, wouldSendCut, wouldSendOf, wouldSendRows, type FilesRun } from "../dry-run-view";
  import { repositoryFacts } from "../issue-project-result";
  import { issueResult, issueStepSentence, savedOf, savedSentence } from "../queue-text";
  import { engineOutputKey } from "../engine-output-keys";
  import { stopLines } from "../stop-view";
  import type { LiveStepView } from "../live-output";
  import { goesOnAfterLost, lostAnswerLines } from "../exec-lost";
  import { NOTIFY_BODY_KEPT, outputName, outputRows } from "../step-output";
  import { factsOf } from "../approval-facts";
  import { agentRunLines, resumedText } from "../agent-run-view";
  import { commandJobLine, confirmedSince, stoppedExit, commandInLine } from "../job-view";
  import { conversationsOf, type AskConversation } from "../conversation";
  import { hookNoteView } from "../hook-note";
  import { backgroundWaitText } from "../background-wait";
  import { pendingAway, pendingParts, waitsToLookAgain } from "../step-pending";
  import { passedAis, pickFacts, pickHosts, pickNoHost, pickWaitText } from "../pick-view";
  import { stepAnswer, stepIntervention } from "#lib/human-input.js";
  import AgentRunLive from "./agent-run-live.svelte";
  import AgentRunResult from "./agent-run-result.svelte";
  import ApprovalFacts from "./approval-facts.svelte";
  import ExecAttempts from "./exec-attempts.svelte";
  import IssueProjectsResult from "./issue-projects-result.svelte";
  import JudgeAttempts from "./judge-attempts.svelte";
  import PickHosts from "./pick-hosts.svelte";
  import PickPrefer from "./pick-prefer.svelte";
  import JudgeHost from "./judge-host.svelte";
  import LookHosts from "./look-hosts.svelte";
  import { judgeHostSaid, judgeHostView } from "../judge-host";
  import { lookView } from "../look-view";
  import { hostChooser, pickPrefer, type RunAround } from "../pick-chooser";
  import RunStepActions from "./run-step-actions.svelte";
  import StepConversation from "./step-conversation.svelte";
  import StepStreams from "./step-streams.svelte";
  import StepCosts from "./step-costs.svelte";

  let {
    step,
    node,
    session,
    now,
    carried = null,
    waitingSaidAbove = false,
    run = null,
    around = null,
    host = null,
    titleOf = (nodeId) => nodeId,
    since = null,
    offer = NO_OFFER,
    skippable = true,
    busy = false,
    askOutput = null,
    askConversation = null,
    runGoesOn = false,
    onAct = () => {},
  }: {
    step: WorkflowStepView | null;
    node: WorkflowNode | null;
    session: RunSession | null;
    now: number;
    /** For a step carried over from the run this one continues: where it came from, in a sentence. */
    carried?: string | null;
    /** The page says above the steps what this step waits for (a held question's card): the step does not say it again. */
    waitingSaidAbove?: boolean;
    /** The run the step is of: whether a dry run's issue files are still on the host is the run's to say. */
    run?: (FilesRun & Pick<WorkflowRunView, "finishedAt"> & { sharing?: unknown }) | null;
    /** The settings and the other steps of that run: a pick says which of them chose its host. */
    around?: RunAround | null;
    /** The name of the host it ran on, where the page knows it. */
    host?: string | null;
    /** A step's name, by its id. */
    titleOf?: (nodeId: string) => string;
    /** When the run began: a step of another day says its date, which its line does not. */
    since?: string | null;
    /** What a person may do about it, and what each button asks the page. */
    offer?: StepOffer;
    skippable?: boolean;
    busy?: boolean;
    /** Asks the server what a running command has printed so far (`step-streams.svelte`). */
    askOutput?: ((stepId: string, since: string | null) => Promise<LiveStepView>) | null;
    /** Asks the server for the conversation the step's AI had (`step-conversation.svelte`). */
    askConversation?: AskConversation | null;
    /** The run has not ended: a session a step started may still be at work after the step. */
    runGoesOn?: boolean;
    onAct?: (act: StepAct) => void;
  } = $props();

  const i18n = getI18n();
  const copy = $derived(i18n.t.workflows);
  const hookNote = $derived(hookNoteView(step?.hookNote, copy.runView.hookNote));
  const granted = $derived(grantedOf(step?.output ?? null));
  const timed = $derived(step?.nodeType === "approval" ? approvalTimeText(step.output, copy.approval) : null);
  const claimed = $derived(step ? claimLines(step.nodeType, step.output, copy.claimRun, copy.values.stage) : []);
  const stopped = $derived(step ? stopLines(step, copy.stopRun) : []);
  /** The attempts of a command whose answer was lost, one sentence each. */
  const lost = $derived(step ? lostAnswerLines(step.nodeType, step.output, copy.runView.lostAnswer, (iso) => formatFlowDateTime(iso, i18n.locale)) : []);
  const failure = $derived(failureWords({ message: step?.message ?? null, code: step?.code ?? null }, copy.runView.noReason, copy.runView.cleanup.codes, copy.runView.codes));
  /** A start that left the folder-trust question to a person says why, and what a person can do, in the reader's words. */
  const refused = $derived(startWaitingText(step?.output ?? null, copy.runView, true, step?.code ?? null));
  /** How a command ended, drawn as facts and its two streams in boxes of their own. */
  const result = $derived(step ? execResult(step) : null);
  /** "Open the step to read its output", said in the open step above that output: only what went wrong is left. */
  const failureText = $derived(step?.code === "EXIT_NONZERO" ? shortReason(failure.text) : failure.text);
  const last = $derived(step ? lastAttempt(step, now, run?.finishedAt ?? null) : null);
  /** What a pick took and what its account had left; the hosts it did not take, or that none is in its scope. */
  const picked = $derived(step ? pickFacts(step, i18n.t, i18n.locale) : null);
  const passed = $derived(step ? passedAis(step, i18n.t) : []);
  const notTaken = $derived(step ? pickHosts(step, i18n.t) : null);
  const noHost = $derived(step ? pickNoHost(step, i18n.t) : null);
  /** What a look at the hosts saw, the host a judge chose among them, and the hosts a pick was asked to try first. */
  const look = $derived(step ? lookView(step, node, around?.definition ?? null, i18n.t, i18n.locale) : null);
  const judged = $derived(step ? judgeHostView(step, i18n.t) : null);
  const judgedSaid = $derived(step ? judgeHostSaid(step) : new Set<string>());
  const prefer = $derived(step ? pickPrefer(step, i18n.t) : null);
  const chooser = $derived(step ? hostChooser(step, node, around, i18n.t) : null);
  type StepFact = { key: string; label: string; value: string; low?: boolean; note?: string };
  const stepFacts = $derived.by((): StepFact[] => {
    const words = copy.runView.rows;
    const shown: StepFact[] = [];
    if (last) {
      const time = formatFlowClock(last.at, i18n.locale);
      shown.push({ key: "attempt", label: words.lastAttempt, value: last.elapsedMs === null ? fmt(words.startedAt, { time }) : fmt(words.lastAttemptTook, { time, took: formatElapsed(last.elapsedMs, copy.elapsed) }) });
    }
    if (result?.ended) {
      // ⚠ WHAT A STOP LEFT IS NOT AN ERROR OF THE COMMAND: its code says so beside itself, and -1, which is none, is not shown.
      const byStop = step !== null && stoppedExit(step, node?.config, result.exitCode);
      const code = result.exitCode < 0 && (result.timedOut || byStop) ? [] : [String(result.exitCode)];
      const said = [...code, ...(result.timedOut ? [words.overTime] : [])];
      if (said.length > 0) shown.push({ key: "exit", label: step !== null && waitsToLookAgain(step) ? words.lastExitCode : words.exitCode, value: said.join(", "), ...(byStop && !result.timedOut ? { note: words.byStop } : {}) });
    }
    const taken = picked?.facts ?? [];
    // A step with its session's buttons names the host there; a pick names the one it took.
    if (host && !session && !taken.some((fact) => fact.key === "host")) shown.push({ key: "host", label: words.host, value: host });
    const chosenBy: StepFact[] = chooser === null ? [] : [{ key: "chooser", label: copy.runView.prefer.by, value: chooser }];
    return [...shown, ...taken, ...chosenBy, ...(step?.nodeType === "issue.find" ? repositoryFacts(step.output, copy) : [])];
  });

  /** What a notify step sent, kept whole in the output: shown folded, as plain text, below the rows. */
  const sentBody = $derived(step?.nodeType === "notify" && typeof step.output?.message === "string" && step.output.message !== "" ? { text: step.output.message, cut: step.output.truncated === true } : null);

  /** Said as a sentence above (`acceptedText`), not as a row. */
  const SAID: ReadonlySet<string> = new Set(ACCEPTED_KEYS);

  /** Keys not listed: the engine's own (`engineOutputKey`), hidden for the node type, or said as sentences above (`claimLines`, `acceptedText`). */
  function omitted(nodeType: string): (key: string) => boolean {
    const hidden = hiddenOutputKeys(nodeType);
    const said = saidKeys(nodeType);
    const elsewhere = saidElsewhere(nodeType, step?.output ?? null);
    return (key) => engineOutputKey(nodeType, key) || hidden.includes(key) || said.has(key) || elsewhere.has(key) || SAID.has(key) || picked?.said.has(key) === true || look?.said.has(key) === true || judgedSaid.has(key) || (prefer !== null && key === "prefer") || (nodeType === "notify" && sentBody !== null && (key === "message" || key === "truncated"));
  }

  // A step a dry run held back shows what it would have sent in its own rows, not as raw output.
  const wouldSend = $derived(step ? wouldSendOf(step.output) : null);
  const sendRows = $derived(wouldSend ? wouldSendRows(wouldSend, copy, i18n.locale) : []);
  const sendCut = $derived(wouldSend ? wouldSendCut(wouldSend, copy) : null);
  const held = $derived(wouldSend ? heldBackWords(wouldSend, copy) : null);
  const savedForNow = $derived(step && run ? temporaryWords(step.output, run, copy) : null);
  /** A held-back request, change or notice shows only what `shownHeldBackKey` keeps; a held-back save shows its read as a read's. */
  const shownRow = (key: string): boolean => {
    if (!step) return true;
    if (wouldSend && !shownHeldBackKey(key, wouldSend.kind)) return false;
    return wouldSend && wouldSend.kind !== "save" ? true : shownOutputKey(step.nodeType, key);
  };
  /** An approval's facts, waiting or answered, drawn as the approval card draws them; the raw `facts` row is left out. */
  const facts = $derived(step?.nodeType === "approval" ? factsOf(step.output?.facts) : []);
  /** An issue step's issue and the comment it posted, said as links: the raw `key`, `url` and `comment` rows are left out. */
  const issueLink = $derived(issueLinkOf(step?.output));
  const commentUrl = $derived(commentUrlOf(step?.output));
  /** Why a question went to a person, when the step handed one over: said as a sentence, so its raw `held` row is left out. */
  const heldWords = $derived(step ? decisionHeldText(step.output ?? null, copy) : null);
  const linked = (key: string): boolean => (issueLink !== null && (key === "key" || key === "url")) || (commentUrl !== null && key === "comment") || (heldWords !== null && key === "held");
  const rows = $derived(outputRows(step?.output ?? null, omitted(step?.nodeType ?? "")).filter((row) => shownRow(row.key) && !linked(row.key) && !(row.key === "facts" && facts.length > 0)));
  /** Its line says the time of day. The date is said for a step of another day than the run's, and where there is nothing else to say. */
  const startSaid = $derived(step !== null && step.startedAt !== null && ((since !== null && !sameFlowDay(since, rowStart(step), i18n.locale)) || (rows.length === 0 && stepFacts.length === 0 && !session && !step.message && !step.code)));
  const conversations = $derived(step ? conversationsOf(step) : { newest: null, others: new Set<number>() });
  const conversationGoesOn = $derived(step !== null && (step.status === "running" || step.status === "waiting" || (runGoesOn && step.nodeType !== "host.exec" && step.nodeType !== "agent.run")));
  /** What an `agent.run` waits for, how long Claude has worked, or that it is being stopped. */
  const claude = $derived(step ? agentRunLines(step, node?.config, host, now, copy, i18n.locale, run?.status) : []);
  /** What a detached command does on its host, that it is being stopped, or that it is gone after a stop nobody could confirm. */
  const command = $derived(step ? commandJobLine(step, node?.config, host, now, copy, i18n.locale) : null);
  const inLine = $derived(step ? commandInLine(step, node?.config, host, copy) : null);
  const taskOutcome = $derived(step ? stepOutcomeText(step, node, copy, i18n.locale) : null);
  const accepted = $derived(acceptedText(step?.output ?? null, copy.runView, copy.settings.allowBypass));
  /** A session check's verdicts, one sentence per rule; the rule's own words come from the node. */
  const verdicts = $derived(step?.nodeType === "session.check" ? checkLines(node?.config ?? {}, step.output ?? null, copy) : []);
  /** What an issue step did besides its issue, in a sentence: what it passed over (the keys are in the output below), an assignee cleared. */
  const passedOver = $derived(issueStepSentence(step?.output ?? null, copy, formatDateTime));
  const found = $derived(step ? issueResult(step.nodeType, step.output, copy) : null);
  /** What `issue.get` saved to the host, in a sentence; the folder is the run's, the names are in the output below. */
  const savedWords = $derived.by(() => {
    const saved = savedOf(step?.output ?? null);
    return saved ? savedSentence(saved, copy) : null;
  });
  /** What a notify step with a key did: held back, or sent after holding some. */
  const holdWords = $derived(step ? noticeHoldSentence(step.nodeType, step.output ?? null, copy.runView, (iso) => formatFlowDateTime(iso, i18n.locale)) : null);
  /** The step whose conversation it goes on with: above what Claude did, since that is where it began. */
  const resumed = $derived(resumedText(node, titleOf, copy));
  const waitingWords = $derived(copy.runView.waitingFor as Record<string, string>);
  const waitingFor = $derived(step ? stepWaitingFor(step) : null);
  /** The turn is over and the step waits for what the CLI left running, or the host never said what was. */
  const background = $derived(step ? backgroundWaitText(step, node, copy) : null);
  /** A command that is run again until it is ready: how often it was, when it is next, until when; and that its host is away. */
  const pending = $derived(step ? pendingParts(step, now, copy, i18n.locale).join("\u00a0· ") : "");
  const away = $derived(step ? pendingAway(step, copy) : null);
  /** A wait that went the person's way: what the person did, or that it is not known. */
  const intervention = $derived(stepIntervention(step, i18n.t.humanInput));
  const answered = $derived(stepAnswer(step, i18n.t.humanInput.answered, (at) => formatFlowDateTime(at, i18n.locale)));
</script>

<!-- A host folder inside a sentence: its direction isolated, so a path in another script cannot reorder the words around it. -->
{#snippet withFolder(sentence: FolderSentence)}{sentence.before}{#if sentence.folder !== null}<bdi dir="ltr" class="font-mono" data-testid="workflow-step-folder">{sentence.folder}</bdi>{/if}{sentence.after}{/snippet}

<section class="grid min-w-0 gap-3 text-xs" data-testid="workflow-step-detail" data-node-id={node?.id ?? step?.nodeId ?? ""}>
  {#if step}
      {#if (step.message || step.code) && confirmedSince(step, host, copy, i18n.locale) === null && !goesOnAfterLost(step) && (refused || !tellsEarlierAttempt(step))}
        <!-- `wrap-anywhere`: the sentence may name a folder, one long word that `break-words` lets widen the panel past a phone's screen. -->
        <p class={["text-ui wrap-anywhere", step.status === "failed" || step.status === "needs-attention" ? "text-status-danger" : ""]} data-testid="workflow-step-message">
          {#if refused}{@render withFolder(refused)}{:else}{failureText}{#if failure.detail}<span class="text-muted-foreground ms-1.5 font-mono text-2xs select-text">{failure.detail}</span>{/if}{/if}
        </p>
      {/if}
      <div class="text-muted-foreground grid min-w-0 gap-0.5 not-has-[*]:hidden">
        {#if carried}<p data-testid="workflow-step-carried">{carried}</p>{/if}
        {#if resumed}<p class="break-words" data-testid="workflow-step-resumed">{resumed}</p>{/if}
        {#if startSaid}<p data-testid="workflow-step-started">{fmt(copy.runView.started, { time: formatFlowDateTime(rowStart(step), i18n.locale) })}</p>{/if}
        {#if away}<p class="text-foreground break-words" data-testid="workflow-step-pending-away">{away}</p>{/if}
        {#if pending}<p class="text-foreground break-words tabular-nums" data-testid="workflow-step-pending">{pending}</p>{/if}
        {#if background}<p class="break-words" data-testid="workflow-step-background">{background}</p>{:else if waitingFor && !waitingSaidAbove && claude.length === 0 && command === null && !waitsToLookAgain(step)}<p data-testid="workflow-step-waiting">{inLine ?? (waitingFor === "pick" ? pickWaitText(step, copy) : null) ?? waitingWords[waitingFor] ?? waitingFor}</p>{/if}
        {#if noHost}<p class="text-foreground break-words" data-testid="workflow-step-no-host">{noHost}</p>{/if}
        {#if taskOutcome}<p class="text-foreground break-words" data-testid="workflow-step-task-outcome">{taskOutcome}</p>{/if}
        {#if heldWords}<p class="text-foreground break-words" data-testid="workflow-step-held">{heldWords}</p>{/if}
        {#if holdWords}<p class="text-foreground break-words" data-testid="workflow-step-notice-hold">{holdWords}</p>{/if}
        {#if held}<p class="text-foreground break-words" data-testid="workflow-step-not-sent">{held.sentence}</p>{/if}
        {#if savedForNow}<p class="text-muted-foreground break-words" data-testid="workflow-step-temporary-files">{savedForNow}</p>{/if}
        {#if intervention}<p class="break-words" data-testid="workflow-step-intervention">{intervention}</p>{/if}
        {#if answered}<p class="break-words" data-testid="workflow-step-answered">{answered}</p>{/if}
        {#if step.decision}<p class="break-words" data-testid="workflow-step-decision" data-via={step.decision.via?.kind ?? "person"}>{decisionText(step.decision, copy.runView, step.output, i18n.locale, copy.approval)}</p>{/if}
        {#if granted}<p class="break-words" data-testid="workflow-step-granted">{grantedText(granted, copy.approval)}</p>{/if}
        {#if timed?.reminded}<p class="break-words" data-testid="workflow-step-reminded">{timed.reminded}</p>{/if}
        {#if timed?.timedOut}<p class="break-words" data-testid="workflow-step-timed-out">{timed.timedOut}</p>{/if}
        <!-- `wrap-anywhere`, not `break-words`: an issue key or a trusted folder is one long word, and only this lets the grid narrow below it. -->
        {#each accepted as sentence, index (index)}<p class="wrap-anywhere" data-testid="workflow-step-accepted">{@render withFolder(sentence)}</p>{/each}
        {#each claimed as line, index (index)}<p class="wrap-anywhere" data-testid="workflow-step-claim">{line}</p>{/each}
        {#each stopped as line, index (index)}<p class="wrap-anywhere" data-testid="workflow-step-stopped">{line}</p>{/each}
        {#each claude as line, index (index)}<p class="text-foreground wrap-anywhere" data-testid="workflow-step-agent-run">{line}</p>{/each}
        {#if command}<p class="text-foreground wrap-anywhere tabular-nums" data-testid="workflow-step-command-job">{command}</p>{/if}
        {#each lost as line, index (index)}<p class="break-words" data-testid="workflow-step-lost">{line}</p>{/each}
      </div>
      {#if hookNote}
        <!-- Quiet on purpose: the step ran as it would have; this says why it may have taken longer. -->
        <div class="text-muted-foreground grid min-w-0 gap-1 text-xs" data-testid="workflow-step-hook-note">
          <p class="break-words">{hookNote.text}</p>
          {#if hookNote.hostHref}
            <p class="wrap-anywhere">{copy.runView.hookNote.run}
              <a class="ms-1 underline underline-offset-2 pointer-coarse:inline-flex pointer-coarse:min-h-11 pointer-coarse:items-center" href={hookNote.hostHref} data-testid="workflow-step-hook-host">{copy.runView.hookNote.host}</a></p>
          {/if}
        </div>
      {/if}
      {#if stepFacts.length > 0}
        <dl class="flex min-w-0 flex-wrap gap-x-4 gap-y-0.5 tabular-nums" data-testid="workflow-step-result">
          {#each stepFacts as fact (fact.key)}
            <div class="flex min-w-0 gap-1.5" data-key={fact.key}><dt class="text-muted-foreground shrink-0">{fact.label}</dt><dd class="min-w-0 wrap-anywhere"><bdi class={[fact.low && "text-status-danger"]}>{fact.value}</bdi>{#if fact.note}<span class="text-muted-foreground">, {fact.note}</span>{/if}</dd></div>
          {/each}
        </dl>
      {/if}
      {#if issueLink || commentUrl}
        <!-- Words and links, not the tracker's fields: the issue by its key, the comment by what a person does with it. -->
        <ul class="grid min-w-0 gap-1 text-xs" data-testid="workflow-step-links">
          {#if issueLink}
            <li class="flex min-w-0 items-center gap-2">
              <span class="text-muted-foreground shrink-0">{copy.runView.end.issue}</span>
              <a class="inline-flex min-w-0 items-center gap-1 underline-offset-4 hover:underline pointer-coarse:min-h-11" href={issueLink.url} target="_blank" rel="noopener noreferrer" data-testid="workflow-step-issue-link"><span class="min-w-0 wrap-anywhere">{issueLink.key}</span><ExternalLinkIcon class="size-3.5 shrink-0" aria-hidden="true" /></a>
            </li>
          {/if}
          {#if commentUrl}
            <li class="flex min-w-0 items-center">
              <a class="inline-flex min-w-0 items-center gap-1 underline-offset-4 hover:underline pointer-coarse:min-h-11" href={commentUrl} target="_blank" rel="noopener noreferrer" data-testid="workflow-step-comment-link">{copy.runView.end.comment}<ExternalLinkIcon class="size-3.5 shrink-0" aria-hidden="true" /></a>
            </li>
          {/if}
        </ul>
      {/if}
      <RunStepActions {offer} {session} {run} {skippable} {busy} {onAct} />
      {#if look && (look.lead || look.title)}<LookHosts view={look} stepId={step.id} />{/if}
      {#if judged}<JudgeHost view={judged} />{/if}
      {#if passed.length > 0}
        <section class="grid min-w-0 gap-0.5 text-xs" data-testid="workflow-pick-ais">
          <p class="text-muted-foreground">{copy.runView.pick.aiPassed}</p>
          <ul class="grid min-w-0 gap-0.5">
            {#each passed as one, index (index)}<li class="flex min-w-0 flex-wrap gap-x-2"><bdi class="min-w-0 font-medium wrap-anywhere">{one.name}</bdi><span class="min-w-0 break-words">{one.why}</span></li>{/each}
          </ul>
        </section>
      {/if}
      {#if prefer}<PickPrefer view={prefer} />{/if}
      {#if notTaken}<PickHosts view={notTaken} stepId={step.id} />{/if}
      {#if step.nodeType === "agent.judge"}<JudgeAttempts {step} config={node?.config} />{/if}
      {#if step.nodeType === "agent.run"}
        <AgentRunResult {step} />
        <StepCosts {step} />
        {#if askOutput}<AgentRunLive {step} ask={askOutput} />{/if}
      {/if}
      {#if found}
        <div class="grid min-w-0 gap-2 wrap-anywhere" data-testid="workflow-issue-result">
          <p class="font-medium">{found.summary}</p>
          {#each found.comments as comment, index (index)}
            <div class="min-w-0 rounded-md border p-2" data-testid="workflow-new-comment">
              <p class="text-muted-foreground text-xs"><bdi>{comment.author}</bdi> {comment.createdAt ? formatDateTime(comment.createdAt) : ""}</p>
              <p class="whitespace-pre-wrap" dir="auto">{comment.body}</p>
              {#if comment.cut}<p class="text-muted-foreground text-xs">{copy.issueEditor.cut}</p>{/if}
            </div>
          {/each}
        </div>
      {/if}
      {#if step.nodeType === "issue.find"}<IssueProjectsResult output={step.output} />{/if}
      {#if passedOver}<p class="text-muted-foreground text-xs break-words" data-testid="workflow-step-skipped">{passedOver}</p>{/if}
      {#if savedWords}<p class="text-muted-foreground text-xs break-words" data-testid="workflow-step-saved">{savedWords}</p>{/if}
      {#if wouldSend}
        <!-- Wrapped at word boundaries: a body or a comment is read, not scanned as a line. -->
        <div class="grid min-w-0 gap-1" data-testid="workflow-step-would-send" data-kind={wouldSend.kind}>
          <p class="text-muted-foreground text-xs font-medium uppercase">{held?.heading}</p>
          <dl class="grid min-w-0 gap-1 text-xs">
            {#each sendRows as row (row.key)}
              {#if row.block}
                <div class="grid min-w-0 gap-0.5" data-testid="workflow-step-would-send-row" data-key={row.key}>
                  <dt class="text-muted-foreground">{row.label}</dt>
                  <dd class="min-w-0"><pre class="bg-muted max-h-60 overflow-auto rounded-sm p-2 font-mono text-2xs break-words whitespace-pre-wrap select-text">{row.text}</pre></dd>
                </div>
              {:else}
                <div class="flex min-w-0 gap-2" data-testid="workflow-step-would-send-row" data-key={row.key}>
                  <dt class="text-muted-foreground shrink-0">{row.label}</dt>
                  <dd class="min-w-0 break-words select-text">{row.text}</dd>
                </div>
              {/if}
            {/each}
          </dl>
          {#if sendCut}<p class="text-muted-foreground text-xs" data-testid="workflow-step-would-send-cut">{sendCut}</p>{/if}
        </div>
      {/if}
      {#if verdicts.length > 0}
        <div class="grid min-w-0 gap-1">
          <p class="text-muted-foreground text-xs font-medium uppercase">{copy.check.title}</p>
          <ul class="grid min-w-0 gap-1 text-xs" data-testid="workflow-check-verdicts">
            {#each verdicts as line (line.id)}
              <li class="flex min-w-0 items-start gap-1.5" data-testid="workflow-check-verdict" data-rule-id={line.id} data-passed={line.passed}>
                {#if line.passed}
                  <CircleCheckIcon class="text-status-success mt-px size-3.5 shrink-0" aria-label={copy.check.passed} />
                {:else}
                  <CircleXIcon class="text-status-danger mt-px size-3.5 shrink-0" aria-label={copy.check.notPassed} />
                {/if}
                <span class="text-muted-foreground shrink-0 font-mono">{line.id}</span>
                <span class="min-w-0 break-words">{line.text}</span>
              </li>
            {/each}
          </ul>
        </div>
      {/if}
      {#if facts.length > 0}
        <div class="grid min-w-0 gap-1" data-testid="workflow-step-facts">
          <p class="text-muted-foreground text-xs font-medium uppercase">{copy.approval.facts}</p>
          <ApprovalFacts {facts} />
        </div>
      {/if}
      {#if sentBody}
        <details class="grid min-w-0 gap-2 text-xs" data-testid="workflow-step-sent-body">
          <summary class="text-muted-foreground min-h-8 cursor-pointer text-xs font-medium">{copy.runView.sentBody}</summary>
          <!-- Plain text, never markdown or HTML: the body can hold what an issue or a command printed. -->
          <pre class="bg-muted max-h-60 overflow-auto rounded-sm p-2 font-mono text-2xs whitespace-pre-wrap wrap-anywhere select-text" data-testid="workflow-step-sent-body-text">{sentBody.text}</pre>
          {#if sentBody.cut}<p class="text-muted-foreground" data-testid="workflow-step-sent-body-cut">{fmt(copy.runView.sentBodyCut, { kept: NOTIFY_BODY_KEPT.toLocaleString(i18n.locale) })}</p>{/if}
        </details>
      {/if}
      {#if askConversation && conversations.newest}
        {@const place = conversations.newest}
        {#key place.path}<StepConversation stepId={step.id} attempt={place.current ? null : place.attempt} number={place.current ? null : place.attempt} goesOn={conversationGoesOn} ask={askConversation} />{/key}
      {/if}
      <StepStreams {step} {result} ask={askOutput} />
      <ExecAttempts {step} others={conversations.others} {askConversation} />
      {#if step.nodeType !== "agent.run"}<StepCosts {step} />{/if}
      {#if rows.length > 0}
        <div class="grid min-w-0 gap-1">
          <p class={["text-muted-foreground font-medium", !result && step.nodeType !== "agent.run" && "uppercase"]}>{result || step.nodeType === "agent.run" ? copy.runView.rows.other : copy.runView.output}</p>
          <dl class="grid min-w-0 gap-1 text-xs" data-testid="workflow-step-output">
            {#each rows as row (row.key)}
              {#if row.whole}
                <div class="grid min-w-0 gap-0.5" data-pdmux-output-whole={row.key}>
                  <dt class="text-muted-foreground wrap-anywhere" title={row.key}>{outputName(row.key, copy)}</dt>
                  <!-- Left to right and isolated: a path's own letters never reorder what is around it. -->
                  <dd dir="ltr" class="min-w-0 font-mono break-all">{row.text}</dd>
                </div>
              {:else if row.block}
                <div class="grid min-w-0 gap-0.5">
                  <dt class="text-muted-foreground wrap-anywhere" title={row.key}>{outputName(row.key, copy)}</dt>
                  <!-- `min-w-0` and `wrap-anywhere`: a line with no space in it (a JSON value, a path) wraps inside its box instead of widening the card past a phone's screen. -->
                  <dd class="min-w-0"><pre class="bg-muted max-h-40 overflow-auto rounded-sm p-2 font-mono text-2xs whitespace-pre-wrap wrap-anywhere" data-testid="workflow-step-output-block">{row.text}</pre></dd>
                </div>
              {:else}
                <div class="flex min-w-0 gap-2">
                  <dt class="text-muted-foreground max-w-1/2 shrink-0 wrap-anywhere" title={row.key}>{outputName(row.key, copy)}</dt>
                  <dd class="min-w-0 wrap-anywhere font-mono">{row.text}</dd>
                </div>
              {/if}
            {/each}
          </dl>
        </div>
      {/if}
  {/if}
</section>
