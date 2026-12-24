<script lang="ts">
  /**
   * One run: its graph with each node's step, the questions it waits on, its timeline,
   * and a way to stop it.
   *
   * The graph is the editor's own canvas, read-only, coloured by `statuses` — and never
   * by colour alone: every reached node says its status in words and its time.
   *
   * ONE STEP'S DETAIL IS OPEN AT A TIME, UNDER ITS OWN LINE OF THE TIMELINE (`openStep`, a step's id,
   * so each pass of a repeat group opens its own). What goes on now stands above the timeline and no
   * press changes it. A press on the graph opens that node's newest line; a node the run has not
   * reached has none, and what can be done about it opens under the graph instead (`ahead`). A run
   * that failed or was handed over opens with the line of the step that stopped it.
   *
   * WHAT A PERSON READS DOES NOT MOVE UNDER THEM: not when a line opens or closes, nor when the run
   * is read again (`keep-place.ts`).
   *
   * A PERSON CHANGES WHAT IS STILL AHEAD. Owner or fleet administrator, on a step the run
   * has not taken: edit its settings (the editor's own sheet), take it out, or put a manual
   * step before or after it; pause and resume; try again or skip the step that stopped the
   * run. Every request names the revision this page read, and a refusal because the run
   * moved on reads it again. The graph and the timeline mark what a person changed.
   *
   * A HAND-OVER SAYS WHAT A PERSON TAKES ON. A run a hand-over ended shows the author's message,
   * the steps that led there and the session the work was on. It is not tried again or skipped
   * in place; it is continued from a step.
   *
   * THE CLEAN-UP IS ITS OWN GROUP. A run that failed or was cancelled may run its clean-up
   * graph after it ended; the run's status stays as it ended, and the clean-up's steps and
   * outcome are listed under the timeline, apart from the run's own. A person may stop one
   * that runs. After one ran, a step is not tried again in place: continuing is the way on.
   *
   * LIVE WITHOUT POLLING. The shell's fleet stream says `workflows.changed` whenever a run
   * of this organization moves; the page then re-reads this run over REST (the stream
   * carries no detail, docs/WORKFLOWS.md §8). A clock ticks only to advance the elapsed
   * times of steps still under way.
   */
  import { onDestroy, onMount, tick, untrack } from "svelte";
  import { goto } from "$app/navigation";
  import { MediaQuery } from "svelte/reactivity";
  import { SHELL_STACK_MAX_WIDTH } from "@pdmux/core";
  import { toast } from "svelte-sonner";
  import CirclePauseIcon from "@lucide/svelte/icons/circle-pause";
  import ExternalLinkIcon from "@lucide/svelte/icons/external-link";
  import ChevronLeftIcon from "@lucide/svelte/icons/chevron-left";
  import Maximize2Icon from "@lucide/svelte/icons/maximize-2";
  import Minimize2Icon from "@lucide/svelte/icons/minimize-2";
  import CircleStopIcon from "@lucide/svelte/icons/circle-stop";
  import PauseIcon from "@lucide/svelte/icons/pause";
  import PlayIcon from "@lucide/svelte/icons/play";
  import ArrowDownToLineIcon from "@lucide/svelte/icons/arrow-down-to-line";
  import HandHelpingIcon from "@lucide/svelte/icons/hand-helping";
  import type { WorkflowDefinition } from "@pdmux/core";
  import * as Alert from "#lib/components/ui/alert/index.js";
  import ListToggle from "#lib/workflows/components/list-toggle.svelte";
  import WorkflowListColumn from "#lib/workflows/components/workflow-list-column.svelte";
  import { Button } from "#lib/components/ui/button/index.js";
  import { Checkbox } from "#lib/components/ui/checkbox/index.js";
  import { Label } from "#lib/components/ui/label/index.js";
  import ConfirmDialog from "#lib/dashboard/components/confirm-dialog.svelte";
  import { useShellState } from "#lib/dashboard/shell-state.svelte.js";
  import { fmt, getI18n } from "#lib/i18n/index.js";
  import { formatFlowDateTime } from "#lib/workflows/time.js";
  import { errorCode } from "#lib/dashboard/api.js";
  import { workflowsApi } from "#lib/workflows/api.js";
  import { followAis } from "#lib/ais/follow-ais.svelte.js";
  import { WorkflowEditor } from "#lib/workflows/editor-state.svelte.js";
  import NodePanel from "#lib/workflows/components/node-panel.svelte";
  import { edgeConditionLabel, nodeTitle } from "#lib/workflows/node-form.js";
  import { givenByHand } from "#lib/workflows/node-run-view.js";
  import { changedNodes, editableNodes, editedStep, interruptNotices, recoverableStep } from "#lib/workflows/run-changes.js";
  import type { NodeRunMark } from "#lib/workflows/canvas-model.js";
  import ApprovalCard from "#lib/workflows/components/approval-card.svelte";
  import RunAhead from "#lib/workflows/components/run-ahead.svelte";
  import RunCosts from "#lib/workflows/components/run-costs.svelte";
  import RunGroupWait from "#lib/workflows/components/run-group-wait.svelte";
  import RunQueueReason from "#lib/workflows/components/run-queue-reason.svelte";
  import RunKindWord from "#lib/workflows/components/run-kind-word.svelte";
  import RunNow from "#lib/workflows/components/run-now.svelte";
  import RunStatus from "#lib/workflows/components/run-status.svelte";
  import { resultLinks, stopStep } from "#lib/workflows/run-end.js";
  import RunIssue from "#lib/workflows/components/run-issue.svelte";
  import RunStepActions from "#lib/workflows/components/run-step-actions.svelte";
  import RunStepDetail from "#lib/workflows/components/run-step-detail.svelte";
  import RunStoppedLease from "#lib/workflows/components/run-stopped-lease.svelte";
  import RunTypedSince from "#lib/workflows/components/run-typed-since.svelte";
  import RunTimeline from "#lib/workflows/components/run-timeline.svelte";
  import SessionActions from "#lib/workflows/components/session-actions.svelte";
  import WorkflowCanvas from "#lib/workflows/components/workflow-canvas.svelte";
  import { takenDefaults } from "#lib/workflows/defaults.js";
  import { indexIssues } from "#lib/workflows/graph.js";
  import { shownInputs } from "#lib/workflows/empty-input.js";
  import { BetweenSteps } from "#lib/workflows/between-steps.svelte.js";
  import { bringIntoSight, holdClock, holdRun, keepPlace, SLACK } from "#lib/workflows/keep-place.js";
  import { approvalOfStep, cleanupTone, heldQuestionOf, currentSteps, formatElapsed, handoffOf, isRunActive, latestSteps, nodeStates, repeatPassOf, runElapsedMs, sessionOfNode, splitCleanupSteps, stepShownStatus, TIMELINE_LIMIT, waitsByItself } from "#lib/workflows/run-model.js";
  import { linesBack, newestRow, NO_OFFER, openingRow, pressRow, stepOffer, stepsNow, type StepAct, type StepOffer } from "#lib/workflows/run-rows.js";
  import { continueOffer, continueRefusalText, continueSummary } from "#lib/workflows/run-continue.js";
  import { continueFailureWords, typedInRefusal, type ContinueFailure } from "#lib/workflows/continue-failure.js";
  import type { WorkflowRunDetail, WorkflowStepView, WorkflowTypedSinceEnd } from "#lib/workflows/types.js";
  import { runInTheWay } from "#lib/workflows/run-in-the-way.js";
  import RunSkipWays from "#lib/workflows/components/run-skip-ways.svelte";
  import { aboutTheWay, skipQuestion, type SkipQuestion } from "#lib/workflows/run-skip.js";
  import { waitsToLookAgain } from "#lib/workflows/step-pending.js";
  import { heldRunNote, pauseAtEnd } from "#lib/workflows/self-pause.js";
  import { workflowError, workflowErrorWords } from "#lib/workflows/wording.js";
  import { failureWords } from "#lib/workflows/error-words.js";
  import { subjectHref } from "#lib/workflows/queue-text.js";
  import { runAccess } from "#lib/workflows/share-access.js";
  import type { PageData } from "./$types";

  let { data }: { data: PageData } = $props();
  const i18n = getI18n();
  const copy = $derived(i18n.t.workflows);
  const shell = useShellState();
  /** The shell's phone layout: one column, and the node panel docks under the page. */
  const phone = new MediaQuery(`max-width: ${SHELL_STACK_MAX_WIDTH - 1}px`, untrack(() => data.phoneHint));

  /** The graph card widened to the page (its 「enlarge」 button); not kept across visits. */
  let graphWide = $state(false);
  /**
   * ⚠ THE FIRST VIEW IS THE WHOLE GRAPH WHEN IT FITS, ELSE THE MAIN PATH FROM THE TOP-LEFT, AND THEN THE
   * STEP THE RUN IS ON, OR THE ONE THAT FAILED IT, IS BROUGHT WHOLE INTO THE CARD BY THE SMALLEST PAN. A step
   * that waits for an answer must not be cut at the card's edge (2026-12-14, 19px); and the step a
   * hand-over ended on, far to the right, is NOT panned to on open, which cut the main path off at the left. A
   * line a person opens is revealed, a closed one is not. The card keeps its own opening view when it is widened (it is rebuilt).
   */
  let revealKey = $state(0);
  let panTo = $state<string | null>(null);
  function pan(nodeId: string): void {
    panTo = nodeId;
    revealKey++;
  }
  // With nothing opened by a person, the graph follows the run, over the gap between two steps too.
  let onSeen: string | null | undefined;
  $effect(() => {
    const on = current[0]?.nodeId ?? null;
    untrack(() => {
      if (on !== null && onSeen !== undefined && on !== onSeen && openStep === null && ahead === null) pan(on);
      onSeen = on ?? onSeen ?? null;
    });
  });
  $effect(() => {
    void graphWide;
    untrack(() => {
      panTo = null;
      revealKey++;
    });
  });
  const revealTarget = $derived.by(() => panTo ?? current[0]?.nodeId ?? (run.status === "failed" ? (stop?.nodeId ?? null) : null));
  let run = $state<WorkflowRunDetail>(untrack(() => data.run));
  const heldNote = $derived(heldRunNote(run, copy));
  $effect(() => {
    const loaded = data.run;
    untrack(() => {
      if (loaded.id !== run.id) {
        run = loaded;
        openStep = openingRow(loaded);
        ahead = null;
        panTo = null;
        focusNode = null;
        lineLimit = TIMELINE_LIMIT;
        scroller?.style.removeProperty(SLACK);
      }
    });
  });
  // The run's own definition once a person changed it, else the version it started from.
  const definition = $derived<WorkflowDefinition | null>(run.definition ?? data.definition);
  const noIssues = indexIssues([]);
  let now = $state(Date.now());
  let stale = $state(false);
  /** The step whose line is open. */
  let openStep = $state<string | null>(untrack(() => openingRow(data.run)));
  /** The node a person picked that the run has not reached: it has no line, so its panel opens under the graph. */
  let ahead = $state<string | null>(null);
  /** How many lines the timeline draws: more once a person has opened an older one, so closing it takes nothing away. */
  let lineLimit = $state(TIMELINE_LIMIT);
  let scroller = $state<HTMLElement | null>(null);
  /**
   * The node a button was pressed for. ⚠ THE DIALOGS ASK ABOUT THIS ONE, whatever is opened or closed after, and
   * however the run moves while they are open.
   */
  let focusNode = $state<string | null>(null);
  let cancelOpen = $state(false);
  // The cancel's choice, preset from the workflow's `onCancel` each time the confirmation opens.
  let interruptOnCancel = $state(false);
  const holdsSessions = $derived(definition?.nodes.some((node) => node.type === "session.pick") ?? false);
  function askCancel(): void {
    interruptOnCancel = definition?.onCancel === "interrupt";
    cancelOpen = true;
  }
  let deleteOpen = $state(false);
  let continueOpen = $state(false);
  /** Why the continue was refused, said in its dialog above the buttons; gone when the dialog closes. */
  let continueFailure = $state<ContinueFailure | null>(null);
  $effect(() => {
    if (!continueOpen) continueFailure = null;
  });
  let skipOpen = $state(false);
  /**
   * The ways on past the step, as the open skip dialog asks about them, and the row chosen. ⚠ THE WAYS STAY AS THEY WERE
   * READ while a person chooses: a row that moved under the finger would be another branch. The API refuses one that is gone.
   */
  let skipWaysAsked = $state.raw<SkipQuestion | null>(null);
  let skipChosen = $state<number | null>(null);
  let skipRefused = $state<string | null>(null);
  let retryOpen = $state(false);
  /** Kept above the buttons of the retry or skip sheet until the next attempt. */
  let recoveryRefused = $state.raw<(ReturnType<typeof workflowErrorWords> & { runId: string | null }) | null>(null);
  /**
   * What a person typed into the run's sessions, as the open retry, skip or continue dialog says it. ⚠ The request
   * names this, not what a later read brought: the person answers for what they read.
   */
  let typedSince = $state.raw<WorkflowTypedSinceEnd[]>([]);
  let typedAgain = $state(false);
  let stopCleanupOpen = $state(false);
  let sheetOpen = $state(false);
  let editing = $state<{ editor: WorkflowEditor; nodeId: string } | null>(null);
  let busy = $state(false);

  const runFailure = $derived(failureWords(run, copy.runView.noReason, {}, copy.runView.codes));
  const active = $derived(isRunActive(run.status));
  /** What a run that succeeded produced: its pull requests, its issue and the comment it left, as links. */
  const results = $derived(resultLinks(run));
  const cleanupStatus = $derived(run.cleanup?.status ?? "none");
  const split = $derived(splitCleanupSteps(run.steps));
  const cleanupShown = $derived(cleanupStatus !== "none" || split.cleanup.length > 0);
  const current = $derived(currentSteps(run.steps));
  /**
   * ⚠ AN ENDED RUN OPENS ON WHY IT ENDED. A failed or handed-over run opens the line of the step that stopped it (the
   * inner step of a repeat group), never of the clean-up that ran after it. The run's data decides (`stopStep`), not a node's name.
   */
  const stop = $derived(active ? null : stopStep(run));
  const latest = $derived(latestSteps(run.steps));
  const stopSaid = $derived(stop && (stop.message || stop.code) ? failureWords(stop, copy.runView.noReason, copy.runView.cleanup.codes, copy.runView.codes).text : null);
  const runSaid = $derived((run.message || run.code) && !active ? runFailure.text : null);
  /** Why the run ended, above everything: its own sentence, or the one of the step that stopped it. */
  const endSaid = $derived(runSaid !== null ? runFailure : run.status === "failed" && stopSaid !== null ? { text: stopSaid, detail: null } : null);
  /** The sentences said whole at the top, which the timeline's rows then say short. */
  const saidAbove = $derived([runSaid, stopSaid].filter((text): text is string => text !== null));
  const focusDef = $derived(focusNode ? (definition?.nodes.find((node) => node.id === focusNode) ?? null) : null);
  const focusSession = $derived(definition && focusNode ? sessionOfNode(definition, run.steps, focusNode) : null);
  const waiting = $derived(run.steps.flatMap((step) => approvalOfStep(step, run) ?? []));
  // A question the AI handed to a person: it waits for an answer in the session, worded as an approval wait is.
  const heldQuestions = $derived(active ? [...latest.values()].flatMap((step) => (heldQuestionOf(step) ? [{ step, session: definition ? sessionOfNode(definition, run.steps, step.nodeId) : null }] : [])) : []);
  const changed = $derived(changedNodes(run.changes ?? []));
  // The default branches this run took: the canvas draws them, dotted, beside the drawn lines.
  const taken = $derived(definition ? takenDefaults(definition, run.steps) : []);
  // Sessions a cancel tried to interrupt and did not stop: their CLI may still be working.
  const notStopped = $derived(interruptNotices(run.changes ?? [], run.steps, copy));
  const marks = $derived.by(() => {
    const states = nodeStates(run.steps, now, run.finishedAt);
    const out = new Map<string, NodeRunMark>();
    for (const node of definition?.nodes ?? []) {
      const state = states.get(node.id);
      if (!state && !changed.has(node.id)) continue;
      // A repeat group's frame says which pass it is on, of how many.
      const pass = repeatPassOf(latest.get(node.id));
      out.set(node.id, {
        ...(pass ? { pass } : {}),
        status: state ? (waitsToLookAgain(latest.get(node.id)) ? "waiting" : stepShownStatus(state.status, node.type, latest.get(node.id)?.branch)) : null,
        ...(waitsByItself(latest.get(node.id)) ? { byItself: true } : {}),
        elapsed: state?.elapsedMs == null ? null : formatElapsed(state.elapsedMs, copy.elapsed),
        changed: changed.has(node.id),
        carried: Boolean(latest.get(node.id)?.carriedFromRunId),
      });
    }
    return out;
  });
  /**
   * The API's rules (`share-access.ts`), mirrored to hide what would 403: the owner or a fleet administrator changes
   * the run; through a team share nothing is changed and only a run the member started is cancelled, at `run`.
   */
  const access = $derived(runAccess(run, { userId: data.user.id, canManage: data.canManage }));
  const mayChange = $derived(access.change);
  const mayCancel = $derived(access.cancel);
  const editable = $derived(mayChange ? editableNodes(run, definition, run.steps) : new Set<string>());
  const recoverable = $derived(mayChange ? recoverableStep(run, definition, run.steps) : null);
  const focusRecoverable = $derived(recoverable !== null && recoverable.nodeId === focusNode ? recoverable : null);
  /** The skip dialog has ways to show: to choose from, or closed ones of a step that can still be skipped. */
  const skipAsks = $derived(skipWaysAsked !== null && !skipWaysAsked.blocked && skipWaysAsked.ways.length + skipWaysAsked.closed.length > 0);
  const focusTitle = $derived(focusDef ? nodeTitle(focusDef, copy) : (focusNode ?? ""));
  function titleOf(nodeId: string): string {
    const node = definition?.nodes.find((candidate) => candidate.id === nodeId);
    return node ? nodeTitle(node, copy) : nodeId;
  }
  /**
   * Continuing an ended run from the step in focus: a new run, this one unchanged. Offered to
   * whoever may change the run; why not, in a sentence, where the plan refuses.
   */
  const focusContinue = $derived(mayChange ? continueOffer(run, definition, focusNode) : null);
  const focusContinueOk = $derived(focusContinue?.ok ? focusContinue : null);
  const focusContinueRefusal = $derived(continueRefusalText(focusContinue, titleOf, copy));
  const continueWords = $derived(focusContinueOk ? continueSummary(focusContinueOk, titleOf, focusSession, copy, cleanupStatus) : null);
  // Where this run came from, and the runs that continue it.
  const inputs = $derived(shownInputs(run.inputs ?? {}, definition?.inputs));
  const continuedFromText = $derived.by(() => {
    const from = run.continuedFrom;
    if (!from) return null;
    const step = titleOf(from.nodeId);
    return from.createdAt ? fmt(copy.runView.continuedFrom, { time: formatFlowDateTime(from.createdAt, i18n.locale), step }) : fmt(copy.runView.continuedFromGone, { step });
  });
  const continuedBy = $derived(run.continuedBy ?? []);
  const handoff = $derived(handoffOf(run, definition, i18n.locale));
  // Each step that led there, with the branch it took when that was not its plain success.
  const handoffFrom = $derived.by(() => {
    if (!handoff || handoff.from.length === 0) return null;
    const steps = handoff.from.map(({ nodeId, when }) => {
      const source = definition?.nodes.find((node) => node.id === nodeId);
      return when === "success" ? titleOf(nodeId) : `${titleOf(nodeId)} (${edgeConditionLabel(source, when, copy, i18n.locale, definition ?? undefined)})`;
    });
    return fmt(copy.runView.handoff.from, { steps: steps.join(", ") });
  });
  function carriedText(step: WorkflowStepView): string | null {
    if (!step.carriedFromRunId) return null;
    if (givenByHand(run, step)) return copy.nodeRun.byHandMark;
    const time = run.continuedFrom?.runId === step.carriedFromRunId ? run.continuedFrom.createdAt : null;
    return time ? fmt(copy.runView.carriedFrom, { time: formatFlowDateTime(time, i18n.locale) }) : copy.runView.carriedFromGone;
  }
  const defOf = (nodeId: string) => definition?.nodes.find((node) => node.id === nodeId) ?? null;
  const sessionOf = (nodeId: string) => (definition ? sessionOfNode(definition, run.steps, nodeId) : null);
  const hostOf = (step: WorkflowStepView): string | null => (step.hostId ? (data.hosts.find((host) => host.id === step.hostId)?.label ?? null) : null);
  const offerOf = (nodeId: string, stepId: string | null): StepOffer => stepOffer(run, definition, { mayChange, editable, recoverable }, { nodeId, stepId }, { titleOf, copy });
  /** The steps under way, but for those that wait for a person in a card of their own. */
  const nowSteps = $derived(stepsNow(run, definition).filter((step) => !waiting.some((approval) => approval.stepId === step.id) && !heldQuestions.some((held) => held.step.id === step.id)));
  const between = new BetweenSteps((apply) => void hold(apply));
  $effect.pre(() => {
    const on = nowSteps[0]?.id ?? null;
    const gap = run.status === "running" && current.length === 0;
    untrack(() => between.saw(on, gap));
  });
  const cardSteps = $derived(between.kept === null ? nowSteps : run.steps.filter((step) => step.id === between.kept));
  const aheadNode = $derived(ahead !== null && newestRow(run.steps, ahead) === null ? defOf(ahead) : null);
  const lines = $derived(Math.max(lineLimit, linesBack(split.main, run.changes ?? [], openStep), linesBack(split.cleanup, [], openStep)));

  /** Makes a change that no person asked for, with the open line, or what they scrolled to, held in its place. */
  const hold = (change: () => void): Promise<void> => holdRun(scroller, change);

  /** Opens a step's line, or closes it. The pressed line stays under the finger, whatever closes above it. */
  async function toggleLine(stepId: string, line: HTMLElement): Promise<void> {
    lineLimit = lines;
    const next = pressRow(openStep, stepId);
    await keepPlace(scroller, line, () => (openStep = next));
    const node = next === null ? null : run.steps.find((step) => step.id === next)?.nodeId;
    if (node) pan(node);
  }

  /** Opens a step's line from elsewhere on the page and brings it into sight, with the keyboard on it. */
  async function showLine(step: WorkflowStepView): Promise<void> {
    lineLimit = lines;
    openStep = step.id;
    ahead = null;
    pan(step.nodeId);
    await tick();
    const item = scroller?.querySelector(`[data-step-id="${CSS.escape(step.id)}"]`) ?? null;
    bringIntoSight(scroller, item);
    item?.querySelector<HTMLElement>("button")?.focus({ preventScroll: true });
  }

  /** A node of the graph, or of a change's line: its newest line, or its panel under the graph when the run has not reached it. */
  async function pickNode(nodeId: string, again: "closes" | "stays" = "stays"): Promise<void> {
    const row = newestRow(run.steps, nodeId);
    if (row) return showLine(row);
    ahead = again === "closes" && ahead === nodeId ? null : nodeId;
    if (ahead === null) return;
    pan(nodeId);
    await tick();
    bringIntoSight(scroller, scroller?.querySelector('[data-testid="workflow-run-ahead"]') ?? null);
  }

  function act(nodeId: string, what: StepAct): void {
    focusNode = nodeId;
    if (what === "retry") void askAgain(() => (retryOpen = true));
    else if (what === "skip") void askAgain(() => {
      askSkipWays();
      skipOpen = true;
    });
    else if (what === "continue") void askContinue();
    else if (what === "edit") openEditor();
    else if (what === "delete") deleteOpen = true;
    else void insert(what === "insert-before" ? "before" : "after");
  }

  let reading = false;
  let again = false;
  async function reload(): Promise<void> {
    if (reading) {
      again = true;
      return;
    }
    reading = true;
    try {
      do {
        again = false;
        const asked = run.id;
        try {
          const read = await workflowsApi.getRun(asked);
          // ⚠ The page may have moved to another run while this read was out (a continue opens
          // the new run in this same component): an answer for a run that is no longer the
          // page's run is dropped, or it would put the old run back under the new run's address.
          if (run.id === asked) {
            await hold(() => {
              run = read;
              stale = false;
            });
          }
        } catch {
          stale = true;
        }
      } while (again);
    } finally {
      reading = false;
    }
  }

  /**
   * One change a person asked for. A refusal because the run moved on says so and reads
   * the run again, so the next try names the revision that is there now.
   */
  async function change(action: () => Promise<unknown>, done: string, sent?: unknown, recovery?: "retry" | "skip"): Promise<boolean> {
    if (busy) return false;
    busy = true;
    if (recovery) clearRecoveryFailure();
    try {
      await action();
      toast.success(done);
      await reload();
      return true;
    } catch (cause) {
      // Typed again since the dialog opened: it stays open, says so above its buttons and shows the newer typing.
      if (errorCode(cause) === "LEASE_INTERVENED") {
        await reload();
        typedSince = run.typedSinceEnd ?? [];
        typedAgain = true;
        return false;
      }
      if (recovery === "skip" && aboutTheWay(errorCode(cause))) {
        // The graph may have changed since the dialog opened: ask again over the ways there are now.
        await reload();
        askSkipWays();
        skipRefused = workflowError(cause, copy);
        return false;
      }
      // `sent` is the step the person typed: a refusal inside it names the step by its title and keeps the path as the muted line.
      const words = workflowErrorWords(cause, copy, "", sent);
      const blocking = runInTheWay(cause);
      if (recovery) recoveryRefused = { ...words, runId: blocking };
      else toast.error(words.text, {
        ...(words.detail ? { description: words.detail } : {}),
        ...(blocking ? { action: { label: copy.runView.continueHeldRun, onClick: () => void goto(`/workflows/runs/${blocking}`) } } : {}),
      });
      if (errorCode(cause) === "RUN_REVISION_CHANGED" || errorCode(cause) === "STEP_STARTED") await reload();
      return false;
    } finally {
      busy = false;
    }
  }

  function clearRecoveryFailure(): void {
    typedAgain = false;
    skipRefused = null;
    recoveryRefused = null;
  }

  /**
   * Opens the dialog that tries the step again or skips it. Nothing tells an open page that a person typed into a session
   * the run no longer holds, so a failed run is read again first.
   */
  async function askAgain(open: () => void): Promise<void> {
    if (busy) return;
    if (run.status === "failed") {
      busy = true;
      await reload();
      busy = false;
    }
    if (!focusRecoverable) return;
    typedSince = run.typedSinceEnd ?? [];
    clearRecoveryFailure();
    open();
  }

  /** Reads the ways on past the step in focus; the line for success is chosen where there is one. */
  function askSkipWays(): void {
    skipWaysAsked = skipQuestion(definition, focusNode, { titleOf, copy, locale: i18n.locale });
    skipChosen = skipWaysAsked.required || skipWaysAsked.ways.length === 0 ? null : 0;
  }

  async function skip(): Promise<boolean> {
    const step = focusRecoverable;
    if (!step) return false;
    const branch = skipChosen === null ? null : (skipWaysAsked?.ways[skipChosen]?.branch ?? null);
    return change(() => workflowsApi.skipStep(run.id, step.id, run.revision, branch, typedSince), copy.runView.skipped, undefined, "skip");
  }

  /** The typing that matters to a continue from the step in focus: a session picked again is chosen anew. */
  const typedCarried = (): WorkflowTypedSinceEnd[] => (run.typedSinceEnd ?? []).filter((one) => focusContinueOk?.carried.includes(one.nodeId));

  /** Opens the continue dialog on the run as it stands now, for the same reason (`askAgain`). */
  async function askContinue(): Promise<void> {
    if (busy) return;
    busy = true;
    await reload();
    busy = false;
    if (!focusContinueOk) return;
    typedSince = typedCarried();
    continueOpen = true;
  }

  followAis(() => editing?.editor ?? null);
  function openEditor(): void {
    if (!definition || !focusNode) return;
    editing = { editor: new WorkflowEditor(definition, data.programs, data.connections, new Set(run.steps.filter((step) => step.started).map((step) => step.nodeId)), data.ais), nodeId: focusNode };
    sheetOpen = true;
  }

  async function applyEdit(): Promise<void> {
    const node = editing?.editor.node(editing.nodeId);
    if (!editing || !node) return;
    const settings = editedStep(node);
    if (await change(() => workflowsApi.editRun(run.id, run.revision, { action: "update", nodeId: node.id, node: settings }), copy.runView.edited, { nodes: [settings] })) sheetOpen = false;
  }

  async function insert(position: "before" | "after"): Promise<void> {
    if (!focusNode) return;
    const nodeId = focusNode;
    let made: string | null = null;
    const node = { type: "approval", name: copy.runView.manualTitle, config: { title: copy.runView.manualTitle, options: [{ id: "done", label: copy.runView.manualDone }] } };
    const ok = await change(async () => {
      made = (await workflowsApi.editRun(run.id, run.revision, { action: "insert", nodeId, position, node })).nodeId;
    }, copy.runView.inserted);
    if (ok && made) await pickNode(made);
  }

  async function removeStep(): Promise<boolean> {
    if (!focusNode) return false;
    const nodeId = focusNode;
    const ok = await change(() => workflowsApi.editRun(run.id, run.revision, { action: "delete", nodeId }), copy.runView.deleted);
    if (ok) {
      ahead = null;
      sheetOpen = false;
    }
    return ok;
  }

  async function retry(): Promise<boolean> {
    const step = focusRecoverable;
    if (!step) return false;
    let outcome = "retried" as "retried" | "continued";
    const ok = await change(async () => {
      outcome = (await workflowsApi.retryStep(run.id, step.id, run.revision, typedSince)).outcome;
    }, copy.runView.retried, undefined, "retry");
    if (ok && outcome === "continued") toast.success(copy.runView.continued);
    return ok;
  }

  /** Makes the new run and opens it; the plan was pinned to the step when the dialog opened. */
  async function continueRun(): Promise<boolean> {
    const nodeId = focusNode;
    const plan = focusContinueOk;
    if (!nodeId || !plan) return false;
    continueFailure = null;
    try {
      const next = await workflowsApi.continueRun(run.id, nodeId, plan.confirm, typedSince);
      toast.success(copy.runView.continueDone);
      await goto(`/workflows/runs/${encodeURIComponent(next.id)}`);
      return true;
    } catch (cause) {
      // In the dialog, above its buttons: a toast lands on the confirm button of a tablet's sheet.
      await reload();
      const typed = typedInRefusal(cause);
      if (typed.length > 0) typedSince = [...typedSince.filter((one) => !typed.some((newer) => newer.nodeId === one.nodeId)), ...typed];
      continueFailure = typed.length > 0 ? { text: copy.runView.typedSinceEnd.again, runId: null } : continueFailureWords(cause, copy, titleOf);
      return false;
    }
  }

  async function stopCleanup(): Promise<boolean> {
    try {
      run = await workflowsApi.stopCleanup(run.id);
      toast.success(copy.runView.cleanup.stopped);
      return true;
    } catch (cause) {
      toast.error(workflowError(cause, copy));
      await reload();
      return false;
    }
  }

  async function cancel(): Promise<boolean> {
    try {
      await workflowsApi.cancelRun(run.id, run.revision, holdsSessions ? interruptOnCancel : undefined);
      toast.success(copy.runView.cancelled);
      await reload();
      return true;
    } catch (cause) {
      toast.error(workflowError(cause, copy));
      return false;
    }
  }

  let stopListening: (() => void) | null = null;
  let ticker: ReturnType<typeof setInterval> | null = null;
  onMount(() => {
    stopListening = shell.feed.onWorkflowsChanged(() => void reload());
    ticker = setInterval(() => {
      if (isRunActive(run.status) || run.cleanup?.status === "running") void holdClock(scroller, () => (now = Date.now()));
    }, 1_000);
  });
  onDestroy(() => {
    stopListening?.();
    between.stop();
    if (ticker) clearInterval(ticker);
  });
