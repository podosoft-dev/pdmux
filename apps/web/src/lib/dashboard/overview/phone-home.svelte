<script lang="ts">
  /**
   * The phone's home (2026-12 redesign, B): one list grouped by where things stand — what needs the
   * person, what is working, what finished, what is idle — and one line for the hosts. The desktop
   * overview's cards are a dashboard to read; on a phone the question is "what do I open next".
   *
   * "Needs you" is `needsYou()`'s list, the one the tab badge counts (`needsYouCount`), so the badge
   * and this group never disagree. Idle sessions fold into one line: they ask nothing.
   */
  import ChevronRightIcon from "@lucide/svelte/icons/chevron-right";
  import CircleCheckIcon from "@lucide/svelte/icons/circle-check";
  import CircleHelpIcon from "@lucide/svelte/icons/circle-help";
  import DownloadIcon from "@lucide/svelte/icons/download";
  import LoaderCircleIcon from "@lucide/svelte/icons/loader-circle";
  import ServerIcon from "@lucide/svelte/icons/server";
  import ServerOffIcon from "@lucide/svelte/icons/server-off";
  import SquareTerminalIcon from "@lucide/svelte/icons/square-terminal";
  import WorkflowIcon from "@lucide/svelte/icons/workflow";
  import type { RelativeAge, TerminalSlot } from "@pdmux/core";
  import { fmt, getI18n } from "#lib/i18n/index.js";
  import type { ManagedSession } from "../session-manager";
  import { disconnectedWords } from "../disconnected";
  import { sessionPhase } from "../session-phase";
  import { ATTENTION_TEXT } from "../attention";
  import type { NeedsYouItem } from "./overview-model";

  let {
    items,
    sessions,
    hosts,
    now,
    onOpenSession,
    onOpenTerminals,
    onOpenHosts,
  }: {
    items: NeedsYouItem[];
    sessions: ManagedSession[];
    hosts: { online: number; total: number };
    now: number;
    onOpenSession: (slot: TerminalSlot) => void;
    onOpenTerminals: () => void;
    onOpenHosts: () => void;
  } = $props();

  const i18n = getI18n();
  const copy = $derived(i18n.t.overview.phone);
  const needs = $derived(i18n.t.overview.needs);
  const phases = $derived(i18n.t.pdmux.pane.phase);
  const list = $derived(i18n.t.shellNav.list);

  // A session that needs a person is already in `items`; the other three groups take the rest.
  const working = $derived(sessions.filter((session) => sessionPhase(session.activity) === "working"));
  const done = $derived(sessions.filter((session) => sessionPhase(session.activity) === "done"));
  const idle = $derived(sessions.filter((session) => sessionPhase(session.activity) === "idle"));

  function ago(age: RelativeAge | null | undefined): string {
    if (!age?.known) return "";
    if (age.unit === "now") return i18n.t.overview.terminals.justNow;
    return fmt(age.unit === "hour" ? i18n.t.pdmux.pane.activity.hours : i18n.t.pdmux.pane.activity.minutes, { n: age.value });
  }
  const sub = (session: ManagedSession): string => [session.hostName, ago(session.activity?.age)].filter(Boolean).join(" · ");

  const ROW = "hover:bg-state-hover focus-visible:ring-ring/50 flex min-h-14 w-full items-center gap-3 px-4 py-2 text-start outline-none focus-visible:ring-3";
  const ICON = "size-4 shrink-0";
</script>

