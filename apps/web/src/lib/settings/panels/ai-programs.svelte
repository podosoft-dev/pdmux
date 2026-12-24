<script lang="ts">
  import AppWindowIcon from "@lucide/svelte/icons/app-window";
  import ShapesIcon from "@lucide/svelte/icons/shapes";
  import SlidersHorizontalIcon from "@lucide/svelte/icons/sliders-horizontal";
  import TerminalIcon from "@lucide/svelte/icons/terminal";
  /**
   * The AI programs a workflow can start in this scope: the built-in ones the agent
   * ships with, and the ones an administrator defined. A built-in row is read-only; its
   * action writes a definition with the same id, which replaces how the built-in starts
   * on every host, and deleting that definition restores the built-in.
   *
   * Changes apply at once (each is its own request), like host and token actions in
   * this dialog; the dialog's Save does not cover them.
   */
  import type { ProgramCaps } from "@pdmux/core";
  import PlusIcon from "@lucide/svelte/icons/plus";
  import PencilIcon from "@lucide/svelte/icons/pencil";
  import Trash2Icon from "@lucide/svelte/icons/trash-2";
  import RotateCcwIcon from "@lucide/svelte/icons/rotate-ccw";
  import { onMount } from "svelte";
  import { toast } from "svelte-sonner";
  import DataTable, { type SortState } from "#lib/components/data-table.svelte";
  import { Badge } from "#lib/components/ui/badge/index.js";
  import { Button } from "#lib/components/ui/button/index.js";
  import { useSettings } from "../settings-state.svelte.js";
  import ConfirmFrame from "#lib/popups/confirm-frame.svelte";
  import ConfirmActions from "#lib/popups/confirm-actions.svelte";
  import * as Table from "#lib/components/ui/table/index.js";
  import LabelIcon from "#lib/components/label-icon.svelte";
  import InfoHint from "#lib/dashboard/components/info-hint.svelte";
  import { fmt, getI18n } from "#lib/i18n/index.js";
  import { aiProgramsApi, blankSpec, builtinSpec, type AiProgramRow } from "#lib/workflows/programs.js";
  import AiProgramDialog from "../ai-program-dialog.svelte";

  let { canManage, onEditing, onChanged }: { canManage: boolean; onEditing?: (on: boolean) => void; onChanged?: () => void } = $props();
  const i18n = getI18n();
  const copy = $derived(i18n.t.aiPrograms);

  let rows = $state<AiProgramRow[]>([]);
  let catalog = $state<ProgramCaps[]>([]);
  let loading = $state(true);
  let failed = $state(false);
  let sort = $state<SortState | null>(null);
  let page = $state(1);
  let editing = $state<{ row: AiProgramRow | null; spec: ReturnType<typeof blankSpec>; builtin: boolean } | null>(null);
  let dialogOpen = $state(false);
  const settings = useSettings();
  // The window's own footer gives way while the editor (with its Cancel and Save) is drawn here.
  $effect(() => {
    const on = Boolean(editing && dialogOpen);
    onEditing?.(on);
    if (!on) return;
    settings?.setSubpage(true);
    return () => settings?.setSubpage(false);
  });
  let removing = $state<{ row: AiProgramRow; caps: ProgramCaps } | null>(null);
  let busy = $state(false);

  async function load(): Promise<void> {
    try {
      const view = await aiProgramsApi.list();
      rows = view.programs;
      catalog = view.catalog;
      failed = false;
    } catch {
      failed = true;
    } finally {
      loading = false;
    }
  }
  onMount(() => void load());

  const rowOf = (id: string): AiProgramRow | undefined => rows.find((row) => row.spec.id === id);

  function options(caps: ProgramCaps): string[] {
    const out: string[] = [];
    if (caps.model) out.push(copy.options.model);
    if (caps.effort) out.push(copy.options.effort);
    if (caps.permissions.length > 0) out.push(copy.options.permissions);
    return out.length > 0 ? out : [copy.options.none];
  }

  function commandOf(caps: ProgramCaps): string {
    return rowOf(caps.id)?.spec.command ?? caps.id;
  }

  function open(caps: ProgramCaps | null): void {
    const row = caps ? rowOf(caps.id) ?? null : null;
    const builtin = caps !== null && caps.source !== "custom";
    const spec = row?.spec ?? (caps ? (builtinSpec(caps.id) ?? blankSpec(caps.id, caps)) : blankSpec());
    editing = { row, spec, builtin };
    dialogOpen = true;
  }

  async function confirmRemove(): Promise<void> {
    if (!removing || busy) return;
    busy = true;
    const target = removing;
    try {
      await aiProgramsApi.remove(target.row.id);
      toast.success(fmt(copy.deleted, { program: target.caps.label }));
      removing = null;
      onChanged?.();
      await load();
    } catch {
      toast.error(copy.errors.other);
    } finally {
      busy = false;
    }
  }

  const columns = $derived([
    { key: "label", icon: AppWindowIcon, label: copy.columns.program, sortable: true },
    { key: "command", icon: TerminalIcon, label: copy.columns.command, hideBelow: "md" as const },
    { key: "options", icon: SlidersHorizontalIcon, label: copy.columns.options, hideBelow: "sm" as const },
    { key: "source", icon: ShapesIcon, label: copy.columns.source },
    { key: "actions", label: "" },
  ]);
