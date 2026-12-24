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
   *
   * A CLI that pdmux can install has its version, its targets and how it stands on the hosts in the same row. Its hosts
   * and the form for the version take the list's place, like the editor. The desktop app installs none and shows none.
   */
  import { isAiCliId, type AiCliId, type AiCliInstallList, type AiCliInstallView, type ProgramCaps } from "@pdmux/core";
  import { aiCliApi } from "#lib/ai-cli-installs/api.js";
  import { removal, unsettled } from "#lib/ai-cli-installs/standing.js";
  import { aiCliFailure, summaryOf } from "#lib/ai-cli-installs/words.js";
  import { useShellState } from "#lib/dashboard/shell-state.svelte.ts";
  import DownloadIcon from "@lucide/svelte/icons/download";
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
  import CliDetails from "../ai-cli-details.svelte";
  import CliForm from "../ai-cli-form.svelte";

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
    // Whatever is drawn instead of the list has the tab to itself.
    onEditing?.(Boolean(editing && dialogOpen) || cli !== null);
    settings?.setSubpage(Boolean(editing && dialogOpen) || cli?.view === "form");
    return () => settings?.setSubpage(false);
  });

  // ---------------------------------------------------------------- the versions pdmux installs

  const cliCopy = $derived(i18n.t.aiCliInstalls);
  const shell = useShellState();
  /** While something is under way on a host the list is read again this often. */
  const REREAD_MS = 10_000;
  let installs = $state.raw<AiCliInstallList | null>(null);
  let installsFailed = $state(false);
  let cli = $state<{ id: AiCliId; label: string; view: "details" | "form" } | null>(null);
  let stopping = $state(false);
  let retrying = $state(false);

  /** Answers of overlapping reads may come in any order: only the last one asked for counts. */
  let asked = 0;
  async function loadInstalls(): Promise<void> {
    const mine = ++asked;
    try {
      const answer = await aiCliApi.list();
      if (mine === asked) [installs, installsFailed] = [answer, false];
    } catch {
      // What was read before stays: the page does not take back what it knew because one read failed.
      if (mine === asked) installsFailed = true;
    }
  }
  onMount(() => void loadInstalls());
  const waiting = $derived(installs !== null && cli?.view !== "form" && unsettled(installs, Date.now()));
  $effect(() => {
    if (!waiting) return;
    const timer = setInterval(() => { if (!document.hidden) void loadInstalls(); }, REREAD_MS);
    return () => clearInterval(timer);
  });

  const installOf = (id: string): AiCliInstallView | null => installs?.installs.find(({ programId }) => programId === id) ?? null;
  const removalOf = (id: string) => installs?.removing.find(({ programId }) => programId === id) ?? null;
  const current = $derived(cli ? installOf(cli.id) : null);
  const targetNames = (install: AiCliInstallView): string[] => install.targets.map((target) =>
    "tag" in target ? fmt(i18n.t.hostCredentials.tag, { tag: target.tag }) : (install.hosts.find(({ hostId }) => hostId === target.hostId)?.label ?? shell.feed.hosts.find(({ id }) => id === target.hostId)?.label ?? target.hostId));

  function openCli(caps: ProgramCaps, view: "details" | "form"): void {
    if (isAiCliId(caps.id)) cli = { id: caps.id, label: caps.label, view };
  }
  function closeForm(saved?: AiCliInstallView): void {
    if (saved && installs) installs = { ...installs, installs: [...installs.installs.filter(({ programId }) => programId !== saved.programId), saved] };
    // Back to where it was opened from: the hosts of a program that has a version, else the list.
    if (cli) cli = current || removalOf(cli.id) ? { ...cli, view: "details" } : null;
    void loadInstalls();
  }
  async function retry(hostId?: string): Promise<void> {
    if (!cli || retrying) return;
    retrying = true;
    try {
      await aiCliApi.apply(cli.id, hostId);
      toast.success(fmt(cliCopy.retried, { program: cli.label }));
    } catch (cause) {
      toast.error(aiCliFailure(cause, i18n.t));
    } finally {
      retrying = false;
      await loadInstalls();
    }
  }
  const leaving = $derived(removal(current?.hosts ?? [], new Set(shell.feed.hosts.filter((host) => host.connected).map(({ id }) => id))));
  async function stop(): Promise<void> {
    if (!cli || busy) return;
    busy = true;
    try {
      await aiCliApi.remove(cli.id);
      toast.success(fmt(cliCopy.stop.done, { program: cli.label }));
      [stopping, cli] = [false, null];
      await loadInstalls();
    } catch (cause) {
      toast.error(aiCliFailure(cause, i18n.t));
    } finally {
      busy = false;
    }
  }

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
    ...(installs ? [{ key: "installs", icon: DownloadIcon, label: cliCopy.column, hideBelow: "md" as const }] : []),
    { key: "command", icon: TerminalIcon, label: copy.columns.command, hideBelow: installs ? "lg" as const : "md" as const },
    { key: "options", icon: SlidersHorizontalIcon, label: copy.columns.options, hideBelow: installs ? "lg" as const : "sm" as const },
    { key: "source", icon: ShapesIcon, label: copy.columns.source },
    { key: "actions", label: "" },
  ]);
