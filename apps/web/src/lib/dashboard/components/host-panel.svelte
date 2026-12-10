<script lang="ts">
  /**
   * The host panel at the foot of the column: one host's AI usage, machine load, agent and
   * power, under the list the way an inspector sits under an explorer.
   *
   * The column keeps one line per host, so these figures moved to the overview page and were
   * then a page away from the terminals they explain. Folded, the panel is one line (the
   * host and its CPU/MEM); unfolded, it takes at most 40% of the column and scrolls on its
   * own, so the host list above it is never covered.
   *
   * ⚠ IT SHRINKS FIRST. The list region's basis is the height that shows its menu and first
   * host (`shell-sidebar.svelte`); this section shrinks with ten thousand times the weight (a
   * shrink factor is scaled by the basis, and at 100 the list still lost a pixel) and
   * stops at its header: the head's 32px (44px under a finger) + `p-2` + the border. Not
   * `min-h-min`: a min-content minimum is the whole body and beats `max-h-[40%]` (measured: 267px
   * of a 520px column). The body below has `min-h-0` and scrolls. Measured on a 320×568 phone
   * before this: the open panel took 208px and no host row was left. The rows are the package's content
   * components (`ResourceRow`, `UsageGaugeRow`), the same drawing as the overview's host card.
   */
  import ChevronRightIcon from "@lucide/svelte/icons/chevron-right";
  import { HOT_PCT, SWAP_HOT_PCT } from "@pdmux/core";
  import { ResourceRow, type Translate } from "@pdmux/ui";
  import UsageRow from "./usage-row.svelte";
  import * as Collapsible from "#lib/components/ui/collapsible/index.js";
  import * as Sidebar from "#lib/components/ui/sidebar/index.js";
  import { Button } from "#lib/components/ui/button/index.js";
  import { getI18n } from "#lib/i18n/index.js";
  import type { ShellHostRow } from "../host-rows.svelte.js";
  import { panelSummary } from "../host-panel.js";
  import { useShellState } from "../shell-state.svelte.js";

  let {
    row,
    open,
    t,
    onToggle,
    onUpdateAgent,
  }: {
    /** The chosen host, or `null` when nothing is chosen (or the chosen host is gone). */
    row: ShellHostRow | null;
    open: boolean;
    t: Translate;
    onToggle: () => void;
    onUpdateAgent: (hostId: string, anchor: HTMLElement) => void;
  } = $props();

  const i18n = getI18n();
  const copy = $derived(i18n.t.shellNav.hostPanel);
  const shell = useShellState();
  /** The package's rows plot epoch SECONDS (the metrics API's unit); the feed's clock is milliseconds. */
  const nowSec = $derived(Math.floor(shell.feed.now / 1000));
  const windowLabels = $derived({ session: i18n.t.dash.usageWindow.session, weekly: i18n.t.dash.usageWindow.weekly, monthly: i18n.t.dash.usageWindow.monthly });
  const reachLabel = (state: "online" | "offline" | "unknown"): string =>
    state === "offline" ? t("pdmux.host.stopped", "stopped") : state === "unknown" ? t("pdmux.host.unknown", "unknown") : t("pdmux.host.online", "online");
  /** Folded, the line says what unfolding would; a host that cannot report says why instead. */
  const summary = $derived.by(() => {
    if (!row) return null;
    const state = row.host.state ?? "online";
    return state === "online" ? panelSummary(row.resources) : reachLabel(state);
  });

  /**
   * Whether the open body holds more below its fold. The panel gives way first on a short column
   * (`max-h-[40%]`), and on a phone its body then ended mid-row with nothing to say it scrolls
   * (2026-12-10: the swap line cut in half at 320×568, the agent line at 390×664). While there is
   * more below, the last 1.5rem fades out; scrolled to the end, or with nothing hidden, it does not.
   */
  let body = $state<HTMLElement | null>(null);
  let clipped = $state(false);
  $effect(() => {
    const element = body;
    if (!element) {
      clipped = false;
      return;
    }
    const measure = (): void => {
      clipped = element.scrollHeight - element.clientHeight - element.scrollTop > 1;
    };
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    for (const child of element.children) observer.observe(child);
    element.addEventListener("scroll", measure, { passive: true });
    measure();
    return () => {
      observer.disconnect();
      element.removeEventListener("scroll", measure);
    };
  });

  function metrics(r: ShellHostRow): { key: "cpu" | "mem" | "swap" | "disk"; label: string; pct: number | null | undefined; hint: string; hot: number }[] {
    const res = r.resources;
    return [
      { key: "cpu", label: "CPU", pct: res.cpuPct, hint: "", hot: HOT_PCT },
      { key: "mem", label: "MEM", pct: res.memPct, hint: res.memHint ?? "", hot: HOT_PCT },
      { key: "swap", label: "SWAP", pct: res.swapPct, hint: res.swapHint ?? "", hot: SWAP_HOT_PCT },
      { key: "disk", label: "DISK", pct: res.diskPct, hint: res.diskHint ?? "", hot: HOT_PCT },
    ];
  }

  /** The agent's version and whether it is the published one, in the version list's words. */
  const agentLine = $derived.by(() => {
    if (!row) return null;
    const view = row.view;
    const version = view.agentVersion ?? "—";
    const state = view.agentVersionState === "current" ? "" : i18n.t.dash.agent.state[view.agentVersionState];
    return { version, state };
  });
  // Shared by every line of the body, so `CPU`, `Claude` and the agent label (`dash.agent.column`) start their values at one x.
  const LABEL = "text-muted-foreground w-(--pdmux-card-label-w) flex-none truncate";
