<script lang="ts">
  /**
   * The frame of a window's chat panel (`ChatPanel`): where it lies, its pin and its close button. `chat-view.svelte` is what is in it.
   *
   * Where it lies is the stylesheet's (`[data-pdmux-region='chat']` in `@pdmux/ui`): a column beside the terminals on a wide
   * screen, over them on a narrower one, a sheet on a phone. It is a region and never a dialog: the terminal stays usable,
   * and opening it, following a pane or a message arriving takes the focus from nothing.
   */
  import { MediaQuery } from "svelte/reactivity";
  import { page } from "$app/state";
  import { SHELL_STACKED_QUERY } from "@pdmux/core";
  import MessagesSquareIcon from "@lucide/svelte/icons/messages-square";
  import PinIcon from "@lucide/svelte/icons/pin";
  import XIcon from "@lucide/svelte/icons/x";
  import { Button } from "#lib/components/ui/button/index.js";
  import { CONVERSATIONS_PATH } from "#lib/dashboard/shell-paths.js";
  import type { Target } from "#lib/conversations/model.js";
  import { getI18n } from "#lib/i18n/index.js";
  import type { ChatSource } from "../chat-source";
  import { focusTerminal } from "../focus-terminal";
  import { chatKey, runs } from "../model";
  import ChatView from "./chat-view.svelte";

  let { source, list = true, onTerminal }: {
    source: ChatSource;
    /** Whether a phone's sheet has a way to the page of every chat. A terminal window has no such place. */
    list?: boolean;
    onTerminal?: (target: Target) => void;
  } = $props();

  const i18n = getI18n();
  const words = $derived(i18n.t.chatPane);
  const chat = $derived(source.chat);
  const stacked = new MediaQuery(SHELL_STACKED_QUERY, false);
  // The page of every chat is the thread itself.
  const shown = $derived(chat.open && page.url.pathname !== CONVERSATIONS_PATH);
  // Here because every window mounts this frame, open or not.
  $effect(() => chat.reported(source.feed.hosts));
  $effect(() => chat.drawn(shown));

  /** Whether the keyboard was the terminal's when the panel opened. */
  let fromTerminal = false;
  $effect.pre(() => {
    if (shown) fromTerminal = document.activeElement?.closest("[data-pdmux-surface]") != null;
  });

  /**
   * Gives the keyboard back to the terminal. A press on a phone does so only where it was there before, or the
   * screen keyboard would come up; `keys`: closed from a keyboard, which is there already.
   */
  function close(keys = false): void {
    const back = keys || !stacked.current || fromTerminal;
    chat.close();
    if (back) focusTerminal();
  }

  function keydown(event: KeyboardEvent): void {
    if (event.key !== "Escape" || event.defaultPrevented || event.isComposing) return;
    // An Escape that closes a menu or a dialog inside the panel closes only that.
    const target = event.target instanceof Element ? event.target : null;
    if (target?.closest("[role='menu'], [role='listbox'], [role='dialog'], [aria-expanded='true']")) return;
    event.preventDefault();
    event.stopPropagation();
    close(true);
  }

  /** A drag this far down closes a phone's sheet; anything shorter puts it back. */
  const DRAG_CLOSES = 60;
  let dragFrom: number | null = null;
  let dragged = $state(0);
  let moved = false;

  function press(event: PointerEvent): void {
    dragFrom = event.clientY;
    moved = false;
    (event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);
  }
  function drag(event: PointerEvent): void {
    if (dragFrom === null) return;
    dragged = Math.max(0, event.clientY - dragFrom);
    if (dragged > 6) moved = true;
  }
  function release(): void {
    if (dragFrom === null) return;
    dragFrom = null;
    const far = dragged > DRAG_CLOSES;
    dragged = 0;
    if (far) close();
  }
  function cancel(): void {
    dragFrom = null;
    dragged = 0;
  }
  /** A tap, or Enter on the handle. The click that ends a drag is the drag's. */
  function tap(): void {
    if (!moved) close();
    moved = false;
  }
</script>

{#snippet frameButtons()}
  {#if chat.target}
    <Button
      variant={chat.pinned ? "secondary" : "ghost"}
      size="icon-sm"
      class="size-8 shrink-0 pointer-coarse:size-11"
      aria-label={words.pin}
      title={chat.pinned ? words.unpin : words.pin}
      aria-pressed={chat.pinned}
      disabled={!chat.pinned && !runs(chat.target)}
      data-testid="chat-pin"
      onclick={() => chat.togglePin()}
    >
      <PinIcon class={["size-4", chat.pinned && "fill-current"]} />
    </Button>
  {/if}
  <Button variant="ghost" size="icon-sm" class="size-8 shrink-0 pointer-coarse:size-11" aria-label={words.close} title={words.close} data-testid="chat-close" onclick={() => close()}>
    <XIcon class="size-4" />
  </Button>
{/snippet}

{#snippet toList()}
  <Button variant="ghost" size="icon" class="size-11 shrink-0" href={CONVERSATIONS_PATH} aria-label={words.list} title={words.list} data-testid="chat-list">
    <MessagesSquareIcon class="size-4" />
  </Button>
{/snippet}

{#if shown}
  <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
  <aside
    class="pdmux-chat"
    data-pdmux-region="chat"
    data-testid="chat-panel"
    aria-label={words.label}
    style:transform={dragged ? `translateY(${dragged}px)` : undefined}
    onkeydown={keydown}
  >
    {#if stacked.current}
      <button
        type="button"
        class="pdmux-chat-handle"
        aria-label={words.close}
        data-testid="chat-handle"
        onpointerdown={press}
        onpointermove={drag}
        onpointerup={release}
        onpointercancel={cancel}
        onclick={tap}
      ></button>
    {/if}
    {#if chat.target}
      {#key chatKey(chat.target)}
        <ChatView
          {source}
          target={chat.target}
          head={!stacked.current}
          actions={frameButtons}
          filterEnd={stacked.current && list ? toList : undefined}
          {onTerminal}
        />
      {/key}
    {:else}
      {#if !stacked.current}
        <div class="flex justify-end p-1">{@render frameButtons()}</div>
      {/if}
      <p class="text-muted-foreground px-6 py-8 text-center text-sm" data-testid="chat-empty">{words.empty}</p>
    {/if}
  </aside>
{/if}