</script>

{#if editing && dialogOpen}
  <AiProgramDialog inline bind:open={dialogOpen} initial={editing.spec} rowId={editing.row?.id ?? null} builtin={editing.builtin} onSaved={() => { onChanged?.(); void load(); }} />
{:else}
<div class="flex min-h-0 flex-col gap-4 p-4 sm:p-6" data-testid="ai-programs">
  <div class="flex min-h-8 min-w-0 items-center justify-between gap-3">
    <div class="flex min-w-0 items-center gap-1">
      <h3 class="flex min-w-0 items-center gap-2 text-sm font-semibold"><LabelIcon icon={AppWindowIcon} size="section" />{copy.title}</h3>
      <span class="-my-3 inline-flex pointer-coarse:my-0"><InfoHint label={copy.title} text={copy.description} /></span>
    </div>
    {#if canManage}
      <Button variant="outline" class="tap-target shrink-0" size="sm" onclick={() => open(null)} data-testid="ai-program-add"><PlusIcon class="size-4" />{copy.add}</Button>
    {/if}
  </div>
  {#if !canManage}<p class="text-muted-foreground text-sm" data-testid="ai-programs-read-only">{copy.readOnly}</p>{/if}
  {#if loading}
    <p class="text-muted-foreground text-sm">…</p>
  {:else if failed}
    <p class="text-status-danger text-sm" role="alert">{copy.loadFailed}</p>
  {:else}
    <DataTable {columns} rows={catalog} getKey={(caps) => caps.id} empty="" bind:sort bind:page perPage={0} ariaLabel={copy.title}>
      {#snippet row(caps, context)}
        <Table.Cell class="font-medium" data-testid={`ai-program-row-${caps.id}`}>
          <div class="flex min-w-0 flex-col">
            <span class="truncate">{caps.label}</span>
            <code class="text-muted-foreground font-mono text-xs">{caps.id}</code>
          </div>
        </Table.Cell>
        <Table.Cell class={context.cellClass("command")}><code class="bg-muted rounded px-1.5 py-0.5 font-mono text-xs">{commandOf(caps)}</code></Table.Cell>
        <Table.Cell class="text-muted-foreground text-xs {context.cellClass('options')}">
          {options(caps).join(" · ")}
          {#if !caps.startable}<Badge variant="destructive" class="ml-1">{copy.notStartable}</Badge>
          {:else if !caps.detects}<Badge variant="outline" class="ml-1">{copy.notDetected}</Badge>{/if}
        </Table.Cell>
        <Table.Cell><Badge variant={caps.source === "builtin" ? "secondary" : "outline"} data-testid={`ai-program-source-${caps.id}`}>{copy.source[caps.source]}</Badge></Table.Cell>
        <Table.Cell class="text-right whitespace-nowrap">
          {#if canManage}
            {@const row = rowOf(caps.id)}
            <Button variant="ghost" size="icon" class="size-8 pointer-coarse:size-11" onclick={() => open(caps)} aria-label={fmt(caps.source === "builtin" ? copy.customize : copy.edit, { program: caps.label })} title={fmt(caps.source === "builtin" ? copy.customize : copy.edit, { program: caps.label })} data-testid={`ai-program-edit-${caps.id}`}>
              <PencilIcon class="size-4" />
            </Button>
            {#if row}
              <Button variant="ghost" size="icon" class="size-8 pointer-coarse:size-11" onclick={() => (removing = { row, caps })} aria-label={fmt(caps.source === "override" ? copy.reset : copy.delete, { program: caps.label })} title={fmt(caps.source === "override" ? copy.reset : copy.delete, { program: caps.label })} data-testid={`ai-program-delete-${caps.id}`}>
                {#if caps.source === "override"}<RotateCcwIcon class="size-4" />{:else}<Trash2Icon class="size-4" />{/if}
              </Button>
            {/if}
          {/if}
        </Table.Cell>
      {/snippet}
    </DataTable>
  {/if}
</div>



{/if}

<ConfirmFrame
  bind:open={() => removing !== null, (next) => { if (!next && !busy) removing = null; }}
  title={fmt(removing?.caps.source === "override" ? copy.reset : copy.deleteTitle, { program: removing?.caps.label ?? "" })}
  description={removing?.caps.source === "override" ? copy.resetWarning : copy.deleteWarning}
  testId="ai-program-delete-dialog"
  {busy}
>
  <ConfirmActions
    label={removing?.caps.source === "override" ? fmt(copy.reset, { program: removing.caps.label }) : copy.confirmDelete}
    {busy}
    cancelLabel={copy.cancel}
    testId="ai-program-delete-confirm"
    onCancel={() => (removing = null)}
    onConfirm={() => void confirmRemove()}
  />
</ConfirmFrame>