</script>

{#snippet notLoaded()}
  {#if installsFailed}
    <div class="flex flex-wrap items-center gap-3" data-testid="ai-cli-load-failed">
      <p class="text-status-danger text-sm" role="alert">{cliCopy.loadFailed}</p>
      <Button class="tap-target" variant="outline" size="sm" onclick={() => void loadInstalls()}>{cliCopy.reload}</Button>
    </div>
  {/if}
{/snippet}

{#snippet installed(caps: ProgramCaps)}
  {@const install = installOf(caps.id)}
  {@const left = install ? null : removalOf(caps.id)}
  {#if isAiCliId(caps.id) && (install || left || canManage)}
    <div class="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 whitespace-normal" data-testid={`ai-cli-row-${caps.id}`}>
      {#if install || left}
        <div class="text-ui flex min-w-0 flex-[1_1_9rem] flex-col">
          {#if install}
            <span class="font-medium">{install.version}</span>
            <span class="text-muted-foreground text-xs wrap-anywhere" data-testid="ai-cli-targets">{targetNames(install).join(", ") || cliCopy.noTargets}</span>
          {/if}
          <span class="text-xs" data-testid="ai-cli-summary">{#each summaryOf((install ?? left)?.hosts ?? [], i18n.t) as part, index (index)}<span class={["me-2 inline-block", part.tone]}>{part.text}</span>{/each}</span>
        </div>
        <Button class="tap-target" variant="outline" size="sm" aria-label={fmt(cliCopy.detailsOf, { program: caps.label })} onclick={() => openCli(caps, "details")} data-testid={`ai-cli-open-${caps.id}`}>{cliCopy.details}</Button>
      {:else}
        <Button class="tap-target" variant="outline" size="sm" aria-label={fmt(cliCopy.setVersionOf, { program: caps.label })} onclick={() => openCli(caps, "form")} data-testid={`ai-cli-open-${caps.id}`}>{cliCopy.setVersion}</Button>
      {/if}
    </div>
  {:else if isAiCliId(caps.id)}
    <span class="text-muted-foreground text-xs" data-testid={`ai-cli-row-${caps.id}`}>{cliCopy.none}</span>
  {/if}
{/snippet}

{#if editing && dialogOpen}
  <AiProgramDialog inline bind:open={dialogOpen} initial={editing.spec} rowId={editing.row?.id ?? null} builtin={editing.builtin} onSaved={() => { onChanged?.(); void load(); }} />
{:else if cli?.view === "form"}
  <CliForm programId={cli.id} program={cli.label} install={current} onClose={closeForm} />
{:else if cli}
  <CliDetails program={cli.label} install={current} removal={removalOf(cli.id)} {canManage} {targetNames} {notLoaded} busy={retrying} onBack={() => (cli = null)}
    onChange={() => { if (cli) cli = { ...cli, view: "form" }; }} onRetry={(hostId) => void retry(hostId)} onStop={() => (stopping = true)} />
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
  {@render notLoaded()}
  {#if loading}
    <p class="text-muted-foreground text-sm">…</p>
  {:else if failed}
    <p class="text-status-danger text-sm" role="alert">{copy.loadFailed}</p>
  {:else}
    <DataTable {columns} rows={catalog} getKey={(caps) => caps.id} empty="" bind:sort bind:page perPage={0} ariaLabel={copy.title} details={installs ? installed : undefined}>
      {#snippet row(caps, context)}
        <Table.Cell class="font-medium" data-testid={`ai-program-row-${caps.id}`}>
          <div class="flex min-w-0 flex-col">
            <span class="truncate">{caps.label}</span>
            <code class="text-muted-foreground font-mono text-xs">{caps.id}</code>
          </div>
        </Table.Cell>
        {#if installs}<Table.Cell class={context.cellClass("installs")}>{@render installed(caps)}</Table.Cell>{/if}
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
  bind:open={() => stopping, (next) => { if (!next && !busy) stopping = false; }}
  title={fmt(cliCopy.stop.title, { program: cli?.label ?? "" })}
  testId="ai-cli-stop-dialog"
  {busy}
>
  <ul class="flex list-disc flex-col gap-1.5 ps-5 text-sm" data-testid="ai-cli-stop-what">
    {#if leaving.now > 0}<li>{fmt(cliCopy.stop.now, { count: leaving.now })}</li>{/if}
    {#if leaving.later > 0}<li>{fmt(cliCopy.stop.later, { count: leaving.later })}</li>{/if}
    {#if leaving.now + leaving.later === 0}<li>{cliCopy.stop.nowhere}</li>{:else}<li>{cliCopy.stop.running}</li>{/if}
    <li>{cliCopy.facts.own}</li>
  </ul>
  <ConfirmActions label={cliCopy.stop.confirm} {busy} cancelLabel={cliCopy.form.cancel} testId="ai-cli-stop-confirm" onCancel={() => (stopping = false)} onConfirm={() => void stop()} />
</ConfirmFrame>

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
