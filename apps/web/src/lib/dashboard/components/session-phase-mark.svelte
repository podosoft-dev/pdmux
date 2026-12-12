<script lang="ts">
  /**
   * A session's phase in quiet words: an icon and a word, coloured only when it asks for a person.
   * The words are the phone's home groups' (`session-phase.ts`).
   */
  import CircleAlertIcon from "@lucide/svelte/icons/circle-alert";
  import CircleCheckIcon from "@lucide/svelte/icons/circle-check";
  import LoaderCircleIcon from "@lucide/svelte/icons/loader-circle";
  import type { RelativeAge } from "@pdmux/core";
  import { fmt, getI18n } from "#lib/i18n/index.js";
  import type { SessionPhase } from "../session-phase.js";

  let {
    phase,
    age,
    iconOnly = false,
    class: className = "",
  }: {
    phase: SessionPhase;
    age?: RelativeAge | null;
    /** The icon alone, the word for a screen reader: where the row's width belongs to a name. */
    iconOnly?: boolean;
    class?: string;
  } = $props();
  const i18n = getI18n();
  const when = $derived.by((): string => {
    if (!age?.known) return "";
    if (age.unit === "now") return i18n.t.overview.terminals.justNow;
    return fmt(age.unit === "hour" ? i18n.t.pdmux.pane.activity.hours : i18n.t.pdmux.pane.activity.minutes, { n: age.value });
  });
</script>

{#if phase !== "idle"}
  <span
    class={["flex shrink-0 items-center gap-1 text-xs whitespace-nowrap", phase === "needs" ? "text-status-warning" : "text-muted-foreground", className]}
    data-pdmux-phase={phase}
  >
    {#if phase === "needs"}<CircleAlertIcon class="size-3.5" aria-hidden="true" />{:else if phase === "working"}<LoaderCircleIcon class="size-3.5 motion-safe:animate-spin" aria-hidden="true" />{:else}<CircleCheckIcon class="size-3.5" aria-hidden="true" />{/if}
    {#if iconOnly}
      <span class="sr-only">{i18n.t.pdmux.pane.phase[phase]}</span>
    {:else}
      {i18n.t.pdmux.pane.phase[phase]}{#if phase === "done" && when}<span class="tabular-nums"> · {when}</span>{/if}
    {/if}
  </span>
{/if}
