<script lang="ts">
  /**
   * The hosts that never connected, folded into one muted row at the end of a session list
   * (2026-12 review, j).
   *
   * ⚠ A HOST THAT NEVER CONNECTED HAS NOTHING TO LIST. It has no sessions and no numbers, and a row
   * per host pushed the hosts that do have sessions below the fold (three registered-but-never-
   * installed hosts took the top of a 900px column). One row says how many there are and leads to
   * the hosts page with that filter chosen, where they are set up or removed. A disconnected host
   * that has sessions is not this: it keeps its own row.
   */
  import ChevronRightIcon from "@lucide/svelte/icons/chevron-right";
  import ServerOffIcon from "@lucide/svelte/icons/server-off";
  import { fmt, getI18n } from "#lib/i18n/index.js";
  import { NEVER_CONNECTED_HREF } from "../session-list.js";

  let { count, align = "host", class: className = "" }: { count: number; align?: "host" | "session"; class?: string } = $props();
  const i18n = getI18n();
  const words = $derived(count === 1 ? i18n.t.shellNav.list.neverFoldOne : fmt(i18n.t.shellNav.list.neverFold, { count }));
</script>

<a
  href={NEVER_CONNECTED_HREF}
  class={["text-muted-foreground hover:bg-state-hover focus-visible:ring-ring/50 flex items-center rounded-md outline-none focus-visible:ring-2", className]}
  title={i18n.t.shellNav.list.neverFoldHint}
  data-testid="session-list-never"
  data-pdmux-never-count={count}
>
  <ServerOffIcon class={["shrink-0", align === "host" ? "size-[18px]" : "size-4"]} aria-hidden="true" />
  <span class="min-w-0 flex-1 truncate" data-pdmux-never-words>{words}</span>
  <ChevronRightIcon class="size-4 shrink-0" aria-hidden="true" />
</a>
