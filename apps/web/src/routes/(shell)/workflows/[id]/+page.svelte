<script lang="ts">
  /**
   * One workflow: the graph editor, its runs and its settings.
   *
   * Everything edits one draft (`WorkflowEditor`); the graph, the node sheet, the
   * settings tab and the JSON view are views of it, and `parseWorkflow` — the function
   * the API runs on save — judges it on every change. Save sends the draft as the next
   * version and is off while the parser has anything to say, so a save the server would
   * refuse is not offered.
   *
   * ⚠ ONE ROW ABOVE THE GRAPH (2026-12 redesign). Back, title, state, the tabs, the notices
   * as chips and the actions share one 48px header; the graph's own tools float inside it.
   * Four stacked rows once started the canvas at 137px (217px on a phone).
   */
  import { beforeNavigate, goto, invalidate, pushState } from "$app/navigation";
  import { page, updated } from "$app/state";
  import { onMount, tick, untrack } from "svelte";
  import { MediaQuery } from "svelte/reactivity";
  import { CLEANUP_ENTRY_TYPE, crowdedCards, HANDOFF_TYPE, SHELL_STACK_MAX_WIDTH, WORKFLOW_LAYOUT_AUTO } from "@pdmux/core";
  import { toast } from "svelte-sonner";
  import HistoryIcon from "@lucide/svelte/icons/history";
  import PenLineIcon from "@lucide/svelte/icons/pen-line";
  import SettingsIcon from "@lucide/svelte/icons/settings";
  import BracesIcon from "@lucide/svelte/icons/braces";
  import BlocksIcon from "@lucide/svelte/icons/blocks";
  import ChevronLeftIcon from "@lucide/svelte/icons/chevron-left";
  import EllipsisIcon from "@lucide/svelte/icons/ellipsis";
  import TagIcon from "@lucide/svelte/icons/tag";
  import TicketIcon from "@lucide/svelte/icons/ticket";
  import CircleAlertIcon from "@lucide/svelte/icons/circle-alert";
  import WandSparklesIcon from "@lucide/svelte/icons/wand-sparkles";
  import PlayIcon from "@lucide/svelte/icons/play";
  import RouteIcon from "@lucide/svelte/icons/route";
  import PlusIcon from "@lucide/svelte/icons/plus";
  import SaveOffIcon from "@lucide/svelte/icons/save-off";
  import EyeIcon from "@lucide/svelte/icons/eye";
  import TriangleAlertIcon from "@lucide/svelte/icons/triangle-alert";
  import type { WorkflowBlock, WorkflowDefinition, WorkflowIssue } from "@pdmux/core";
  import ListToggle from "#lib/workflows/components/list-toggle.svelte";
  import WorkflowListColumn from "#lib/workflows/components/workflow-list-column.svelte";
  import { Button } from "#lib/components/ui/button/index.js";
  import * as DropdownMenu from "#lib/components/ui/dropdown-menu/index.js";
  import PopupIcon from "#lib/components/popup-icon.svelte";
  import StatusChip from "#lib/components/status-chip.svelte";
  import * as Popover from "#lib/components/ui/popover/index.js";
  import * as Tabs from "#lib/components/ui/tabs/index.js";
  import ConfirmDialog from "#lib/dashboard/components/confirm-dialog.svelte";
  import { leftApprovers, namesApprovers, withoutApprovers } from "#lib/workflows/approval-facts.js";
  import { editorWarnings, warningName } from "#lib/workflows/save-warnings.js";
  import { headFitter } from "#lib/workflows/frame-fit.js";
  import { HEADER_FOLD, headerTight } from "#lib/workflows/header-fit.js";
  import { fmt, getI18n } from "#lib/i18n/index.js";
  import { workflowsApi } from "#lib/workflows/api.js";
  import JsonDialog from "#lib/workflows/components/json-dialog.svelte";
  import BlockPanel from "#lib/workflows/components/block-panel.svelte";
  import NodePalette from "#lib/workflows/components/node-palette.svelte";
  import NodePanel from "#lib/workflows/components/node-panel.svelte";
  import RunDialog from "#lib/workflows/components/run-dialog.svelte";
  import WorkflowCanvas from "#lib/workflows/components/workflow-canvas.svelte";
  import { followSwitch, withSwitch } from "#lib/workflows/self-pause.js";
  import WorkflowIssues from "#lib/workflows/components/workflow-issues.svelte";
  import WorkflowPaused from "#lib/workflows/components/workflow-paused.svelte";
  import WorkflowRuns from "#lib/workflows/components/workflow-runs.svelte";
  import WorkflowSettings from "#lib/workflows/components/workflow-settings.svelte";
  import { useShellState } from "#lib/dashboard/shell-state.svelte.js";
  import { blockEditor, WorkflowEditor } from "#lib/workflows/editor-state.svelte.js";
  import { deleteBlock, editorIssue, setBlock } from "#lib/workflows/local-blocks.js";
  import type { AnswersAside } from "#lib/workflows/host-choice-form.js";
  import { dealsWithIssues } from "#lib/workflows/issue-memory.js";
  import { editorTab, issueAt, tabAddress, type EditorTab } from "#lib/workflows/editor-tabs.js";
  import { editorAccess, teamLevel, WITHHELD_FROM_TEAM } from "#lib/workflows/share-access.js";
  import ShareBadge from "#lib/team-shares/share-badge.svelte";
  import { sharingOf } from "#lib/team-shares/list-origin.js";
  import { addNode, autoLayout, canAddCleanup, cleanupEntryPosition, connect, indexIssues, insertBetween, kindsAfter, layoutIfCrowded, moveNodes, positionAfter, REPEAT_STEP_TYPES, removeEdges, removeNodes, setEdgeCondition, setEdgeMain, type Point } from "#lib/workflows/graph.js";
  import { followAis } from "#lib/ais/follow-ais.svelte.js";
  import { issueText, newNodeWords } from "#lib/workflows/node-form.js";
  import type { TraceView, WorkflowDetail } from "#lib/workflows/types.js";
  import TracePanel from "#lib/workflows/components/trace-panel.svelte";
  import { traceMarks } from "#lib/workflows/trace-view.js";
  import { keepDraft, takeDraft } from "#lib/workflows/upgrade-draft.js";
  import { downloadJson, exportFileName, workflowError, workflowErrorWords } from "#lib/workflows/wording.js";
  import type { PageData } from "./$types";

  let { data }: { data: PageData } = $props();
  const i18n = getI18n();
  const shell = useShellState();
  const copy = $derived(i18n.t.workflows);

  // The page owns the detail after load: a save answers with the next one.
  let detail = $state<WorkflowDetail>(untrack(() => data.workflow));
  const editor = new WorkflowEditor(untrack(() => data.workflow.definition), untrack(() => data.programs), untrack(() => data.connections), null, untrack(() => data.ais));
  $effect(() => {
    const loaded = data.workflow;
    untrack(() => {
      if (loaded.id !== detail.id || (loaded.currentVersion !== detail.currentVersion && !editor.dirty)) {
        if (loaded.id !== detail.id) {
          earlier = null;
          storageFailed = false;
        }
        detail = loaded;
        editor.commit(loaded.definition);
        chooseBlock(null);
      }
    });
  });

  /** The shell's phone layout: the header wraps and the node panel docks under the graph. */
  const phone = new MediaQuery(`max-width: ${SHELL_STACK_MAX_WIDTH - 1}px`, untrack(() => data.phoneHint));
  /**
   * What this page offers (`share-access.ts`). Through a team share it is the owner's workflow to read: nothing that
   * changes it, traces it, runs one node or hands out its document, and at `run` the run itself while it is on.
   */
  const access = $derived(editorAccess(detail, { userId: data.user.id, canManage: data.canManage }));
  const team = $derived(teamLevel(detail) !== null);
  const editable = $derived(access.edit);
  let storageFailed = $state(false);
  let earlier = $state.raw<WorkflowDefinition | null>(null);

  // SvelteKit also checks on focus and versioned page responses. A reconnect can happen in a focused tab.
  $effect(() => {
    if (!shell.feed.stale) void updated.check();
  });
  $effect(() => {
    editor.validationPaused = updated.current;
  });

  onMount(() => {
    const transfer = takeDraft(data.user.id, detail.id);
    if (!transfer || !editable) return;
    if (transfer.version === detail.currentVersion) editor.draft = transfer.draft;
    else earlier = transfer.draft;
  });

  function reloadEditor(): void {
    if (editor.dirty && !keepDraft({ user: data.user.id, workflow: detail.id, version: detail.currentVersion, draft: editor.draft })) {
      storageFailed = true;
      return;
    }
    leaving = true;
    location.reload();
  }

  function downloadEarlier(): void {
    if (!earlier) return;
    downloadJson(earlier, exportFileName(earlier.name));
    earlier = null;
  }

  followAis(() => editor);
  /** What the draft can be saved with and may not do as meant (`editorWarnings`). */
  const warnings = $derived(team ? [] : editorWarnings(editor.draft, editor.expanded, editor.ais, editor.dirty ? [] : (detail.warnings ?? [])));
  const warningsLabel = $derived(fmt(copy.editor.warningCount, { count: warnings.length }));
  let warningsOpen = $state(false);
  /** A team's reader is given the definition without the owner's places and people: what that leaves "missing" is no problem of theirs. */
  const issues = $derived(team ? [] : editor.issues);
  let blockId = $state<string | null>(null);
  const block = $derived(editable ? editor.draft.blocks?.find((item) => item.id === blockId) : undefined);
  const blockAnswers = new Map<string, AnswersAside>();
  const graph = $derived(block ? blockEditor(editor, block, blockAnswers) : editor);
  const shownIndex = $derived(team ? indexIssues([]) : graph.index);
  const arranged = $derived(graph.draft.layout === WORKFLOW_LAYOUT_AUTO);
  // Cards that touch or overlap, for the note beside the canvas controls; a workflow that arranges itself has none to report.
  const crowdedCount = $derived(arranged ? 0 : crowdedCards(graph.draft).length);
  const problemsLabel = $derived(fmt(copy.editor.problemCount, { count: issues.length }));
  /**
   * The view is the address (`?tab=runs`, `?tab=issues&issue=<key>`), so a link opens it and the browser's Back button goes
   * back to the one before: out of an issue to the list, from a run to the runs it was opened from.
   * ⚠ A SHALLOW `pushState`, NOT A NAVIGATION: that would run the shell's loader for a press on a tab, and ask about
   * the unsaved draft, which stays. `page.url` is then still the page's own address, and `page.shallow` has this one.
   */
  const address = $derived(page.shallow?.url ?? page.url);
  const tab = $derived(editorTab(address));
  const issueKey = $derived(issueAt(address));
  function show(next: EditorTab, issue: string | null = null): void {
    if (next === tab && issue === issueKey) return;
    pushState(tabAddress(address, next, issue), page.state);
  }
  /** No tab for a workflow that deals with no issue, as nothing else that does not apply is offered; a link to it still says why it is empty. */
  const withIssues = $derived(dealsWithIssues(detail.definition) || tab === "issues");
  /** The node the settings panel is open on, and the draft as it was when it opened there. */
  let panelNode = $state<string | null>(null);
  let opened: WorkflowDefinition | null = null;
  let revealKey = $state(0);
  const reveal = $derived(panelNode ? { id: panelNode, key: revealKey } : null);
  let paletteOpen = $state(false);
  let problemsOpen = $state(false);
  let jsonOpen = $state(false);
  let runOpen = $state(false);
  /** The trace beside the graph; its answer draws the path on the canvas. Only one of the trace and the node panel is open. */
  let traceOpen = $state(false);
  const tracingCalls = $derived(traceOpen && !!editor.draft.blocks?.length);
  let traceResult = $state<TraceView | null>(null);
  const marks = $derived(traceOpen && traceResult ? traceMarks(traceResult, copy) : undefined);
  let saving = $state(false);
  // The header is one row from 900px. It is drawn and measured, then folded a step at a time (`HEADER_FOLD`),
  // so it always starts from the words: room that comes back brings them back.
  let headerEl = $state<HTMLElement | null>(null);
  let titleEl = $state<HTMLElement | null>(null);
  let fold = $state(0);
  const refit = headFitter({
    set: (next) => (fold = next),
    overflows: () => !phone.current && headerEl !== null && titleEl !== null && headerTight(headerEl, titleEl),
    flush: tick,
  }, HEADER_FOLD.actions);
  // A button left to its icon: square, 44px under a finger, its words kept as its name.
  const BARE = "w-8 px-0 pointer-coarse:size-11";
  // No transition of its size: the fit reads the width the moment it changes a button.
  const ACTION = "max-[899px]:hidden transition-colors";
  const bare = $derived(fold >= HEADER_FOLD.actions);
  const SHARE_ICON = "[&_[data-pdmux-share]>span]:sr-only pointer-coarse:[&_[data-pdmux-share]]:min-w-11 pointer-coarse:[&_[data-pdmux-share]]:justify-center";
  // Whatever changes the width of something in the row is read here; a change of the row's own width is watched below.
  $effect(() => {
    void [editor.draft.name, detail.name, detail.enabled, detail.paused, detail.sharing, issues.length, warnings.length, editor.dirty];
    void [editable, team, access.run, access.trace, withIssues, shownIndex.general.length, saving, phone.current, copy];
    void refit();
  });
  onMount(() => {
    if (!headerEl) return;
    const watch = new ResizeObserver(() => void refit());
    watch.observe(headerEl);
    void document.fonts.ready.then(refit);
    return () => watch.disconnect();
  });
  let fitKey = $state(0);
  let runsKey = $state(0);
  let leaveOpen = $state(false);
  let leaveTo = $state<URL | null>(null);
  let leaving = false;
  /** Approvers named in the draft who are no longer members, found by the last save. */
  let leftApproverIds = $state<string[]>([]);
  let leftApproversOpen = $state(false);

  /**
   * Where this page's toasts go. The shell's toaster sits bottom-right, which is exactly
   * where the node panel keeps its footer (delete, cancel, apply) — a save from the keyboard
   * while the panel was open covered those buttons. The shell already lifts its toasts over
   * the settings dialog's footer; the panel is this page's own surface, so this page moves
   * its own toasts to the top while the panel is open.
   */
  const toastPlace = $derived(panelNode ? { position: "top-center" as const } : {});

  /**
   * A change made outside the panel: on the graph, by tidy-up, from the JSON view. It is
   * not the panel's to take back, so the panel's starting point moves with it — Cancel puts
   * back only what was typed into the panel.
   */
  function change(next: WorkflowDefinition): void {
    if (!editable) return;
    editor.apply(next);
    if (panelNode) opened = editor.draft;
  }

  function changeGraph(next: WorkflowDefinition): void {
    if (!editable || tracingCalls) return;
    graph.apply(next);
    if (panelNode) opened = editor.draft;
  }

  function chooseBlock(id: string | null): void {
    closeTrace();
    panelNode = null;
    opened = null;
    editor.selected = null;
    blockAnswers.clear();
    blockId = id;
  }

  function createBlock(): void {
    if (!editable) return;
    const taken = new Set(editor.draft.blocks?.map((item) => item.id));
    let number = 1;
    while (taken.has(`block${number}`)) number++;
    const id = `block${number}`;
    change(setBlock(editor.draft, { id, name: fmt(copy.blocks.newName, { number }), inputs: [], entry: "", nodes: [], edges: [], exits: [] }));
    chooseBlock(id);
  }

  function showIssue(issue: WorkflowIssue): void {
    problemsOpen = false;
    warningsOpen = false;
    const owner = editor.draft.blocks?.find((candidate) => editorIssue(issue, editor.draft, candidate));
    chooseBlock(owner?.id ?? null);
    const node = editorIssue(issue, editor.draft, owner)?.nodeId;
    if (node) select(node);
    else if (!owner && !issue.edgeId) show("settings");
  }

  /** Opens the panel on a node. Moving from another node keeps what was typed there (apply). */
  function select(id: string): void {
    editor.selected = id;
    traceOpen = false;
    traceResult = null;
    if (panelNode === id) return;
    panelNode = id;
    opened = editor.draft;
    revealKey++;
  }

  function openTrace(): void {
    if (panelNode) closePanel();
    if (block) chooseBlock(null);
    traceOpen = true;
  }

  function closeTrace(): void {
    traceOpen = false;
    traceResult = null;
  }

  function closePanel(): void {
    const id = panelNode;
    panelNode = null;
    opened = null;
    // Back to the card the panel was about, so a keyboard user continues where they were.
    if (id) requestAnimationFrame(() => document.querySelector<HTMLElement>(`.svelte-flow__node[data-id="${CSS.escape(id)}"]`)?.focus());
  }

  function cancelPanel(): void {
    if (opened && editable && opened !== editor.draft) editor.apply(opened);
    closePanel();
  }

  /**
   * What "Add node" offers: the clean-up's entry while the workflow has none; after a selected
   * clean-up step, only the kinds a clean-up runs. Nothing goes after a hand-over: with one
   * selected, the new node is added on its own.
   */
  const addAfter = $derived(editor.selected && graph.node(editor.selected) && graph.node(editor.selected)?.type !== HANDOFF_TYPE ? editor.selected : undefined);
  // After a step in a repeat group, or with an empty group selected, the new step goes inside it.
  const addKinds = $derived(kindsAfter(graph.draft, addAfter));
  const addCleanup = $derived(!block && canAddCleanup(graph.draft));

  function addPosition(type: string, after: string | undefined): Point {
    if (type === CLEANUP_ENTRY_TYPE) return cleanupEntryPosition(graph.draft);
    if (after) return positionAfter(graph.draft, after);
    const last = graph.draft.nodes.at(-1);
    return { x: last ? last.position.x + 64 : 0, y: last ? last.position.y + 96 : 0 };
  }

  function add(type: string, call?: WorkflowBlock): void {
    paletteOpen = false;
    // The clean-up's entry follows nothing: it starts its own group to the right of the graph.
    const after = type === CLEANUP_ENTRY_TYPE ? undefined : addAfter;
    const position = addPosition(type, after);
    const { definition, id } = addNode(graph.draft, type, { position, words: newNodeWords(copy, i18n.locale), block: call, ...(after ? { after } : {}) });
    changeGraph(layoutIfCrowded(definition));
    select(id);
  }

  function insert(edgeId: string, type: string, call?: WorkflowBlock): void {
    const result = insertBetween(graph.draft, edgeId, type, newNodeWords(copy, i18n.locale), call);
    if (!result) return;
    changeGraph(result.definition);
    select(result.id);
  }

  function remove(nodeIds: string[], edgeIds: string[]): void {
    let next = graph.draft;
    if (nodeIds.length > 0) next = removeNodes(next, nodeIds);
    if (edgeIds.length > 0) next = removeEdges(next, edgeIds);
    changeGraph(next);
    if (editor.selected && nodeIds.includes(editor.selected)) editor.selected = null;
    if (panelNode && nodeIds.includes(panelNode)) {
      panelNode = null;
      opened = null;
    }
  }

  function tidy(): void {
    changeGraph(autoLayout(graph.draft));
    fitKey++;
  }

  /**
   * Saves, asking first when an approval names someone who has left the organization: the server
   * refuses such a save, so the confirm offers to remove them and save. The member list is read
   * fresh here; when it cannot be read, the save goes ahead and the server's refusal says why.
   */
  async function save(): Promise<void> {
    if (!canSave) return;
    saving = true;
    try {
      if (namesApprovers(editor.draft)) {
        const members = await workflowsApi.members().catch(() => null);
        const left = members ? leftApprovers(editor.draft, members) : [];
        if (left.length > 0) {
          leftApproverIds = left;
          leftApproversOpen = true;
          return;
        }
      }
      await store();
    } finally {
      saving = false;
    }
  }

  async function removeLeftAndSave(): Promise<void> {
    if (updated.current) return;
    change(withoutApprovers(editor.draft, leftApproverIds));
    leftApproverIds = [];
    saving = true;
    try {
      await store();
    } finally {
      saving = false;
    }
  }

  async function store(): Promise<void> {
    try {
      const id = detail.id;
      const draft = editor.draft;
      if (await updated.check() || updated.current || !editable || detail.id !== id || editor.draft !== draft) return;
      const saved = await workflowsApi.save(id, draft);
      detail = saved;
      editor.commit(saved.definition);
      if (panelNode) opened = editor.draft;
      toast.success(fmt(copy.editor.saved, { version: saved.currentVersion }), toastPlace);
      await Promise.all([invalidate("app:workflow"), invalidate("app:workflows")]);
      listKey++;
    } catch (cause) {
      const words = workflowErrorWords(cause, copy, "", editor.draft);
      toast.error(words.text, { ...toastPlace, ...(words.detail ? { description: words.detail } : {}) });
    }
  }

  // The page stays open while runs go on: one of them can pause the workflow, and others can switch it.
  const switching = followSwitch({ id: () => detail.id, read: workflowsApi.get, show: (read) => (detail = withSwitch(detail, read)) });
  onMount(() => shell.feed.onWorkflowsChanged(() => void switching.changed()));

  async function setEnabled(enabled: boolean): Promise<void> {
    try {
      const next = await workflowsApi.setEnabled(detail.id, enabled);
      switching.pressed();
      detail = withSwitch(detail, next);
      toast.success(fmt(enabled ? copy.turnedOn : copy.turnedOff, { name: detail.name }), toastPlace);
    } catch (cause) {
      toast.error(workflowError(cause, copy), toastPlace);
    }
  }

  function keydown(event: KeyboardEvent): void {
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "s") {
      event.preventDefault();
      void save();
    }
  }

  beforeNavigate((navigation) => {
    if (leaving || (!editor.dirty && !earlier)) return;
    if (navigation.willUnload) {
      navigation.cancel();
      return;
    }
    if (!navigation.to) return;
    navigation.cancel();
    leaveTo = navigation.to.url;
    leaveOpen = true;
  });

  async function leave(): Promise<boolean> {
    const to = leaveTo;
    if (!to) return true;
    leaving = true;
    await goto(to);
    leaving = false;
    return true;
  }
  const canSave = $derived(editable && !updated.current && !saving && editor.dirty && editor.issues.length === 0);
  /** Moves when this page changed a workflow, so the list beside it reads again. */
  let listKey = $state(0);
