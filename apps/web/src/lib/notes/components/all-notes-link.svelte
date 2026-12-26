<script lang="ts">
  /**
   * The way to every session's chat: the fixed row under the desktop's session list, and the last row
   * of the phone's session sheet. The caller gives the row its height and its inset. The number is how
   * many sessions have something this person has not seen.
   */
  import StickyNoteIcon from "@lucide/svelte/icons/sticky-note";
  import { CONVERSATIONS_PATH } from "#lib/dashboard/shell-paths.js";
  import { useShellState } from "#lib/dashboard/shell-state.svelte.ts";
  import { fmt, getI18n } from "#lib/i18n/index.js";

  let { current = false, class: className = "", onclick }: { current?: boolean; class?: string; onclick?: () => void } = $props();
  const i18n = getI18n();
  const shell = useShellState();
  const unseen = $derived(shell.inbox?.sessions ?? 0);
</script>

<a
  href={CONVERSATIONS_PATH}
  class={["text-ui focus-visible:ring-ring/50 flex w-full items-center gap-2 outline-none focus-visible:ring-2", current ? "bg-state-selected font-medium" : "hover:bg-state-hover", className]}
  aria-current={current ? "page" : undefined}
  {onclick}
  data-testid="all-notes-link"
>
  <StickyNoteIcon class="text-muted-foreground size-3.5 shrink-0" aria-hidden="true" /><span class="min-w-0 truncate">{i18n.t.conversationNav.title}</span>
  {#if unseen > 0}
    <span class="bg-muted text-foreground ml-auto inline-flex h-4.5 min-w-4.5 shrink-0 items-center justify-center rounded-full px-1 text-2xs font-medium tabular-nums" data-testid="all-notes-unseen">
      <span aria-hidden="true">{unseen > 99 ? "99+" : unseen}</span><span class="sr-only">{fmt(i18n.t.chatList.unseenSessions, { count: unseen })}</span>
    </span>
  {/if}
</a>
