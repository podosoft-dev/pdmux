<script lang="ts">
  /**
   * The AIs a scope names for its workflows, and the lists of them (docs/CONTRACTS.md C9).
   *
   * A row opens its editor; the switch beside it applies at once. Switching off or deleting one that is in use first shows
   * what uses it (`AiConfirm`). It is never refused: on the day a subscription ends, the AI has to go.
   *
   * ⚠ EMPTY AND NOT LOADED ARE TWO SENTENCES. "No AIs yet" is a claim, made only of an answer from the server.
   */
  import type { ProgramCaps } from "@pdmux/core";
  import BotIcon from "@lucide/svelte/icons/bot";
  import ChevronRightIcon from "@lucide/svelte/icons/chevron-right";
  import ListOrderedIcon from "@lucide/svelte/icons/list-ordered";
  import PlusIcon from "@lucide/svelte/icons/plus";
  import { onMount } from "svelte";
  import { toast } from "svelte-sonner";
  import LabelIcon from "#lib/components/label-icon.svelte";
  import StatusChip from "#lib/components/status-chip.svelte";
  import { Button } from "#lib/components/ui/button/index.js";
  import { Switch } from "#lib/components/ui/switch/index.js";
  import InfoHint from "#lib/dashboard/components/info-hint.svelte";
  import { errorCode, hostsApi } from "#lib/dashboard/api.js";
  import { fmt, getI18n } from "#lib/i18n/index.js";
  import { aisApi, canChoose, membersOf, restLine, specLine, useLine, usesOfRefusal, type AiListRow, type AiOneRow, type AiRow, type AiUses } from "#lib/ais/ais.js";
  import type { ScopedHost } from "#lib/workflows/node-form.js";
  import { aiProgramsApi } from "#lib/workflows/programs.js";
  import AiConfirm from "../ai-confirm.svelte";
  import AiEditor from "../ai-editor.svelte";
  import { useSettings } from "../settings-state.svelte.js";

  let { canManage, programsChanged, onEditing }: { canManage: boolean; programsChanged: number; onEditing: (on: boolean) => void } = $props();
  const i18n = getI18n();
  const copy = $derived(i18n.t.ais);
  const settings = useSettings();

  /** Null until the first answer: nothing is said of how many there are before that. */
  let rows = $state.raw<AiRow[] | null>(null);
  let programs = $state.raw<ProgramCaps[]>([]);
  let hosts = $state.raw<readonly ScopedHost[]>([]);
  let failed = $state(false);
  let now = $state(Date.now());
  let editing = $state<{ kind: "ai" | "list"; row: AiRow | null } | null>(null);
  let asking = $state<{ row: AiRow; act: "off" | "delete"; uses: AiUses | null | "unread" } | null>(null);
  let busy = $state<string | null>(null);

  const ones = $derived((rows ?? []).filter((row): row is AiOneRow => row.kind === "ai"));
  const lists = $derived((rows ?? []).filter((row): row is AiListRow => row.kind === "list"));

  async function load(): Promise<void> {
    try {
      const [ais, catalog] = await Promise.all([aisApi.list(), aiProgramsApi.list()]);
      rows = ais;
      programs = catalog.catalog;
      failed = false;
    } catch {
      failed = true;
    }
    now = Date.now();
  }
  /** What is in use and what rests changes by itself, so the page asks again while somebody looks at it. */
  const LOOK_AGAIN_MS = 30_000;
  onMount(() => {
    // Only for the models they list; without them no model is said to be missing.
    void hostsApi.list().then((list) => (hosts = list as unknown as ScopedHost[])).catch(() => undefined);
    const timer = setInterval(() => {
      if (!editing && !asking && !document.hidden) void load();
    }, LOOK_AGAIN_MS);
    return () => clearInterval(timer);
  });
  $effect(() => {
    void programsChanged;
    void load();
  });
  $effect(() => {
    const on = editing !== null;
    onEditing(on);
    if (!on) return;
    settings?.setSubpage(true);
    return () => settings?.setSubpage(false);
  });

  const failure = (cause: unknown): string => (copy.errors as Record<string, string>)[errorCode(cause)] ?? copy.errors.other;

  async function toggle(row: AiRow, enabled: boolean, confirm = false): Promise<void> {
    if (busy) return;
    busy = row.key;
    try {
      await aisApi.update(row.key, { revision: row.revision, enabled, ...(confirm ? { confirm: true as const } : {}) });
      asking = null;
      await load();
    } catch (cause) {
      const uses = usesOfRefusal(cause);
      if (uses) asking = { row, act: "off", uses };
      else toast.error(failure(cause));
      if (errorCode(cause) === "AI_CHANGED") {
        asking = null;
        await load();
      }
    } finally {
      busy = null;
    }
  }

  async function askDelete(row: AiRow): Promise<void> {
    asking = { row, act: "delete", uses: null };
    const uses = await aisApi.uses(row.key).catch(() => "unread" as const);
    if (asking?.row.key === row.key && asking.act === "delete") asking = { row, act: "delete", uses };
  }

  /** ⚠ `confirm` SAYS THAT THE USES WERE SHOWN. Where they could not be read, the server is asked without it and refuses with them. */
  async function remove(row: AiRow, shown: boolean): Promise<void> {
    if (busy) return;
    busy = row.key;
    try {
      await aisApi.remove(row.key, shown);
      toast.success(fmt(i18n.t.aiPrograms.deleted, { program: row.label }));
      asking = null;
      editing = null;
      await load();
    } catch (cause) {
      const uses = usesOfRefusal(cause);
      if (uses) asking = { row, act: "delete", uses };
      else toast.error(failure(cause));
    } finally {
      busy = null;
    }
  }

  async function wake(row: AiRow): Promise<void> {
    try {
      await aisApi.rested(row.key);
      toast.success(fmt(copy.woken, { name: row.label }));
      await load();
      const fresh = rows?.find((one) => one.key === row.key);
      if (editing && fresh) editing = { ...editing, row: fresh };
    } catch (cause) {
      toast.error(failure(cause));
    }
  }

  const workflowsLine = (row: AiRow): string | null => (row.workflowCount > 0 ? fmt(copy.workflows, { count: row.workflowCount }) : null);