</script>

<svelte:head><title>{detail.name} · {copy.title} · PDMux</title></svelte:head>
<svelte:window onkeydown={keydown} />

<!--
  The tabs wrap the whole page so their list can sit in the header. Below the shell's phone
  width the header wraps: the first row keeps back, title and actions (44px), the tabs take
  a row of their own (36px), and the canvas starts at 80px.
-->
<div class="flex h-full min-h-0" data-pdmux-region="page">
<WorkflowListColumn current={detail.id} reloadKey={runsKey + listKey} view={tab === "editor" ? null : tab} />
<Tabs.Root bind:value={() => tab, (next) => show(next as EditorTab)} class="flex h-full min-h-0 min-w-0 flex-1 flex-col gap-0" data-testid="workflow-editor-page">
  <header
    bind:this={headerEl}
    class="flex shrink-0 flex-wrap items-center gap-x-1 border-b pl-1 min-[900px]:h-12 min-[900px]:flex-nowrap min-[900px]:gap-x-2 min-[900px]:pr-3 min-[900px]:pl-2"
    data-testid="workflow-editor-header"
  >
    <ListToggle />
    <Button href="/workflows" variant="ghost" size="icon" class="size-11 shrink-0 min-[900px]:size-8" aria-label={copy.editor.back} title={copy.editor.back} data-testid="workflow-back">
      <ChevronLeftIcon class="size-5 min-[900px]:size-4" aria-hidden="true" />
    </Button>
    <h1 bind:this={titleEl} class="h-11 min-w-0 flex-1 truncate text-base leading-[2.75rem] font-semibold min-[900px]:h-auto min-[900px]:flex-initial min-[900px]:leading-normal" title={editor.draft.name || detail.name} data-testid="workflow-editor-title">{editor.draft.name || detail.name}</h1>
    <span class="sr-only" data-testid="workflow-version">{fmt(copy.editor.version, { version: detail.currentVersion })}</span>
    <StatusChip kind={detail.enabled ? "success" : detail.paused ? "warning" : "idle"} class="hidden min-[900px]:inline-flex"><span data-testid="workflow-enabled-chip">{detail.enabled ? copy.editor.stateOn : detail.paused ? copy.selfPause.title : copy.editor.stateOff}</span></StatusChip>
    <div class="order-last flex h-[35px] w-full items-stretch border-t px-3 min-[900px]:order-none min-[900px]:ml-3 min-[900px]:h-12 min-[900px]:w-auto min-[900px]:border-0 min-[900px]:px-0">
      <!-- Four names need the room between them on the narrowest phone. -->
      <Tabs.List class="h-full rounded-none bg-transparent p-0 {withIssues ? 'gap-3 min-[400px]:gap-5' : 'gap-5'}">
        {@render tabTrigger("editor", PenLineIcon, copy.editor.tabs.editor, false)}
        {@render tabTrigger("runs", HistoryIcon, copy.editor.tabs.runs, false)}
        {#if withIssues}{@render tabTrigger("issues", TicketIcon, copy.editor.tabs.issues, false)}{/if}
        {@render tabTrigger("settings", SettingsIcon, copy.editor.tabs.settings, shownIndex.general.length > 0)}
      </Tabs.List>
    </div>
    {#if !phone.current}
      <!-- Never narrower than its chips: what does not fit shows on the row, and the row folds it. -->
      <div class="flex min-w-0 items-center gap-1.5 min-[900px]:shrink-0">
        {@render notices()}
      </div>
    {/if}
    <div class="ml-auto flex shrink-0 items-center gap-1 min-[900px]:gap-2">
      {#if access.trace}
        <Button variant="outline" class={[ACTION, bare && BARE]} title={bare ? copy.trace.open : undefined} onclick={() => (traceOpen ? closeTrace() : openTrace())} aria-pressed={traceOpen} data-testid="workflow-trace">
          <RouteIcon class="size-4" aria-hidden="true" /><span class={bare ? "sr-only" : ""}>{copy.trace.open}</span>
        </Button>
      {/if}
      {#if access.run && !editable}
        <Button variant="outline" class={[ACTION, bare && BARE]} title={bare ? copy.actions.run : undefined} onclick={() => (runOpen = true)} data-testid="workflow-start-run">
          <PlayIcon class="size-4" aria-hidden="true" /><span class={bare ? "sr-only" : ""}>{copy.actions.run}</span>
        </Button>
      {/if}
      {#if editable}
        <Button variant="outline" class={[ACTION, bare && BARE]} disabled={editor.dirty} title={editor.dirty ? copy.editor.saveFirst : bare ? copy.editor.testRun : undefined} onclick={() => (runOpen = true)} data-testid="workflow-test-run">
          <PlayIcon class="size-4" aria-hidden="true" /><span class={bare ? "sr-only" : ""}>{copy.editor.testRun}</span>
        </Button>
        <!--
          Save is the page's one filled button, and only when there is something to save: idle it
          always wears the same disabled outline. With the node panel open, Apply is the filled one.
        -->
        <Button variant={canSave && !panelNode && !traceOpen && !block ? "default" : "outline"} class="tap-area pointer-coarse:h-9" disabled={!canSave} onclick={save} data-testid="workflow-save">
          {saving ? copy.editor.saving : copy.editor.save}
        </Button>
      {/if}
      {#if !team || (access.run && phone.current)}
      <DropdownMenu.Root>
        <DropdownMenu.Trigger>
          {#snippet child({ props })}
            <Button {...props} variant="ghost" size="icon" class="size-11 min-[900px]:size-8" aria-label={copy.editor.more} title={copy.editor.more} data-testid="workflow-more">
              <EllipsisIcon class="size-4" aria-hidden="true" />
            </Button>
          {/snippet}
        </DropdownMenu.Trigger>
        <DropdownMenu.Content align="end" class="min-w-48">
          <DropdownMenu.Label class="text-muted-foreground flex items-center gap-2 text-xs font-normal"><PopupIcon icon={TagIcon} /><span>{fmt(copy.editor.version, { version: detail.currentVersion })}</span></DropdownMenu.Label>
          <DropdownMenu.Separator />
          {#if access.trace}
            <DropdownMenu.Item class="min-[900px]:hidden" onSelect={() => (traceOpen ? closeTrace() : openTrace())} data-testid="workflow-trace-menu"><PopupIcon icon={RouteIcon} />{copy.trace.open}</DropdownMenu.Item>
          {/if}
          {#if editable}
            <DropdownMenu.Item class="min-[900px]:hidden" disabled={editor.dirty} onSelect={() => (runOpen = true)} data-testid="workflow-test-run-menu"><PopupIcon icon={PlayIcon} />{copy.editor.testRun}</DropdownMenu.Item>
          {:else if access.run}
            <DropdownMenu.Item class="min-[900px]:hidden" onSelect={() => (runOpen = true)} data-testid="workflow-start-run-menu"><PopupIcon icon={PlayIcon} />{copy.actions.run}</DropdownMenu.Item>
          {/if}
          {#if editable}
            <DropdownMenu.Item onSelect={() => { const first = editor.draft.blocks?.[0]; if (first) chooseBlock(first.id); else createBlock(); show("editor"); }} data-testid="workflow-blocks">
              <PopupIcon icon={BlocksIcon} />{editor.draft.blocks?.length ? copy.blocks.title : copy.blocks.create}
            </DropdownMenu.Item>
          {/if}
          {#if access.json}
            <DropdownMenu.Item onSelect={() => (jsonOpen = true)} data-testid="workflow-json-open"><PopupIcon icon={BracesIcon} />{copy.editor.json}</DropdownMenu.Item>
          {/if}
        </DropdownMenu.Content>
      </DropdownMenu.Root>
      {/if}
    </div>
  </header>

  {#if updated.current || earlier}
    <div class="flex shrink-0 flex-wrap items-center gap-2 border-b bg-muted px-3 py-2 text-sm" role="alert" data-testid="workflow-upgrade">
      {#if earlier}
        <span class="min-w-0 flex-1 basis-64">{copy.editor.draftConflict}</span>
        <Button variant="outline" class="pointer-coarse:min-h-11" onclick={downloadEarlier} data-testid="workflow-download-draft">{copy.editor.downloadDraft}</Button>
      {:else}
        <span class="min-w-0 flex-1 basis-64">{storageFailed ? copy.editor.draftStorageFailed : copy.editor.outdated}</span>
        <Button variant="outline" class="pointer-coarse:min-h-11" disabled={saving} onclick={reloadEditor} data-testid="workflow-reload">{editor.dirty ? copy.editor.reloadDraft : copy.editor.reloadPage}</Button>
      {/if}
    </div>
  {/if}

  <WorkflowPaused workflow={detail} place="page" onEnable={editable ? () => setEnabled(true) : undefined} />

  <!-- A phone has no room for the notices in the header's first row; they sit over the canvas instead. -->
  <Tabs.Content value="editor" class="relative flex min-h-0 flex-1 flex-col min-[900px]:flex-row">
    <div class="relative min-h-0 min-w-0 flex-1" data-testid="workflow-canvas-frame">
      {#key block?.id ?? tracingCalls}
      <WorkflowCanvas
        definition={tracingCalls ? editor.expanded : graph.draft}
        issues={shownIndex}
        editable={editable && !tracingCalls}
        {fitKey}
        {reveal}
        statuses={marks}
        zoomCard={!(phone.current && (panelNode || traceOpen || block))}
        tools={editable && !tracingCalls ? canvasTools : undefined}
        arranged={arranged}
        crowded={crowdedCount}
        onTidy={tidy}
        onNodeClick={tracingCalls ? undefined : select}
        onPaneClick={() => (editor.selected = null)}
        onConnect={(from, to) => changeGraph(connect(graph.draft, from, to))}
        onMove={(positions) => changeGraph(moveNodes(graph.draft, positions))}
        onDelete={remove}
        onInsert={insert}
        onEdgeCondition={(edgeId, when) => changeGraph(setEdgeCondition(graph.draft, edgeId, when))}
        onEdgeMain={(edgeId, on) => changeGraph(setEdgeMain(graph.draft, edgeId, on))}
      />
      {/key}
      <!-- ⚠ Not while the node panel is open: the panel shrinks the canvas to a strip and the chips then sit on a card's title. Save's state says the same. -->
      {#if phone.current && !panelNode && !traceOpen}
        <div class="pointer-events-none absolute top-2 right-2 flex flex-wrap justify-end gap-1.5 [&>*]:pointer-events-auto">
          {@render notices()}
        </div>
      {/if}
    </div>
    {#if traceOpen}
      <TracePanel workflowId={detail.id} source={editor.draft} definition={tracingCalls ? editor.expanded : editor.draft} dirty={editor.dirty} placement={phone.current ? "bottom" : "side"} onClose={closeTrace} onResult={(result) => (traceResult = result)} />
    {:else if panelNode}
      <NodePanel
        editor={graph}
        onEditBlock={chooseBlock}
        notice={block ? fmt(copy.blocks.editing, { name: block.name || block.id }) : undefined}
        nodeId={panelNode}
        hosts={data.hosts}
        {editable}
        canManage={access.manage}
        enabledAt={detail.enabledAt}
        withheld={team ? WITHHELD_FROM_TEAM : undefined}
        workflow={access.nodeRun && !block ? { id: detail.id, onChanged: (listener) => shell.feed.onWorkflowsChanged(listener) } : undefined}
        workflowId={block ? undefined : detail.id}
        placement={phone.current ? "bottom" : "side"}
        onDeleteNode={(id) => remove([id], [])}
        onCancel={cancelPanel}
        onApply={closePanel}
      />
    {:else if block}
      {#key block.id}
        <BlockPanel {block} document={editor.draft} phone={phone.current} onChoose={chooseBlock} onCreate={createBlock}
          onChange={(next) => change(setBlock(editor.draft, next))}
          onDelete={() => { if (block) change(deleteBlock(editor.draft, block.id)); chooseBlock(null); }}
          onClose={() => chooseBlock(null)} />
      {/key}
    {/if}
  </Tabs.Content>

  <Tabs.Content value="runs" class="min-h-0 flex-1 overflow-y-auto p-4">
    <WorkflowRuns workflowId={detail.id} reloadKey={runsKey} />
  </Tabs.Content>

  <Tabs.Content value="issues" class="flex min-h-0 flex-1 flex-col">
    <!-- Read only once it is asked for, and for this workflow alone: the list beside the page changes the workflow under it. -->
    {#if tab === "issues"}
      {#key detail.id}
        <WorkflowIssues workflowId={detail.id} definition={detail.definition} mayForget={editable} stacked={phone.current} openKey={issueKey} onOpen={(key) => show("issues", key)} />
      {/key}
    {/if}
  </Tabs.Content>

  <Tabs.Content value="settings" class="min-h-0 flex-1 overflow-y-auto p-4">
    <WorkflowSettings {editor} {detail} hosts={data.hosts} {editable} canManage={access.manage} withheld={team ? WITHHELD_FROM_TEAM : undefined} onEnabledChange={setEnabled} />
  </Tabs.Content>
</Tabs.Root>
</div>

<!-- ⚠ ON TOUCH THE HIT AREA IS 44px, AND IT REACHES DOWN, NOT UP. The tab is drawn 34px so the
     canvas starts at 80px (TC-PDFLOW-043). Above it are back, save and more, each 44px from the
     top of the screen, so the area starts on the row's top border (-1px) and runs 44px down into
     the canvas's top-2 margin: it ends where the phone notices start and 3px above the canvas
     tools. `tap-area` grows both ways and would cover 4px of back and save. -->
{#snippet tabTrigger(value: string, Icon: typeof PenLineIcon, label: string, flagged: boolean)}
  <Tabs.Trigger
    {value}
    class="text-muted-foreground data-[state=active]:text-foreground data-[state=active]:border-foreground h-full flex-none rounded-none border-0 border-b-2 border-transparent px-0 text-ui data-[state=active]:bg-transparent data-[state=active]:shadow-none dark:data-[state=active]:bg-transparent pointer-coarse:relative pointer-coarse:z-10 pointer-coarse:after:absolute pointer-coarse:after:inset-x-0 pointer-coarse:after:-top-px pointer-coarse:after:h-11"
    data-testid={`workflow-tab-${value}`}
  >
    <Icon aria-hidden="true" />{label}
    {#if flagged}<CircleAlertIcon class="text-status-danger size-3.5" aria-hidden="true" />{/if}
  </Tabs.Trigger>
{/snippet}

{#snippet findings(testid: string, kind: "danger" | "warning", label: string, found: Array<{ issue: WorkflowIssue; words: string }>, open: { get: () => boolean; set: (next: boolean) => void })}
  <!-- Folded, the count stays and the words are the button's name; a warning then needs a shape of its own. -->
  {@const short = fold >= HEADER_FOLD.counts}
  <Popover.Root bind:open={open.get, open.set}>
    <Popover.Trigger>
      {#snippet child({ props })}
        <button {...props} class={["rounded-md focus-visible:ring-ring/50 outline-none focus-visible:ring-3 pointer-coarse:min-h-11", short && "pointer-coarse:min-w-11"]} aria-label={label} title={short ? label : undefined} data-testid={testid} data-count={found.length}>
          <StatusChip {kind} icon={short && kind === "warning" ? TriangleAlertIcon : CircleAlertIcon}>{#if short}<span aria-hidden="true">{found.length}</span>{:else}{label}{/if}</StatusChip>
        </button>
      {/snippet}
    </Popover.Trigger>
    <Popover.Content align="start" class="max-h-[min(20rem,var(--bits-popover-content-available-height))] w-80 max-w-[calc(100vw-1rem)] overflow-y-auto p-2" data-testid={`${testid}-list`}>
      <ul class="grid gap-1">
        {#each found as { issue, words }, index (index)}
          <li>
            <Button
              variant="ghost"
              size="sm"
              class="h-auto w-full justify-start py-1 text-left font-normal whitespace-normal"
              onclick={() => showIssue(issue)}
            >
              <span class="grid min-w-0 gap-0.5">
                <span class="text-muted-foreground font-mono text-2xs">{issue.nodeId ?? issue.edgeId ?? issue.path}</span>
                <span class="text-xs wrap-anywhere">{words}</span>
              </span>
            </Button>
          </li>
        {/each}
      </ul>
    </Popover.Content>
  </Popover.Root>
{/snippet}

<!-- Notices are states, not actions: chips, never a row of their own (2026-12 redesign). -->
{#snippet notices()}
  {#if issues.length > 0}
    {@render findings("workflow-problems", "danger", problemsLabel, issues.map((issue) => ({ issue, words: issueText(issue, copy) })), { get: () => problemsOpen, set: (next) => (problemsOpen = next) })}
  {/if}
  {#if warnings.length > 0}
    {@render findings("workflow-warnings", "warning", warningsLabel, warnings.map((one) => ({ issue: { path: "", code: one.code, message: "", nodeId: one.nodeId }, words: fmt(copy.editor.warningText[one.code], { name: warningName(one, editor.expanded, i18n.locale) }) })), { get: () => warningsOpen, set: (next) => (warningsOpen = next) })}
  {/if}
  {#if editor.dirty}
    {@const short = fold >= HEADER_FOLD.unsaved}
    <span class="inline-flex" title={short ? copy.editor.unsaved : undefined}><StatusChip kind="warning" icon={short ? SaveOffIcon : undefined}><span class={short ? "sr-only" : ""} data-testid="workflow-dirty">{copy.editor.unsaved}</span></StatusChip></span>
  {/if}
  {#if !editable}
    {@const short = fold >= HEADER_FOLD.reader}
    <span title={copy.editor.readOnly} data-testid="workflow-readonly"><StatusChip kind="idle" icon={short ? EyeIcon : undefined}><span class={short ? "sr-only" : ""}>{copy.editor.readOnlyChip}</span></StatusChip></span>
  {/if}
  {#if team}<span class={["contents", fold >= HEADER_FOLD.reader && SHARE_ICON]}><ShareBadge sharing={sharingOf(detail)} testId="workflow-share" /></span>{/if}
{/snippet}

<!-- The graph's own tools: a floating card at the canvas's top-left. -->
{#snippet canvasTools()}
  <Popover.Root bind:open={paletteOpen}>
    <Popover.Trigger>
      {#snippet child({ props })}
        <Button {...props} variant="ghost" size="icon" class="pointer-coarse:size-11" aria-label={copy.editor.addNode} title={copy.editor.addNode} data-testid="workflow-add-node"><PlusIcon class="size-4" aria-hidden="true" /></Button>
      {/snippet}
    </Popover.Trigger>
    <Popover.Content align="start" class="w-72 p-1 max-h-[min(60dvh,var(--bits-popover-content-available-height))] overflow-y-auto" data-testid="workflow-add-node-menu">
      <NodePalette blocks={graph.draft.blocks} triggers={!block} cleanup={addCleanup && !addKinds} only={addKinds} note={addKinds === REPEAT_STEP_TYPES ? "repeat" : "cleanup"} onPick={add} />
    </Popover.Content>
  </Popover.Root>
  {#if !arranged}
    <Button variant="ghost" size="icon" class="pointer-coarse:size-11" aria-label={copy.editor.tidy} title={copy.editor.tidy} onclick={tidy} data-testid="workflow-tidy"><WandSparklesIcon class="size-4" aria-hidden="true" /></Button>
  {/if}
{/snippet}

{#if access.json}<JsonDialog bind:open={jsonOpen} definition={editor.draft} {editable} onApply={(next) => { chooseBlock(null); change(next); }} />{/if}
<RunDialog bind:open={runOpen} workflowId={detail.id} name={detail.name} inputs={detail.definition.inputs} definition={detail.definition} onStarted={() => { runsKey++; show("runs"); }} />
<ConfirmDialog
  bind:open={leftApproversOpen}
  title={copy.editor.approversLeftTitle}
  warning={fmt(copy.editor.approversLeftWarning, { count: leftApproverIds.length })}
  confirmLabel={copy.editor.approversLeftConfirm}
  testId="workflow-approvers-left"
  onConfirm={removeLeftAndSave}
/>
<ConfirmDialog
  bind:open={leaveOpen}
  title={copy.editor.leaveTitle}
  warning={copy.editor.leaveWarning}
  confirmLabel={copy.editor.leave}
  testId="workflow-leave"
  onConfirm={leave}
/>
