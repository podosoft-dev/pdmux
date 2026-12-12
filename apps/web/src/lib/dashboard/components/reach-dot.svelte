<script lang="ts">
  /**
   * A host's reachability as a status mark: a FILLED dot (answering), a RING (asked, no
   * answer), a DASHED ring (nobody is asking — switched off, or this screen lost the server).
   *
   * ⚠ SHAPE IS THE CHANNEL, colour only the accent: the same three states the package's
   * `HostCard` draws ([TC-PDUI-257]), for the same reason — three colours of one shape are one
   * state to a colour-blind reader, and `unknown` must never read as `offline`. A status, not a
   * control: no focus, no hover, the state's name as its accessible name.
   */
  let { state, label, class: className = "" }: { state: "online" | "offline" | "unknown"; label: string; class?: string } = $props();
  // ⚠ OFFLINE IS MUTED, NOT RED: a host that stopped answering is a state, not a failure that asks
  // for action, and a column of twenty fixture hosts drew twenty red rings (2026-12 review).
  const tone = $derived(state === "online" ? "text-status-success" : "text-muted-foreground");
</script>

<span role="img" aria-label={label} title={label} class="inline-flex size-4 shrink-0 items-center justify-center {tone} {className}" data-reach={state} data-testid="reach-dot">
  <svg viewBox="0 0 10 10" class="size-2.5" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true">
    <circle cx="5" cy="5" r="3.5" fill={state === "online" ? "currentColor" : "none"} stroke-dasharray={state === "unknown" ? "2 1.67" : undefined} />
  </svg>
</span>