</script>

<svelte:head><title>{run.workflowName ?? copy.runView.title} · {copy.runView.title} · PDMux</title></svelte:head>

<div class="flex h-full min-h-0" data-pdmux-region="page">
<WorkflowListColumn current={run.workflowId} />
<div class={["flex h-full min-h-0 min-w-0 flex-1", phone.current ? "flex-col" : "flex-row"]} data-testid="workflow-run-page" data-run-id={run.id} data-status={run.status}>
<div class="flex min-h-0 min-w-0 flex-1 flex-col">
  <!--
    One 48px row, like the editor's: the list's button, back, the workflow's name, the run's
    state and time, and the run's own actions. A phone gives the title its own 44px row.
  -->
  <header class="flex shrink-0 flex-wrap items-center gap-x-2 border-b px-2 min-[900px]:h-12 min-[900px]:flex-nowrap min-[900px]:pr-3" data-testid="workflow-run-header">
    <ListToggle />
    <Button href={`/workflows/${run.workflowId}?tab=runs`} variant="ghost" size="icon" class="size-11 shrink-0 min-[900px]:size-8" aria-label={copy.runView.back} title={copy.runView.back} data-testid="workflow-run-back">
      <ChevronLeftIcon class="size-5 min-[900px]:size-4" aria-hidden="true" />
    </Button>
    <h1 class="min-w-0 flex-1 truncate text-base font-semibold min-[900px]:flex-initial" title={run.workflowName ?? copy.runView.title} data-testid="workflow-run-title">{run.workflowName ?? copy.runView.title}</h1>
    <!-- On a phone the state takes the second row, and the actions stay on the title's. -->
    <div class="order-last flex min-w-0 basis-full items-center gap-2 pb-1 pl-2 text-xs min-[900px]:order-none min-[900px]:basis-auto min-[900px]:pb-0 min-[900px]:pl-0">
      <RunStatus status={run.status} />
      <RunKindWord {run} at="workflow-run" explained />
      {#if run.subject}
        {@const href = subjectHref(run.subject.url)}
        {#if href}
          <a class="hover:underline pointer-coarse:min-h-11 inline-flex min-w-0 max-w-48 items-center gap-1 truncate" {href} target="_blank" rel="noopener noreferrer" title={run.subject.key} data-testid="workflow-run-subject">{run.subject.key}<ExternalLinkIcon class="size-3 shrink-0" aria-hidden="true" /></a>
        {:else}
          <span class="min-w-0 max-w-48 truncate" title={run.subject.key} data-testid="workflow-run-subject">{run.subject.key}</span>
        {/if}
      {/if}
      <span class="text-muted-foreground shrink-0 tabular-nums" data-testid="workflow-run-version">{fmt(copy.runView.version, { version: run.version })}</span>
      <span class="text-muted-foreground min-w-0 truncate tabular-nums" data-testid="workflow-run-elapsed">
        {fmt(active ? copy.runView.running : copy.runView.took, { time: formatElapsed(runElapsedMs(run, now), copy.elapsed) })}
      </span>
      <span class="text-muted-foreground hidden truncate lg:inline">{fmt(copy.runView.started, { time: formatFlowDateTime(run.createdAt, i18n.locale) })}</span>
    </div>
    {#if active && mayCancel}
      <div class="ms-auto flex shrink-0 items-center gap-2">
        <!-- Through a share only Cancel: pausing a run stays with its owner. -->
        {#if mayChange && run.status === "running"}
          <Button variant="outline" size="sm" class="pointer-coarse:h-11 max-[899px]:w-11 max-[899px]:px-0" title={copy.runView.pause} disabled={busy} onclick={() => void change(() => workflowsApi.pauseRun(run.id, run.revision), copy.runView.paused)} data-testid="workflow-run-pause">
            <PauseIcon class="size-4" aria-hidden="true" /><span class="max-[899px]:sr-only">{copy.runView.pause}</span>
          </Button>
        {:else if mayChange && run.status === "paused"}
          <Button variant="outline" size="sm" class="pointer-coarse:h-11 max-[899px]:w-11 max-[899px]:px-0" title={copy.runView.resume} disabled={busy} onclick={() => void change(() => workflowsApi.resumeRun(run.id, run.revision), copy.runView.resumed)} data-testid="workflow-run-resume">
            <PlayIcon class="size-4" aria-hidden="true" /><span class="max-[899px]:sr-only">{copy.runView.resume}</span>
          </Button>
        {/if}
        <Button variant="destructive" size="sm" class="pointer-coarse:h-11 max-[899px]:w-11 max-[899px]:px-0" title={copy.runView.cancel} onclick={askCancel} data-testid="workflow-run-cancel">
          <CircleStopIcon class="size-4" aria-hidden="true" /><span class="max-[899px]:sr-only">{copy.runView.cancel}</span>
        </Button>
      </div>
    {/if}
  </header>

  <!--
    What asks for a person comes first: the questions, the step under way, then the timeline with
    each step's detail under its line. The graph is a 320px card beside them (2026-12 redesign) and
    can be widened; below the shell's phone width everything is one column, graph last.
  -->
  <!-- `relative`: the words only a screen reader reads are placed absolutely, and without it they would make the page around the scroller taller. -->
  <div bind:this={scroller} class="relative min-h-0 flex-1 overflow-y-auto p-3 [overflow-anchor:none] sm:p-4" data-testid="workflow-run-scroll">
    <div class={["mb-[var(--keep-slack,0px)] grid min-w-0 gap-4", graphWide ? "grid-cols-1" : "min-[900px]:grid-cols-[minmax(0,1fr)_320px]"]}>
      <div class="grid min-w-0 content-start gap-4" data-testid="workflow-run-main">
      {#if stale}
        <Alert.Root variant="destructive" class="shrink-0" data-testid="workflow-run-stale"><Alert.Description>{copy.runView.loadFailed}</Alert.Description></Alert.Root>
      {/if}
      {#if run.status === "paused"}
        <p class="text-muted-foreground shrink-0 text-sm" data-testid="workflow-run-paused">{copy.runView.pausedNotice}</p>
      {/if}
      <RunStoppedLease {run} {mayChange} onRun={(next) => { if (next.id === run.id) run = next; }} onStale={reload} />
      {#if run.dryRun && !run.onlyNodeId}
        {@const pauses = pauseAtEnd(definition, run.status, copy, true)}
        {#if pauses}<p class="text-muted-foreground shrink-0 text-sm break-words" data-testid="workflow-run-dry-pauses">{pauses}</p>{/if}
      {/if}
      {#if heldNote}
        <section class="bg-card flex min-w-0 shrink-0 flex-wrap items-center gap-x-3 gap-y-2 rounded-lg border p-3" data-testid="workflow-run-held">
          <p class="flex min-w-0 flex-1 basis-56 items-start gap-1.5 text-sm"><CirclePauseIcon class="text-status-warning mt-0.5 size-4 shrink-0" aria-hidden="true" /><span class="min-w-0 break-words">{heldNote.text}</span></p>
          <Button href={heldNote.href} variant="outline" size="sm" class="pointer-coarse:h-11" data-testid="workflow-run-held-open">{copy.selfPause.openWorkflow}</Button>
        </section>
      {/if}
      <RunGroupWait {run} {now} {busy} onStart={mayChange ? () => change(() => workflowsApi.startNow(run.id, run.revision), copy.groupWait.started) : undefined} />
      <RunQueueReason {run} />
      {#if continuedFromText && run.continuedFrom}
        <p class="text-muted-foreground min-w-0 shrink-0 text-sm break-words" data-testid="workflow-run-continued-from">
          {#if run.continuedFrom.createdAt}
            <a class="hover:text-foreground underline-offset-4 hover:underline" href={`/workflows/runs/${encodeURIComponent(run.continuedFrom.runId)}`} title={continuedFromText}>{continuedFromText}</a>
          {:else}{continuedFromText}{/if}
        </p>
      {/if}
      {#if continuedBy.length > 0}
        {@const newest = continuedBy[0]}
        <p class="text-muted-foreground min-w-0 shrink-0 truncate text-sm" data-testid="workflow-run-continued-by">
          <a class="hover:text-foreground underline-offset-4 hover:underline" href={`/workflows/runs/${encodeURIComponent(newest.id)}`}>{fmt(copy.runView.continuedBy, { time: formatFlowDateTime(newest.createdAt, i18n.locale) })}</a>
          {#if continuedBy.length > 1}<span>{" "}{fmt(copy.runView.continuedByMore, { count: continuedBy.length - 1 })}</span>{/if}
        </p>
      {/if}
      {#if handoff}
        <!-- The run's end, in the attention hue: a person takes it from here. -->
        <section class="bg-card grid min-w-0 shrink-0 gap-2 rounded-lg border p-3" aria-labelledby="workflow-run-handoff-title" data-testid="workflow-run-handoff" data-node-id={handoff.nodeId}>
          <h2 id="workflow-run-handoff-title" class="text-status-warning flex min-w-0 items-center gap-1.5 text-sm font-medium">
            <HandHelpingIcon class="size-4 shrink-0" aria-hidden="true" /><span class="truncate">{copy.runView.handoff.title}</span>
          </h2>
          <p class={["text-sm break-words whitespace-pre-line select-text", !handoff.message && "text-muted-foreground"]} data-testid="workflow-run-handoff-message">{handoff.message || copy.runView.handoff.noMessage}</p>
          {#if handoffFrom}<p class="text-muted-foreground text-xs break-words" data-testid="workflow-run-handoff-from">{handoffFrom}</p>{/if}
          <!-- Before the way into the session: the run's own commands may still change what the person is about to work on. -->
          {#if cleanupStatus === "running"}<p class="text-sm break-words" data-testid="workflow-run-handoff-cleanup">{copy.runView.handoff.cleanupRunning}</p>{/if}
          {#if handoff.session}<SessionActions session={handoff.session} {run} />{/if}
          {@render showStop()}
        </section>
      {/if}
      {#if endSaid}
        <div class="flex min-w-0 shrink-0 flex-wrap items-center gap-2">
          <p class={["min-w-0 text-sm break-words", run.status === "failed" ? "text-status-danger" : "text-muted-foreground"]} data-testid="workflow-run-message">
            {endSaid.text}{#if endSaid.detail}<span class="text-muted-foreground ms-1.5 font-mono text-2xs select-text">{endSaid.detail}</span>{/if}
          </p>
          {#if !handoff}{@render showStop()}{/if}
        </div>
      {/if}
      {#if inputs.shown.length > 0}
        <!-- What the run was started with, on one quiet line. Empty text and no value are said in words: a blank could be either, and only the second fails a step that reads it. -->
        <p class="text-muted-foreground min-w-0 shrink-0 text-sm break-words" data-testid="workflow-run-inputs">
          {copy.settings.inputs}:
          {#each inputs.shown as input, index (input.key)}{index > 0 ? ", " : ""}<span data-input={input.key}><span class="font-mono text-xs">{input.key}</span> {#if input.missing}<i class="not-italic" data-missing>({copy.runView.missingInput})</i>{:else if input.value === null}<i class="not-italic" data-empty>({copy.runView.emptyInput})</i>{:else}<span class="text-foreground">{input.value}</span>{/if}</span>{/each}
          {#if inputs.more > 0}<span>{fmt(copy.runView.continuedByMore, { count: inputs.more })}</span>{/if}
        </p>
      {/if}
      <RunCosts {run} />
      <!--
        A cancel answers before its interrupts do; each session's answer lands on the run as a
        change, and the fleet stream makes this page read it. One that did not stop the coding
        CLI says so here, with the ways to reach that session.
      -->
      {#if notStopped.length > 0}
        <section class="bg-card grid min-w-0 shrink-0 gap-3 rounded-lg border p-3" aria-label={copy.runView.interrupts.title} data-testid="workflow-run-interrupts">
          {#each notStopped as notice, index (`${notice.hostId}/${notice.sessionKey}/${index}`)}
            <div class="grid min-w-0 gap-2" data-testid="workflow-run-interrupt" data-miss={notice.miss} data-host-id={notice.hostId} data-session-key={notice.sessionKey}>
              <p class={["text-sm break-words", notice.needsHand ? "text-status-warning" : "text-muted-foreground"]} data-testid="workflow-run-interrupt-text">{notice.text}</p>
              {#if notice.needsHand && notice.session}<SessionActions session={notice.session} {run} />{/if}
            </div>
          {/each}
        </section>
      {/if}

      {#if waiting.length > 0}
        <section class="grid shrink-0 gap-2" aria-label={copy.runView.approvals} data-testid="workflow-run-approvals">
          {#each waiting as approval (approval.stepId)}
            <ApprovalCard {approval} onAnswered={() => void reload()} />
          {/each}
        </section>
      {/if}
      {#if heldQuestions.length > 0}
        <section class="grid shrink-0 gap-2" aria-label={copy.runView.waitingFor.approval} data-testid="workflow-run-held-questions">
          {#each heldQuestions as held (held.step.id)}
            <div class="bg-card border-line-soft grid min-w-0 gap-2 rounded-lg border border-s-[3px] border-s-status-warning p-3" data-testid="workflow-run-held-question" data-node-id={held.step.nodeId}>
              <p class="text-status-warning text-sm font-medium">{copy.runView.waitingFor.approval}</p>
              <p class="text-sm break-words">{copy.runView.heldQuestion}</p>
              {#if held.session}<SessionActions session={held.session} {run} />{/if}
            </div>
          {/each}
        </section>
      {/if}
      {#if results.length > 0}
        <!-- A run that succeeded leads with what came out of it, each a link with its name. -->
        <section class="bg-card grid min-w-0 shrink-0 gap-2 rounded-lg border p-3" aria-labelledby="workflow-run-result-title" data-testid="workflow-run-result">
          <h2 id="workflow-run-result-title" class="text-sm font-medium">{copy.runView.end.result}</h2>
          <ul class="grid min-w-0 gap-1 text-sm">
            {#each results as link (`${link.kind}:${link.url}`)}
              <li class="flex min-w-0 items-center gap-2" data-testid="workflow-run-result-link" data-kind={link.kind}>
                {#if link.kind !== "comment"}<span class="text-muted-foreground shrink-0 text-xs">{link.kind === "pull" ? copy.runView.end.pull : copy.runView.end.issue}</span>{/if}
                <a class="inline-flex min-w-0 items-center gap-1 underline-offset-4 hover:underline pointer-coarse:min-h-11" href={link.url} target="_blank" rel="noopener noreferrer">
                  <span class="min-w-0 wrap-anywhere">{link.kind === "comment" ? copy.runView.end.comment : link.name}</span><ExternalLinkIcon class="size-3.5 shrink-0" aria-hidden="true" />
                </a>
              </li>
            {/each}
          </ul>
        </section>
      {/if}
      {#each cardSteps as step (step.id)}
        {@const offer = { ...NO_OFFER, recover: offerOf(step.nodeId, step.id).recover }}
        <RunNow {step} node={defOf(step.nodeId)} {now} host={hostOf(step)}>
          {#snippet actions()}<RunStepActions {offer} session={sessionOf(step.nodeId)} {run} skippable={!run.onlyNodeId} {busy} onAct={(what) => act(step.nodeId, what)} />{/snippet}
        </RunNow>
      {/each}
        <RunIssue {run} {definition} {now} />
        <section class="grid min-w-0 gap-1" data-testid="workflow-run-timeline">
          <h2 class="text-muted-foreground text-xs font-medium uppercase">{copy.runView.timeline}</h2>
          <RunTimeline steps={split.main} changes={run.changes ?? []} byHand={run.onlyNodeId ? run.id : null} {definition} original={data.definition} open={openStep} onToggle={(stepId, line) => void toggleLine(stepId, line)} {detail} limit={lines} selected={aheadNode?.id ?? null} {now} runEnd={run.finishedAt} said={saidAbove} onSelect={(nodeId) => void pickNode(nodeId)} />
        </section>
        {#if cleanupShown}
          <!-- After the run ended, apart from it: its own outcome word, coloured only when it did not finish its work. -->
          <section class="grid min-w-0 gap-1" aria-labelledby="workflow-run-cleanup-title" data-testid="workflow-run-cleanup" data-outcome={cleanupStatus}>
            <div class="flex min-h-8 min-w-0 items-center gap-2">
              <h2 id="workflow-run-cleanup-title" class="text-muted-foreground shrink-0 text-xs font-medium uppercase">{copy.runView.cleanup.title}</h2>
              <span class={["min-w-0 truncate text-xs", cleanupTone(cleanupStatus) === "bad" ? "text-status-danger" : "text-muted-foreground"]} data-testid="workflow-run-cleanup-outcome">{copy.runView.cleanup.outcomes[cleanupStatus]}</span>
              {#if cleanupStatus === "running" && mayChange}
                <Button variant="outline" size="sm" class="ms-auto shrink-0 pointer-coarse:h-11" disabled={busy} onclick={() => (stopCleanupOpen = true)} data-testid="workflow-run-cleanup-stop">
                  <CircleStopIcon class="size-4" aria-hidden="true" />{copy.runView.cleanup.stop}
                </Button>
              {/if}
            </div>
            <RunTimeline steps={split.cleanup} {definition} original={data.definition} open={openStep} onToggle={(stepId, line) => void toggleLine(stepId, line)} {detail} limit={lines} selected={null} {now} runEnd={run.finishedAt} said={saidAbove} onSelect={(nodeId) => void pickNode(nodeId)} />
          </section>
        {/if}
      </div>
      <aside class={["grid min-w-0 content-start gap-3", graphWide && "-order-1"]} data-testid="workflow-run-side">
        <section class="bg-card grid min-w-0 overflow-hidden rounded-lg border" aria-labelledby="workflow-run-graph-title">
          <div class="flex h-10 items-center gap-2 border-b pr-1 pl-3">
            <h2 id="workflow-run-graph-title" class="text-muted-foreground min-w-0 flex-1 truncate text-xs font-medium uppercase">{copy.runView.canvas}</h2>
            <Button variant="ghost" size="sm" class="hidden h-8 min-[900px]:inline-flex" aria-pressed={graphWide} onclick={() => (graphWide = !graphWide)} data-testid="workflow-run-graph-size">
              {#if graphWide}<Minimize2Icon class="size-4" aria-hidden="true" />{copy.runView.graphSmall}{:else}<Maximize2Icon class="size-4" aria-hidden="true" />{copy.runView.graphLarge}{/if}
            </Button>
          </div>
          <div class={["bg-background min-w-0", graphWide ? "h-[max(24rem,calc(100dvh-14rem))]" : "h-80"]} data-testid="workflow-run-canvas">
            {#if definition}
              {#key graphWide}
                <WorkflowCanvas {definition} issues={noIssues} statuses={marks} {taken} reveal={revealTarget ? { id: revealTarget, key: revealKey } : null} onNodeClick={(id) => void pickNode(id, "closes")} />
              {/key}
            {:else}
              <p class="text-muted-foreground p-4 text-sm">{copy.loadFailed}</p>
            {/if}
          </div>
          {#if aheadNode}
            {@const node = aheadNode}
            <RunAhead title={nodeTitle(node, copy)} nodeId={node.id} why={run.onlyNodeId ? copy.nodeRun.notRun : copy.runView.notReached}>
              {#snippet actions()}<RunStepActions offer={offerOf(node.id, null)} {busy} onAct={(what) => act(node.id, what)} />{/snippet}
            </RunAhead>
          {/if}
        </section>
      </aside>
    </div>
  </div>
</div>
{#if editing && sheetOpen}
  <NodePanel
    editor={editing.editor}
    nodeId={editing.nodeId}
    hosts={data.hosts}
    editable={true}
    canManage={data.canManage}
    placement={phone.current ? "bottom" : "side"}
    notice={copy.runView.editNotice}
    onDeleteNode={() => (deleteOpen = true)}
    onCancel={() => (sheetOpen = false)}
    onApply={() => void applyEdit()}
    apply={{ label: copy.runView.applyEdit, busy }}
  />
{/if}
</div>
</div>

<ConfirmDialog
  bind:open={cancelOpen}
  title={copy.runView.cancelTitle}
  warning={copy.runView.cancelWarning}
  confirmLabel={copy.runView.cancel}
  testId="workflow-run-cancel-confirm"
  details={holdsSessions ? cancelInterrupt : undefined}
  onConfirm={cancel}
/>

{#snippet detail(step: WorkflowStepView)}
  <RunStepDetail
    {run}
    around={{ definition, steps: run.steps }}
    {step}
    node={defOf(step.nodeId)}
    session={sessionOf(step.nodeId)}
    {now}
    carried={carriedText(step)}
    waitingSaidAbove={heldQuestions.some((held) => held.step.id === step.id)}
    host={hostOf(step)}
    {titleOf}
    since={run.createdAt}
    offer={offerOf(step.nodeId, step.id)}
    skippable={!run.onlyNodeId}
    {busy}
    askOutput={(stepId, since) => workflowsApi.stepOutput(run.id, stepId, since)}
    askConversation={(...asked) => workflowsApi.stepConversation(run.id, ...asked)}
    runGoesOn={run.finishedAt === null}
    onAct={(what) => act(step.nodeId, what)}
  />
{/snippet}

<!-- To the line of the step that stopped the run: open already when the page opens, and often far down. -->
{#snippet showStop()}
  {#if stop}
    <Button variant="outline" size="sm" class="tap-target justify-self-start" onclick={() => void showLine(stop)} data-testid="workflow-run-to-stop">
      <ArrowDownToLineIcon class="size-4" aria-hidden="true" />{copy.runView.rows.showStop}
    </Button>
  {/if}
{/snippet}

{#snippet cancelInterrupt()}
  <Label class="flex items-center gap-2 py-1 font-normal pointer-coarse:min-h-11">
    <Checkbox bind:checked={interruptOnCancel} data-testid="workflow-run-cancel-interrupt" />
    {copy.runView.cancelInterrupt}
  </Label>
{/snippet}

<ConfirmDialog
  bind:open={deleteOpen}
  title={copy.runView.deleteTitle}
  warning={fmt(copy.runView.deleteWarning, { node: focusTitle })}
  confirmLabel={copy.runView.deleteStep}
  testId="workflow-step-delete-confirm"
  onConfirm={removeStep}
/>

<ConfirmDialog
  bind:open={skipOpen}
  title={skipWaysAsked?.blocked ? copy.runView.skipWays.cannot : copy.runView.skipTitle}
  warning={skipWaysAsked?.blocked && skipWaysAsked.reason ? skipWaysAsked.reason : fmt(copy.runView.skipWarning, { node: focusTitle })}
  confirmLabel={copy.runView.skip}
  testId="workflow-step-skip-confirm"
  details={skipAsks || typedSince.length > 0 ? skipDetails : undefined}
  roomy
  cannot={skipWaysAsked?.blocked ?? false}
  blocked={skipWaysAsked !== null && skipWaysAsked.required && skipChosen === null}
  failure={typedAgain || skipRefused || recoveryRefused ? recoveryFailure : undefined}
  onConfirm={skip}
/>

{#snippet skipDetails()}
  <div class="grid min-w-0 gap-3">
    {#if typedSince.length > 0}{@render typedDetails()}{/if}
    {#if skipAsks && skipWaysAsked}<RunSkipWays question={skipWaysAsked} bind:chosen={skipChosen} />{/if}
  </div>
{/snippet}
{#snippet recoveryFailure()}
  {#if recoveryRefused}
    <p>{recoveryRefused.text}</p>
    {#if recoveryRefused.detail}<p class="text-muted-foreground text-xs">{recoveryRefused.detail}</p>{/if}
    {#if recoveryRefused.runId}
      <a
        class="inline-flex items-center font-medium underline underline-offset-4 pointer-coarse:min-h-11"
        href={`/workflows/runs/${encodeURIComponent(recoveryRefused.runId)}`}
        onclick={() => { retryOpen = false; skipOpen = false; }}
      >{copy.runView.continueHeldRun}</a>
    {/if}
  {:else}
    {skipRefused ?? copy.runView.typedSinceEnd.again}
  {/if}
{/snippet}

<ConfirmDialog
  bind:open={continueOpen}
  title={fmt(copy.runView.continueTitle, { step: focusTitle })}
  warning={copy.runView.continueWarning}
  confirmLabel={copy.runView.continueConfirm}
  tone="default"
  testId="workflow-step-continue-confirm"
  details={continueWords ? continueDetails : undefined}
  roomy={typedSince.length > 0}
  failure={continueFailure ? continueFailureLine : undefined}
  onConfirm={continueRun}
/>

{#snippet continueFailureLine()}
  {#if continueFailure}
    <p>{continueFailure.text}{#if continueFailure.runId}{" "}<a class="font-medium underline underline-offset-4" href={`/workflows/runs/${encodeURIComponent(continueFailure.runId)}`} onclick={() => (continueOpen = false)} data-testid="workflow-step-continue-held-run">{copy.runView.continueHeldRun}</a>{/if}</p>
  {/if}
{/snippet}

{#snippet typedDetails()}<RunTypedSince typed={typedSince} />{/snippet}

{#snippet continueDetails()}
  {#if typedSince.length > 0}<div class="mb-3">{@render typedDetails()}</div>{/if}
  {#if continueWords}
    <div class="grid min-w-0 gap-1 text-sm" data-testid="workflow-step-continue-summary">
      {#if continueWords.session}<p class="font-medium break-words" data-testid="workflow-step-continue-session">{continueWords.session}</p>{/if}
      <p class="text-muted-foreground break-words" data-testid="workflow-step-continue-carried">{continueWords.carried}</p>
      <p class="text-muted-foreground break-words" data-testid="workflow-step-continue-runs">{continueWords.runs}</p>
      {#if continueWords.cleanup}<p class="text-muted-foreground break-words" data-testid="workflow-step-continue-cleanup">{continueWords.cleanup}</p>{/if}
    </div>
  {/if}
{/snippet}

<ConfirmDialog
  bind:open={stopCleanupOpen}
  title={copy.runView.cleanup.stopTitle}
  warning={copy.runView.cleanup.stopWarning}
  confirmLabel={copy.runView.cleanup.stop}
  testId="workflow-run-cleanup-stop-confirm"
  onConfirm={stopCleanup}
/>

<ConfirmDialog
  bind:open={retryOpen}
  title={copy.runView.retryTitle}
  warning={run.status === "failed" ? copy.runView.retryFailedWarning : copy.runView.retryWarning}
  confirmLabel={copy.runView.retry}
  testId="workflow-step-retry-confirm"
  details={typedSince.length > 0 ? typedDetails : undefined}
  roomy
  failure={typedAgain || recoveryRefused ? recoveryFailure : undefined}
  onConfirm={retry}
/>

