<script lang="ts">
  import LabelIcon from "#lib/components/label-icon.svelte";
  /**
   * One workflow: the graph editor, its runs and its settings.
   *
   * Everything edits one draft (`WorkflowEditor`); the graph, the node sheet, the
   * settings tab and the JSON view are views of it, and `parseWorkflow` — the function
   * the API runs on save — judges it on every change. Save sends the draft as the next
   * version and is off while the parser has anything to say, so a save the server would
   * refuse is not offered.
   */
  import { beforeNavigate, goto, invalidate } from "$app/navigation";
  import { page } from "$app/state";
  import { untrack } from "svelte";
  import { toast } from "svelte-sonner";
  import ArrowLeftIcon from "@lucide/svelte/icons/arrow-left";
  import HistoryIcon from "@lucide/svelte/icons/history";
  import PenLineIcon from "@lucide/svelte/icons/pen-line";
  import SettingsIcon from "@lucide/svelte/icons/settings";
  import WorkflowIcon from "@lucide/svelte/icons/workflow";
  import BracesIcon from "@lucide/svelte/icons/braces";
  import CircleAlertIcon from "@lucide/svelte/icons/circle-alert";
  import LayoutGridIcon from "@lucide/svelte/icons/layout-grid";
  import PlayIcon from "@lucide/svelte/icons/play";
  import PlusIcon from "@lucide/svelte/icons/plus";
  import SaveIcon from "@lucide/svelte/icons/save";
  import type { WorkflowDefinition } from "@pdmux/core";
  import * as Alert from "#lib/components/ui/alert/index.js";
  import { Badge } from "#lib/components/ui/badge/index.js";
  import WorkflowListColumn from "#lib/workflows/components/workflow-list-column.svelte";
  import { Button } from "#lib/components/ui/button/index.js";
  import * as Popover from "#lib/components/ui/popover/index.js";
  import * as Tabs from "#lib/components/ui/tabs/index.js";
  import ConfirmDialog from "#lib/dashboard/components/confirm-dialog.svelte";
  import { fmt, getI18n } from "#lib/i18n/index.js";
  import { workflowsApi } from "#lib/workflows/api.js";
  import JsonDialog from "#lib/workflows/components/json-dialog.svelte";
  import NodePalette from "#lib/workflows/components/node-palette.svelte";
  import NodeSettingsSheet from "#lib/workflows/components/node-settings-sheet.svelte";
  import RunDialog from "#lib/workflows/components/run-dialog.svelte";
  import WorkflowCanvas from "#lib/workflows/components/workflow-canvas.svelte";
  import WorkflowRuns from "#lib/workflows/components/workflow-runs.svelte";
  import WorkflowSettings from "#lib/workflows/components/workflow-settings.svelte";
  import { WorkflowEditor } from "#lib/workflows/editor-state.svelte.js";
  import { addNode, autoLayout, connect, insertBetween, layoutIfCrowded, moveNodes, positionAfter, removeEdges, removeNodes, setEdgeCondition, type NodeWords, type Point } from "#lib/workflows/graph.js";
  import { issueText } from "#lib/workflows/node-form.js";
  import type { WorkflowDetail } from "#lib/workflows/types.js";
  import { workflowError } from "#lib/workflows/wording.js";
  import type { PageData } from "./$types";

  let { data }: { data: PageData } = $props();
  const i18n = getI18n();
  const copy = $derived(i18n.t.workflows);

  // The page owns the detail after load: a save answers with the next one.
  let detail = $state<WorkflowDetail>(untrack(() => data.workflow));
  const editor = new WorkflowEditor(untrack(() => data.workflow.definition), untrack(() => data.programs), untrack(() => data.connections));
  $effect(() => {
    const loaded = data.workflow;
    untrack(() => {
      if (loaded.id !== detail.id || (loaded.currentVersion !== detail.currentVersion && !editor.dirty)) {
        detail = loaded;
        editor.commit(loaded.definition);
      }
    });
  });

  const editable = $derived(detail.ownerId === data.user.id || data.canManage);
  const problemsLabel = $derived(editor.issues.length > 0 ? fmt(copy.editor.problemCount, { count: editor.issues.length }) : copy.editor.noProblems);
  // `?tab=runs` comes back from a run's screen to the list it was opened from.
  const requestedTab = untrack(() => page.url.searchParams.get("tab"));
  let tab = $state(requestedTab === "runs" || requestedTab === "settings" ? requestedTab : "editor");
  let sheetOpen = $state(false);
  let paletteOpen = $state(false);
  let problemsOpen = $state(false);
  let jsonOpen = $state(false);
  let runOpen = $state(false);
  let saving = $state(false);
  let fitKey = $state(0);
  let runsKey = $state(0);
  let leaveOpen = $state(false);
  let leaveTo = $state<URL | null>(null);
  let leaving = false;

  /**
   * Where this page's toasts go. The shell's toaster sits bottom-right, which is exactly
   * where the node sheet keeps its footer (delete, done) — a save from the keyboard while
   * the sheet was open covered those buttons. The shell already lifts its toasts over the
   * settings dialog's footer; the sheet is this page's own surface, so this page moves its
   * own toasts to the top while the sheet is open.
   */
  const toastPlace = $derived(sheetOpen ? { position: "top-center" as const } : {});

  function change(next: WorkflowDefinition): void {
    if (editable) editor.apply(next);
  }

  function select(id: string): void {
    editor.selected = id;
    sheetOpen = true;
  }

  /** A new approval's answers, in the language the person is editing in. */
  function newNodeWords(): NodeWords {
    return { approve: copy.sheet.defaultApprove, reject: copy.sheet.defaultReject };
  }

  function add(type: string): void {
    paletteOpen = false;
    const after = editor.selected && editor.node(editor.selected) ? editor.selected : undefined;
    const last = editor.draft.nodes.at(-1);
    const position: Point = after ? positionAfter(editor.draft, after) : { x: last ? last.position.x + 64 : 0, y: last ? last.position.y + 96 : 0 };
    const { definition, id } = addNode(editor.draft, type, { position, words: newNodeWords(), ...(after ? { after } : {}) });
    change(layoutIfCrowded(definition));
    select(id);
  }

  function insert(edgeId: string, type: string): void {
    const result = insertBetween(editor.draft, edgeId, type, newNodeWords());
    if (!result) return;
    change(result.definition);
    select(result.id);
  }

  function remove(nodeIds: string[], edgeIds: string[]): void {
    let next = editor.draft;
    if (nodeIds.length > 0) next = removeNodes(next, nodeIds);
    if (edgeIds.length > 0) next = removeEdges(next, edgeIds);
    change(next);
    if (editor.selected && nodeIds.includes(editor.selected)) {
      editor.selected = null;
      sheetOpen = false;
    }
  }

  function tidy(): void {
    change(autoLayout(editor.draft));
    fitKey++;
  }

  async function save(): Promise<void> {
    if (saving || !editor.dirty || editor.issues.length > 0) return;
    saving = true;
    try {
      const saved = await workflowsApi.save(detail.id, editor.draft);
      detail = saved;
      editor.commit(saved.definition);
      toast.success(fmt(copy.editor.saved, { version: saved.currentVersion }), toastPlace);
      await Promise.all([invalidate("app:workflow"), invalidate("app:workflows")]);
      listKey++;
    } catch (cause) {
      toast.error(workflowError(cause, copy), toastPlace);
    } finally {
      saving = false;
    }
  }

  async function setEnabled(enabled: boolean): Promise<void> {
    try {
      const next = await workflowsApi.setEnabled(detail.id, enabled);
      detail = { ...detail, enabled: next.enabled };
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
    if (leaving || !editor.dirty) return;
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
  /** Moves when this page changed a workflow, so the list beside it reads again. */
  let listKey = $state(0);
</script>

<svelte:head><title>{detail.name} · {copy.title} · PDMux</title></svelte:head>
<svelte:window onkeydown={keydown} />

<!-- Scrolls rather than clips when a short screen cannot fit the graph's minimum height. -->
<div class="flex h-full min-h-0" data-pdmux-region="page">
<WorkflowListColumn current={detail.id} reloadKey={runsKey + listKey} />
<div class="flex h-full min-h-0 min-w-0 flex-1 flex-col gap-3 overflow-y-auto p-3 sm:p-4" data-testid="workflow-editor-page">
  <!--
    Below `sm` the title has the first row to itself and the badges share the second with
    the actions, which drop their words there: on one row at 320px the title was squeezed
    to its first letter.
  -->
  <div class="flex shrink-0 flex-wrap items-center gap-2">
    <div class="flex min-w-0 basis-full items-center gap-2 sm:max-w-[55%] sm:basis-auto">
      <Button href="/workflows" variant="outline" size="sm" class="size-11 shrink-0 p-0 sm:h-7 sm:w-auto sm:px-2.5 pointer-coarse:h-11" aria-label={copy.editor.back} data-testid="workflow-back">
        <ArrowLeftIcon class="size-4" aria-hidden="true" /><span class="hidden sm:inline">{copy.editor.back}</span>
      </Button>
      <h1 class="flex min-w-0 items-center gap-2 text-lg font-semibold sm:text-xl" data-testid="workflow-editor-title"><LabelIcon icon={WorkflowIcon} size="page" class="size-5" /><span class="min-w-0 truncate">{editor.draft.name || detail.name}</span></h1>
    </div>
    <div class="flex min-w-0 items-center gap-2">
      <Badge variant="secondary" class="shrink-0" data-testid="workflow-version">{fmt(copy.editor.version, { version: detail.currentVersion })}</Badge>
      {#if editor.dirty}<Badge variant="outline" class="shrink-0" data-testid="workflow-dirty">{copy.editor.unsaved}</Badge>{/if}
    </div>
    <div class="ml-auto flex shrink-0 items-center gap-2">
      {#if editable}
        <Button variant="outline" size="sm" class="pointer-coarse:h-11" disabled={editor.dirty} title={editor.dirty ? copy.editor.saveFirst : undefined} aria-label={copy.editor.testRun} onclick={() => (runOpen = true)} data-testid="workflow-test-run">
          <PlayIcon class="size-4" aria-hidden="true" /><span class="hidden sm:inline">{copy.editor.testRun}</span>
        </Button>
        <Button size="sm" class="pointer-coarse:h-11" disabled={saving || !editor.dirty || editor.issues.length > 0} onclick={save} data-testid="workflow-save">
          <SaveIcon class="size-4" aria-hidden="true" />{saving ? copy.editor.saving : copy.editor.save}
        </Button>
      {/if}
    </div>
  </div>

  {#if !editable}
    <Alert.Root class="shrink-0" data-testid="workflow-readonly"><Alert.Description>{copy.editor.readOnly}</Alert.Description></Alert.Root>
  {/if}

  <Tabs.Root bind:value={tab} class="flex min-h-0 flex-1 flex-col">
    <Tabs.List class="shrink-0">
      <Tabs.Trigger value="editor" data-testid="workflow-tab-editor"><PenLineIcon aria-hidden="true" />{copy.editor.tabs.editor}</Tabs.Trigger>
      <Tabs.Trigger value="runs" data-testid="workflow-tab-runs"><HistoryIcon aria-hidden="true" />{copy.editor.tabs.runs}</Tabs.Trigger>
      <Tabs.Trigger value="settings" data-testid="workflow-tab-settings">
        <SettingsIcon aria-hidden="true" />{copy.editor.tabs.settings}
        {#if editor.index.general.length > 0}<CircleAlertIcon class="text-destructive size-3.5" aria-hidden="true" />{/if}
      </Tabs.Trigger>
    </Tabs.List>

    <Tabs.Content value="editor" class="flex min-h-0 flex-1 flex-col gap-2">
      <div class="flex shrink-0 flex-wrap items-center gap-2" data-testid="workflow-toolbar">
        {#if editable}
          <Popover.Root bind:open={paletteOpen}>
            <Popover.Trigger>
              {#snippet child({ props })}
                <Button {...props} size="sm" variant="outline" class="pointer-coarse:h-11" data-testid="workflow-add-node"><PlusIcon class="size-4" aria-hidden="true" />{copy.editor.addNode}</Button>
              {/snippet}
            </Popover.Trigger>
            <Popover.Content align="start" class="w-72 p-1 max-h-[min(60dvh,var(--bits-popover-content-available-height))] overflow-y-auto" data-testid="workflow-add-node-menu">
              <NodePalette onPick={add} />
            </Popover.Content>
          </Popover.Root>
          <Button size="sm" variant="outline" class="pointer-coarse:h-11" aria-label={copy.editor.tidy} title={copy.editor.tidy} onclick={tidy} data-testid="workflow-tidy"><LayoutGridIcon class="size-4" aria-hidden="true" /><span class="hidden sm:inline">{copy.editor.tidy}</span></Button>
        {/if}
        <Button size="sm" variant="outline" class="pointer-coarse:h-11" aria-label={copy.editor.json} title={copy.editor.json} onclick={() => (jsonOpen = true)} data-testid="workflow-json-open"><BracesIcon class="size-4" aria-hidden="true" /><span class="hidden sm:inline">{copy.editor.json}</span></Button>
        <Popover.Root bind:open={problemsOpen}>
          <Popover.Trigger>
            {#snippet child({ props })}
              <Button
                {...props}
                size="sm"
                variant={editor.issues.length > 0 ? "destructive" : "ghost"}
                class="pointer-coarse:h-11"
                aria-label={problemsLabel}
                data-testid="workflow-problems"
                data-count={editor.issues.length}
              >
                <CircleAlertIcon class="size-4" aria-hidden="true" /><span class="tabular-nums sm:hidden">{editor.issues.length}</span><span class="hidden sm:inline">{problemsLabel}</span>
              </Button>
            {/snippet}
          </Popover.Trigger>
          <Popover.Content align="start" class="max-h-[min(20rem,var(--bits-popover-content-available-height))] w-80 max-w-[calc(100vw-1rem)] overflow-y-auto p-2" data-testid="workflow-problems-list">
            {#if editor.issues.length === 0}
              <p class="text-muted-foreground text-sm">{copy.editor.noProblems}</p>
            {:else}
              <ul class="grid gap-1">
                {#each editor.issues as issue, index (index)}
                  <li>
                    <Button
                      variant="ghost"
                      size="sm"
                      class="h-auto w-full justify-start py-1 text-left font-normal whitespace-normal"
                      onclick={() => {
                        problemsOpen = false;
                        if (issue.nodeId) select(issue.nodeId);
                        else if (!issue.edgeId) tab = "settings";
                      }}
                    >
                      <span class="grid gap-0.5">
                        <span class="text-muted-foreground font-mono text-[0.6875rem]">{issue.nodeId ?? issue.edgeId ?? issue.path}</span>
                        <span class="text-xs">{issueText(issue, copy)}</span>
                      </span>
                    </Button>
                  </li>
                {/each}
              </ul>
            {/if}
          </Popover.Content>
        </Popover.Root>
      </div>
      <div class="bg-background min-h-80 flex-1 overflow-hidden rounded-md border" data-testid="workflow-canvas-frame">
        <WorkflowCanvas
          definition={editor.draft}
          issues={editor.index}
          {editable}
          {fitKey}
          onNodeClick={select}
          onPaneClick={() => (editor.selected = null)}
          onConnect={(from, to) => change(connect(editor.draft, from, to))}
          onMove={(positions) => change(moveNodes(editor.draft, positions))}
          onDelete={remove}
          onInsert={insert}
          onEdgeCondition={(edgeId, when) => change(setEdgeCondition(editor.draft, edgeId, when))}
        />
      </div>
    </Tabs.Content>

    <Tabs.Content value="runs" class="min-h-0 flex-1 overflow-y-auto">
      <WorkflowRuns workflowId={detail.id} reloadKey={runsKey} />
    </Tabs.Content>

    <Tabs.Content value="settings" class="min-h-0 flex-1 overflow-y-auto">
      <WorkflowSettings {editor} {detail} hosts={data.hosts} {editable} onEnabledChange={setEnabled} />
    </Tabs.Content>
  </Tabs.Root>
</div>

</div>

<NodeSettingsSheet bind:open={sheetOpen} {editor} nodeId={editor.selected} hosts={data.hosts} {editable} canManage={data.canManage} onDeleteNode={(id) => remove([id], [])} />
<JsonDialog bind:open={jsonOpen} definition={editor.draft} {editable} onApply={change} />
<RunDialog bind:open={runOpen} workflowId={detail.id} name={detail.name} inputs={detail.definition.inputs} onStarted={() => { runsKey++; tab = "runs"; }} />
<ConfirmDialog
  bind:open={leaveOpen}
  title={copy.editor.leaveTitle}
  warning={copy.editor.leaveWarning}
  confirmLabel={copy.editor.leave}
  testId="workflow-leave"
  onConfirm={leave}
/>
