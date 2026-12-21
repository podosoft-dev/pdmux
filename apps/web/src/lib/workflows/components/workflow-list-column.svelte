<script lang="ts">
  /**
   * The workflows beside the editor and a run (2026-12 redesign, B): the terminal page's list
   * column, for workflows. A row is a name and how its last run went, nothing more; the table on
   * `/workflows` holds the rest (trigger, switch, the day's counts).
   *
   * Drawn from 1200px only, and folded by `ListToggle` with the terminal page's list. Below it the editor's graph needs the width, and the back button
   * leads to the list.
   */
  import { page } from "$app/state";
  import { onMount } from "svelte";
  import { useShellState } from "#lib/dashboard/shell-state.svelte.ts";
  import { fmt, getI18n } from "#lib/i18n/index.js";
  import { followSwitch } from "../self-pause";
  import { statusIcon } from "../status-icons";
  import { workflowsApi } from "../api.js";
  import type { WorkflowSummary } from "../types.js";
  import { runStatusLabel } from "../wording";

  let {
    current,
    reloadKey = 0,
    view = null,
  }: {
    current: string;
    reloadKey?: number;
    /** The view of the page beside it (`?tab=`), which the next workflow opens with; null for the editor. */
    view?: string | null;
  } = $props();

  const i18n = getI18n();
  // Folded with the terminal page's list: one saved choice for "the list beside the work".
  const shell = useShellState();
  const copy = $derived(i18n.t.workflows);
  let rows = $state<WorkflowSummary[] | null>(null);
  let failed = $state(false);
  /**
   * What the column says when it has no rows to draw: loading, could not load, or none. It
   * once drew its heading over nothing in all three, which read as a broken page (2026-12).
   */
  const shown = $derived(failed ? "failed" : rows === null ? "loading" : rows.length === 0 ? "empty" : null);

  function show(read: WorkflowSummary[]): void {
    rows = read.toSorted((a, b) => a.name.localeCompare(b.name));
    failed = false;
  }
  // A run moves its row, and can pause its workflow, without anything pressed here. A read that fails leaves what is drawn.
  const following = followSwitch({ id: () => "list", read: () => workflowsApi.list(), show });

  async function read(): Promise<void> {
    failed = false;
    following.pressed();
    try {
      show(await workflowsApi.list());
    } catch {
      failed = true;
    }
  }
  onMount(() => void read());
  onMount(() => shell.feed.onWorkflowsChanged(() => void following.changed()));
  $effect(() => {
    // A save or a run on this page changes its row; re-read when the page says so.
    if (reloadKey > 0) void read();
  });

  /** A quiet tone for the state: red only for what went wrong, the attention hue for what asks. */
  function tone(status: string | null): string {
    if (status === "failed") return "text-status-danger";
    if (status === "needs-attention" || status === "pending" || status === "handed-over") return "text-status-warning";
    return "text-muted-foreground";
  }
</script>

<aside
  class={["bg-sidebar text-sidebar-foreground border-line-soft hidden w-[232px] shrink-0 flex-col border-e", shell.layout.sidebarOpen && "min-[1200px]:flex"]}
  aria-label={copy.listColumn.label}
  data-testid="workflow-list-column"
>
  <a href="/workflows" class="text-muted-foreground hover:text-foreground flex h-10 shrink-0 items-center px-3 text-xs font-medium" data-testid="workflow-list-column-all">
    {copy.listColumn.all}
  </a>
  <ul class="min-h-0 flex-1 overflow-y-auto px-2 pb-2 [scrollbar-width:thin]">
    {#if shown}
      <li class="text-muted-foreground flex min-h-[30px] flex-wrap items-center gap-x-2 px-2 text-xs" data-testid="workflow-list-column-state" data-state={shown} aria-live="polite">
        {#if shown === "loading"}{copy.listColumn.loading}{:else if shown === "empty"}{copy.listColumn.empty}{:else}
          <span>{copy.listColumn.failed}</span>
          <button type="button" class="text-foreground underline underline-offset-4 pointer-coarse:min-h-11" onclick={() => void read()}>{copy.listColumn.retry}</button>
        {/if}
      </li>
    {/if}
    {#each rows ?? [] as row (row.id)}
      {@const status = row.lastRun?.status ?? null}
      {@const Icon = statusIcon(status ?? "")}
      {@const selected = row.id === current}
      <li>
        <a
          href={`/workflows/${row.id}${view ? `?tab=${view}` : ""}`}
          class={["flex h-[30px] min-w-0 items-center gap-2 rounded-md px-2 text-ui", selected ? "bg-state-selected" : "hover:bg-state-hover"]}
          aria-current={selected ? "page" : undefined}
          data-pdmux-workflow={row.id}
          data-selected={selected}
          data-sveltekit-preload-data="off"
        >
          <span class={["min-w-0 flex-auto truncate", row.enabled ? "text-foreground font-medium" : "text-muted-foreground"]} title={row.name}>{row.name}</span>
          {#if !row.enabled}
            <span class="text-muted-foreground shrink-0 text-2xs" data-pdmux-workflow-state="off">{copy.listColumn.off}</span>
          {:else if status}
            <span class={["flex shrink-0 items-center gap-1 text-2xs whitespace-nowrap", tone(status)]} data-pdmux-workflow-state={status} title={fmt(copy.listColumn.lastRun, { status: runStatusLabel(status, copy) })}>
              <Icon class={["size-3.5", status === "running" ? "motion-safe:animate-spin" : ""]} aria-hidden="true" />{runStatusLabel(status, copy)}
            </span>
          {:else}
            <span class="text-muted-foreground shrink-0 text-2xs" data-pdmux-workflow-state="never">{copy.listColumn.noRuns}</span>
          {/if}
        </a>
      </li>
    {/each}
  </ul>
</aside>
