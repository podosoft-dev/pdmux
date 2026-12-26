<script lang="ts">
  /** Says once that a message came: over the pane that shows its session, else as a notice (`ChatInbox.onArrivals`). */
  import { onMount } from "svelte";
  import { MediaQuery } from "svelte/reactivity";
  import { page } from "$app/state";
  import { SHELL_STACKED_QUERY, soloIndex, visibleSlots } from "@pdmux/core";
  import { TERMINALS_PATH } from "#lib/dashboard/shell-paths.js";
  import { useShellState } from "#lib/dashboard/shell-state.svelte.js";
  import { getI18n } from "#lib/i18n/index.js";
  import { chatKey, chatRef } from "../model";
  import { chatToast } from "../chat-toast";
  import { previewsOf } from "../pane-previews.svelte";
  import { rowOnScreen } from "../row-on-screen";
  import { tellArrivals, windowInFront } from "../tell-arrivals";

  const shell = useShellState();
  const i18n = getI18n();
  const stacked = new MediaQuery(SHELL_STACKED_QUERY);

  /** A pane of this page of the grid that is on screen (not a zoomed-away one) shows this session. */
  function paneShows(key: string): boolean {
    if (page.url.pathname !== TERMINALS_PATH) return false;
    const slots = stacked.current ? (shell.view === "terminal" ? [shell.layout.slots[soloIndex(shell.layout)]] : []) : visibleSlots(shell.layout);
    return slots.some((slot) => {
      const ref = slot ? chatRef(slot) : null;
      return ref !== null && chatKey(ref) === key;
    });
  }

  onMount(() =>
    shell.inbox.onArrivals((arrivals) =>
      tellArrivals(arrivals, {
        source: shell,
        previews: previewsOf(shell.inbox),
        place: () => ({ paneShows, listed: rowOnScreen }),
        inFront: windowInFront,
        notify: (key, preview, open) => chatToast(key, preview, open, shell.feed.hosts, i18n.t.chatNotice),
      }),
    ),
  );
</script>