</script>

<Collapsible.Root {open} onOpenChange={onToggle}>
  {#snippet child({ props: collapsible })}
    <section
      {...collapsible}
      class="border-sidebar-border flex max-h-[40%] min-h-[calc(2rem+1rem+1px)] flex-[0_10000_auto] flex-col border-t p-2 pointer-coarse:min-h-[calc(2.75rem+1rem+1px)]"
      aria-label={copy.title}
      data-testid="shell-host-panel"
      data-pdmux-panel-open={open ? "true" : "false"}
      data-pdmux-panel-host={row?.host.id ?? ""}
    >
      <Sidebar.Menu class="flex-none">
        <Sidebar.MenuItem>
          <Collapsible.Trigger>
            {#snippet child({ props })}
              <Sidebar.MenuButton {...props} class="pointer-coarse:h-11" data-testid="shell-host-panel-head">
                <ChevronRightIcon class={`transition-transform motion-reduce:transition-none ${open ? "rotate-90" : ""}`} aria-hidden="true" />
                <span class="sr-only">{copy.title}:</span>
                {#if row}
                  <!-- The name says whose panel this is, so it takes its own width first and is cut
                       only once the summary has nothing left. The summary's parts share one clipped
                       line after a zero-width spacer: a part that does not fit whole wraps below the
                       line and is not drawn, so MEM drops, then CPU, never half of one. The spacer
                       needs the line's height; an empty one is a 0px line of its own and lifts the
                       next part into view. The words all stay in the accessible name. -->
                  <span class="min-w-0 truncate font-medium" data-pdmux-panel-name>{row.host.name}</span>
                  {#if !open && summary}
                    <span class="text-muted-foreground flex h-4 min-w-0 flex-1 flex-wrap justify-end gap-x-1 overflow-hidden text-xs leading-4 tabular-nums" data-testid="shell-host-panel-summary">
                      <span class="h-4 w-0" aria-hidden="true"></span>
                      {#each summary.split(" · ") as part, index (index)}
                        <span class="whitespace-nowrap" data-pdmux-summary-part>{index ? ` · ${part}` : part}</span>
                      {/each}
                    </span>
                  {/if}
                {:else}
                  <span class="text-muted-foreground min-w-0 flex-1 truncate" data-pdmux-panel-name>{copy.title}</span>
                {/if}
              </Sidebar.MenuButton>
            {/snippet}
          </Collapsible.Trigger>
        </Sidebar.MenuItem>
      </Sidebar.Menu>

      <Collapsible.Content
        bind:ref={body}
        class="min-h-0 overflow-y-auto [scrollbar-width:thin] data-[pdmux-clipped]:[mask-image:linear-gradient(to_bottom,#000_calc(100%_-_1.5rem),transparent)]"
        data-pdmux-clipped={clipped || undefined}
        data-testid="shell-host-panel-body"
      >
        <!-- Lines start under the host's name (8px padding + 16px chevron + 8px gap = the list's name x). -->
        <div class="flex flex-col gap-2 pt-1 ps-8 pe-2 pb-1 text-xs [--pdmux-card-label-w:3.5rem]">
          {#if !row}
            <p class="text-muted-foreground" data-testid="shell-host-panel-hint">{copy.hint}</p>
          {:else}
            {#if row.agents.length}
              <ul class="pdmux pdmux-widget" aria-label={i18n.t.overview.hosts.usage} data-testid="shell-host-panel-usage">
                {#each row.agents as agent (agent.provider)}
                  <UsageRow row={agent} {windowLabels} {t} />
                {/each}
              </ul>
            {/if}
            <ul class="pdmux pdmux-widget" aria-label={copy.machine} data-testid="shell-host-panel-resources">
              {#each metrics(row) as metric (metric.key)}
                <ResourceRow label={metric.label} pct={metric.pct} samples={row.history?.[metric.key] ?? []} now={nowSec} windowSec={shell.feed.windowSec} hint={metric.hint} hotPct={metric.hot} {t} />
              {/each}
            </ul>
            <dl class="flex flex-col gap-1">
              {#if agentLine}
                <!-- The version and its button travel together and drop under the label, on the row's
                     left edge, when they do not fit beside it (the narrowest column, in Korean). -->
                <div class="flex min-h-6 min-w-0 flex-wrap items-center gap-x-[5px] gap-y-1" data-testid="shell-host-panel-agent">
                  <dt class={LABEL}>{i18n.t.dash.agent.column}</dt>
                  <dd class="flex flex-1 items-center gap-2">
                    <span class="font-medium tabular-nums">{agentLine.version}</span>
                    {#if row.host.update && row.host.update.kind !== "busy"}
                      <Button
                        variant={row.host.update.kind === "urgent" ? "destructive" : "outline"}
                        size="sm"
                        class="ms-auto h-6 px-2 text-xs pointer-coarse:h-11"
                        title={row.host.update.label}
                        aria-label={row.host.update.label}
                        data-testid="shell-host-panel-update"
                        onclick={(event: MouseEvent) => onUpdateAgent(row.host.id, event.currentTarget as HTMLElement)}
                      >{row.host.update.short ?? row.host.update.label}</Button>
                    {:else if row.host.update}
                      <span class="text-muted-foreground truncate" title={row.host.update.label}>{row.host.update.short ?? row.host.update.label}</span>
                    {:else if agentLine.state}
                      <span class="text-muted-foreground truncate">{agentLine.state}</span>
                    {/if}
                  </dd>
                </div>
              {/if}
              {#if row.host.power}
                <div class="flex min-h-6 min-w-0 items-center gap-[5px]" data-testid="shell-host-panel-power">
                  <dt class={LABEL}>{i18n.t.vm.badge}</dt>
                  <dd class={`min-w-0 flex-1 truncate ${row.host.power.kind === "error" ? "text-destructive" : ""}`} title={row.host.power.label}>{row.host.power.short ?? row.host.power.label}</dd>
                </div>
              {/if}
            </dl>
          {/if}
        </div>
      </Collapsible.Content>
    </section>
  {/snippet}
</Collapsible.Root>