</script>

{#snippet words(row: AiRow)}
  {@const rest = restLine(row, now, i18n.t)}
  <span class={["grid min-w-0 flex-1 gap-0.5 text-start", !row.enabled && "text-muted-foreground"]}>
    <span class="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5">
      <span class="max-w-full truncate text-sm font-medium" title={row.label} data-testid="ai-label"><bdi>{row.label}</bdi></span>
      <code class="text-muted-foreground max-w-full truncate font-mono text-xs" data-testid="ai-key">{row.key}</code>
      {#if row.programMissing}<StatusChip kind="danger">{copy.programMissing}</StatusChip>{/if}
      {#if row.enabled && rest}<StatusChip kind="warning">{rest}</StatusChip>{/if}
      {#if row.enabled && row.kind === "list" && !canChoose(row, rows ?? [])}<StatusChip kind="danger">{copy.lists.noneLeft}</StatusChip>{/if}
    </span>
    {#if row.kind === "ai"}
      <span class="text-muted-foreground text-xs wrap-anywhere tabular-nums" data-testid="ai-facts">{[specLine(row.spec, programs, i18n.t), useLine(row, i18n.t), workflowsLine(row)].filter(Boolean).join(" · ")}</span>
    {:else}
      <span class="text-muted-foreground flex min-w-0 flex-wrap items-center gap-x-1 text-xs tabular-nums" data-testid="ai-facts">
        {#each membersOf(row, rows ?? []) as member, index (member.key)}
          <span class="inline-flex max-w-full min-w-0 items-center gap-1">{#if index > 0}<ChevronRightIcon class="size-3 shrink-0" aria-hidden="true" />{/if}<span class="min-w-0 truncate"><bdi>{member.label}</bdi>{member.off ? ` (${copy.off})` : member.missing ? ` (${copy.programMissing})` : ""}</span></span>
        {:else}<span class="text-status-danger">{copy.lists.none}</span>{/each}
        {#if workflowsLine(row)}<span>· {workflowsLine(row)}</span>{/if}
      </span>
    {/if}
  </span>
{/snippet}

{#snippet list(some: readonly AiRow[], label: string)}
  <ul class="border-line-soft divide-line-soft divide-y overflow-hidden rounded-lg border" aria-label={label}>
    {#each some as row (row.key)}
      <li class="flex min-w-0 items-center" data-testid="ai-row" data-ai={row.key}>
        {#if canManage}
          <Button variant="ghost" class="h-auto min-h-14 min-w-0 flex-1 justify-start gap-2 rounded-none px-3 py-2 font-normal whitespace-normal" onclick={() => (editing = { kind: row.kind, row })} aria-label={fmt(copy.edit, { name: row.label })} data-testid="ai-open">
            {@render words(row)}<ChevronRightIcon class="text-muted-foreground size-4 shrink-0" aria-hidden="true" />
          </Button>
          <span class="flex shrink-0 items-center px-3 pointer-coarse:min-h-11"><Switch class="tap-area" bind:checked={() => row.enabled, (next) => void toggle(row, next)} disabled={busy !== null} aria-label={fmt(copy.toggle, { name: row.label })} data-testid="ai-toggle" /></span>
        {:else}
          <div class="flex min-h-14 min-w-0 flex-1 items-center gap-2 px-3 py-2">{@render words(row)}{#if !row.enabled}<StatusChip>{copy.off}</StatusChip>{/if}</div>
        {/if}
      </li>
    {/each}
  </ul>
{/snippet}

{#if editing}
  {#key `${editing.kind}:${editing.row?.key ?? ""}`}
    <AiEditor kind={editing.kind} row={editing.row} rows={rows ?? []} {programs} {hosts} {now} onClose={() => (editing = null)} onSaved={() => { editing = null; void load(); }} onStale={() => void load()} onDelete={(row) => void askDelete(row)} onWake={(row) => void wake(row)} />
  {/key}
{:else}
  <div class="grid min-w-0 gap-6 p-4 pb-0 sm:p-6 sm:pb-0" data-testid="ais">
    <section class="grid min-w-0 gap-2" aria-labelledby="ais-heading">
      <div class="flex min-h-8 min-w-0 items-center justify-between gap-3">
        <h3 id="ais-heading" class="flex min-w-0 items-center gap-2 text-sm font-semibold"><LabelIcon icon={BotIcon} size="section" />{copy.heading}</h3>
        {#if canManage}<Button class="tap-target shrink-0" size="sm" disabled={rows === null} onclick={() => (editing = { kind: "ai", row: null })} data-testid="ai-add"><PlusIcon class="size-4" aria-hidden="true" />{copy.add}</Button>{/if}
      </div>
      <p class="text-muted-foreground text-xs" data-testid="ais-who">{copy.who}</p>
      <p class="text-muted-foreground text-xs" data-testid="ais-counted">{copy.counted}</p>
      {#if failed}
        <div class="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1" role="alert" data-testid="ais-failed">
          <p class="text-status-danger min-w-0 text-ui">{rows === null ? copy.loadFailed : copy.staleFailed}</p>
          <Button variant="outline" size="sm" class="tap-target" onclick={() => void load()} data-testid="ais-retry">{copy.retry}</Button>
        </div>
      {/if}
      {#if rows === null}
        {#if !failed}<p class="text-muted-foreground text-ui" role="status">{copy.loading}</p>{/if}
      {:else if ones.length === 0}
        <p class="border-line-soft text-muted-foreground rounded-lg border border-dashed p-4 text-ui" data-testid="ais-empty">{copy.empty}</p>
      {:else}{@render list(ones, copy.heading)}{/if}
    </section>
    {#if rows !== null}
      <section class="grid min-w-0 gap-2" aria-labelledby="ai-lists-heading">
        <div class="flex min-h-8 min-w-0 items-center justify-between gap-3">
          <div class="flex min-w-0 items-center gap-1">
            <h3 id="ai-lists-heading" class="flex min-w-0 items-center gap-2 text-sm font-semibold"><LabelIcon icon={ListOrderedIcon} size="section" />{copy.lists.heading}</h3>
            <span class="-my-3 inline-flex pointer-coarse:my-0"><InfoHint label={copy.lists.heading} text={copy.lists.help} /></span>
          </div>
          {#if canManage && ones.length > 0}<Button variant="outline" size="sm" class="tap-target shrink-0" onclick={() => (editing = { kind: "list", row: null })} data-testid="ai-list-add"><PlusIcon class="size-4" aria-hidden="true" />{copy.lists.add}</Button>{/if}
        </div>
        {#if lists.length === 0}
          <p class="border-line-soft text-muted-foreground rounded-lg border border-dashed p-4 text-ui" data-testid="ai-lists-empty">{ones.length === 0 ? copy.lists.needsAi : copy.lists.empty}</p>
        {:else}{@render list(lists, copy.lists.heading)}{/if}
      </section>
    {/if}
  </div>
{/if}

<AiConfirm
  ask={asking}
  busy={busy !== null}
  onCancel={() => (asking = null)}
  onConfirm={(ask) => void (ask.act === "off" ? toggle(ask.row, false, true) : remove(ask.row, ask.uses !== "unread"))}
/>
