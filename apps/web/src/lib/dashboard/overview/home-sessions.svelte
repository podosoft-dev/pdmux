<script lang="ts">
  import { IdentityIcon } from "@pdmux/ui";
  /**
   * The sessions that are not waiting for anyone, by phase (`sessionGroups`): working, done (most
   * recent first) and idle. The PC home lists idle sessions; a phone folds them into one line,
   * because they ask nothing. Each row opens its session. The words are the four phase words.
   */
  import CircleCheckIcon from "@lucide/svelte/icons/circle-check";
  import ChevronRightIcon from "@lucide/svelte/icons/chevron-right";
  import LoaderCircleIcon from "@lucide/svelte/icons/loader-circle";
  import SquareTerminalIcon from "@lucide/svelte/icons/square-terminal";
  import { activityElapsed } from "@pdmux/ui";
  import type { TerminalSlot } from "@pdmux/core";
  import { getI18n } from "#lib/i18n/index.js";
  import type { ManagedSession } from "../session-manager";
  import { uiTranslate } from "../ui-i18n";
  import type { SessionGroups } from "./overview-model";

  let {
    groups,
    variant,
    limit = 5,
    onOpenSession,
    onOpenTerminals,
  }: {
    groups: SessionGroups;
    variant: "card" | "rows";
    /** Rows per group on the PC home; the rest are a link to the terminals. */
    limit?: number;
    onOpenSession: (slot: TerminalSlot) => void;
    onOpenTerminals: () => void;
  } = $props();

  const i18n = getI18n();
  const phase = $derived(i18n.t.pdmux.pane.phase);
  const t = $derived(uiTranslate(i18n.t));
  const phone = $derived(variant === "rows");
  const ROW = $derived(
    phone
      ? "hover:bg-state-hover focus-visible:ring-ring/50 flex min-h-14 w-full items-center gap-3 px-4 py-2 text-start outline-none focus-visible:ring-3"
      : "hover:bg-state-hover focus-visible:ring-ring/50 flex h-8 w-full items-center gap-2 rounded-md px-2 text-start outline-none focus-visible:ring-3 pointer-coarse:h-11",
  );
  const LABEL = $derived(phone ? "text-muted-foreground px-4 pt-3 pb-1 text-xs" : "text-muted-foreground px-2 pt-2 pb-1 text-xs");
  const shown = (list: ManagedSession[]): ManagedSession[] => (phone ? list : list.slice(0, limit));
</script>

{#snippet row(session: ManagedSession, kind: "working" | "done" | "idle")}
  {@const age = session.activity && kind !== "idle" ? activityElapsed(session.activity, t) : ""}
  <li>
    <button type="button" class={ROW} onclick={() => onOpenSession(session.slot)} data-pdmux-home-session={session.name} data-pdmux-phase={kind}>
      <IdentityIcon icon={session.icon ?? "terminal"} class="text-muted-foreground size-4 shrink-0" />
      {#if kind === "working"}
        <LoaderCircleIcon class="text-status-info size-4 shrink-0 motion-safe:animate-spin" aria-hidden="true" />
      {:else if kind === "done"}
        <CircleCheckIcon class="text-status-success size-4 shrink-0" aria-hidden="true" />

      {/if}
      <span class={["min-w-0 flex-1", phone ? "" : "flex items-baseline gap-2"]}>
        <span class={["truncate font-medium", phone ? "block text-sm" : "text-ui"]}>{session.name}</span>
        <span class={["text-muted-foreground truncate", phone ? "block text-xs" : "text-xs"]}>{[session.hostName, phone ? age : ""].filter(Boolean).join(" · ")}</span>
      </span>
      <!-- The state's word, for a screen reader; the icon and the group say it on screen. -->
      <span class="sr-only" data-pdmux-phase-word>{phase[kind]}</span>
      {#if !phone && age}<span class="text-muted-foreground shrink-0 text-xs tabular-nums">{age}</span>{/if}
      {#if phone}<ChevronRightIcon class="text-muted-foreground size-4 shrink-0" aria-hidden="true" />{/if}
    </button>
  </li>
{/snippet}

{#snippet group(kind: "working" | "done" | "idle", list: ManagedSession[])}
  {#if list.length}
    <section class={phone ? "border-line-soft border-b" : ""} data-pdmux-home-group={kind}>
      <h3 class={LABEL} data-pdmux-home-group-label={kind}>{phase[kind]} <span class="tabular-nums">{list.length}</span></h3>
      {#if phone && kind === "idle"}
        <button type="button" class={ROW} onclick={onOpenTerminals} data-pdmux-home-session="" data-pdmux-phase="idle">
          <SquareTerminalIcon class="text-muted-foreground size-4 shrink-0" aria-hidden="true" />
          <span class="min-w-0 flex-1 truncate text-sm font-medium">{list.map((session) => session.name).join(", ")}</span>
          <ChevronRightIcon class="text-muted-foreground size-4 shrink-0" aria-hidden="true" />
        </button>
      {:else}
        <ul>{#each shown(list) as session (session.key)}{@render row(session, kind)}{/each}</ul>
        {#if !phone && list.length > limit}
          <button type="button" class="text-muted-foreground hover:text-foreground px-2 py-1 text-xs" onclick={onOpenTerminals}>+{list.length - limit}</button>
        {/if}
      {/if}
    </section>
  {/if}
{/snippet}

<div data-testid="home-sessions">
  {@render group("working", groups.working)}
  {@render group("done", groups.done)}
  {@render group("idle", groups.idle)}
</div>