{#snippet label(text: string, count: number, id: string)}
  <h2 class="text-muted-foreground px-4 pt-3 pb-1 text-xs" data-pdmux-phone-group-label={id}>{text} <span class="tabular-nums">{count}</span></h2>
{/snippet}

{#snippet body(title: string, detail: string, detailClass = "text-muted-foreground")}
  <span class="min-w-0 flex-1">
    <span class="block truncate text-sm font-medium">{title}</span>
    {#if detail}<span class={["block truncate text-xs", detailClass]}>{detail}</span>{/if}
  </span>
  <ChevronRightIcon class="text-muted-foreground size-4 shrink-0" aria-hidden="true" />
{/snippet}

{#snippet sessionRow(session: ManagedSession, phase: "working" | "done")}
  <li>
    <button type="button" class={ROW} onclick={() => onOpenSession(session.slot)} data-pdmux-phone-row={phase}>
      {#if phase === "working"}
        <LoaderCircleIcon class={`${ICON} text-muted-foreground motion-safe:animate-spin`} aria-hidden="true" />
      {:else}
        <CircleCheckIcon class={`${ICON} text-status-success`} aria-hidden="true" />
      {/if}
      {@render body(session.name, sub(session))}
    </button>
  </li>
{/snippet}

<div class="flex min-h-0 flex-col overflow-y-auto pb-2" data-testid="phone-home" data-pdmux-region="page">
  <!-- The phone's page head: as tall as the terminal's header, the tab's own word. -->
  <h1 class="border-line-soft flex h-11 shrink-0 items-center border-b px-4 text-sm font-semibold" data-testid="overview-title">{i18n.t.shellNav.rail.home}</h1>

  {#if items.length}
    <section class="border-line-soft border-b" data-pdmux-phone-group="needs" data-testid="phone-home-needs">
      {@render label(phases.needs, items.length, "needs")}
      <ul>
        {#each items as item (item.key)}
          <li>
            {#if item.kind === "approval"}
              <a class={ROW} href={`/workflows/runs/${encodeURIComponent(item.approval.runId)}`} data-pdmux-phone-row="needs">
                <WorkflowIcon class={`${ICON} ${ATTENTION_TEXT}`} aria-hidden="true" />
                {@render body(item.approval.title || item.approval.workflowName || needs.approval, `${needs.approval} · ${item.approval.workflowName ?? i18n.t.overview.workflows.untitled}`)}
              </a>
            {:else if item.kind === "session"}
              <button type="button" class={ROW} onclick={() => onOpenSession(item.session.slot)} data-pdmux-phone-row="needs">
                <CircleHelpIcon class={`${ICON} ${ATTENTION_TEXT}`} aria-hidden="true" />
                {@render body(item.session.name, [item.session.hostName, item.session.activity?.program, ago(item.age)].filter(Boolean).join(" · "))}
              </button>
            {:else if item.kind === "offline"}
              <a class={ROW} href={`/hosts/${encodeURIComponent(item.hostId)}`} data-pdmux-phone-row="needs">
                <ServerOffIcon class={`${ICON} text-destructive`} aria-hidden="true" />
                <!-- The list column's words ("disconnected 2h"), not a timestamp: a phone has no room for one. -->
                {@render body(item.hostName, disconnectedWords(item.lastSeenAt, now, { disconnected: list.disconnected, never: list.neverConnected, days: list.days, hours: i18n.t.pdmux.pane.activity.hours, minutes: i18n.t.pdmux.pane.activity.minutes }))}
              </a>
            {:else}
              <a class={ROW} href={`/hosts/${encodeURIComponent(item.hostId)}`} data-pdmux-phone-row="needs">
                <DownloadIcon class={`${ICON} ${item.urgent ? "text-destructive" : "text-muted-foreground"}`} aria-hidden="true" />
                {@render body(item.hostName, `${needs.update} · ${item.label}`)}
              </a>
            {/if}
          </li>
        {/each}
      </ul>
    </section>
  {/if}

  {#if working.length}
    <section class="border-line-soft border-b" data-pdmux-phone-group="working">
      {@render label(phases.working, working.length, "working")}
      <ul>{#each working as session (session.key)}{@render sessionRow(session, "working")}{/each}</ul>
    </section>
  {/if}

  {#if done.length}
    <section class="border-line-soft border-b" data-pdmux-phone-group="done">
      {@render label(phases.done, done.length, "done")}
      <ul>{#each done as session (session.key)}{@render sessionRow(session, "done")}{/each}</ul>
    </section>
  {/if}

  {#if idle.length}
    <section class="border-line-soft border-b" data-pdmux-phone-group="idle">
      {@render label(phases.idle, idle.length, "idle")}
      <button type="button" class={ROW} onclick={onOpenTerminals} data-pdmux-phone-row="idle">
        <SquareTerminalIcon class={`${ICON} text-muted-foreground`} aria-hidden="true" />
        {@render body(idle.map((session) => session.name).join(", "), "")}
      </button>
    </section>
  {/if}

  {#if !items.length && !working.length && !done.length && !idle.length}
    <p class="text-muted-foreground flex items-center gap-2 px-4 py-6 text-sm" data-testid="phone-home-empty">
      <CircleCheckIcon class="size-4" aria-hidden="true" />{needs.empty}
    </p>
  {/if}

  <button type="button" class={ROW} onclick={onOpenHosts} data-pdmux-phone-row="hosts" data-testid="phone-home-hosts">
    <ServerIcon class={`${ICON} text-muted-foreground`} aria-hidden="true" />
    {@render body(fmt(copy.hosts, { online: hosts.online, total: hosts.total }), "")}
  </button>
</div>
