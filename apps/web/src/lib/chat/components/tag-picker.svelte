<script lang="ts">
  /**
   * The sessions and hosts an @ can name, over the box it is written in. The keyboard stays in the box
   * (`composer-box.svelte`): `active` is the row its Enter takes, and the box names it with `aria-activedescendant`.
   */
  import ServerIcon from "@lucide/svelte/icons/server";
  import SquareTerminalIcon from "@lucide/svelte/icons/square-terminal";
  import { fmt, getI18n } from "#lib/i18n/index.js";
  import { counted } from "#lib/notes/thread-model.js";
  import { tagKey, type Choice } from "../tag-model";

  let { id, choices, active, onPick }: {
    id: string;
    choices: readonly Choice[];
    active: number;
    onPick: (choice: Choice) => void;
  } = $props();

  const i18n = getI18n();
  const copy = $derived(i18n.t.chatTags);

  let list = $state<HTMLElement | null>(null);
  /** What there is above the box, as far as the window shows it. */
  let room = $state<number>();
  $effect(() => {
    void choices;
    const box = list?.parentElement?.getBoundingClientRect();
    const frame = list?.closest("[data-testid='chat-view']")?.getBoundingClientRect();
    if (box) room = Math.max(96, box.top - Math.max(0, frame?.top ?? 0) - 8);
  });
  $effect(() => {
    list?.children[active]?.scrollIntoView({ block: "nearest" });
  });
</script>

<!-- A press keeps the focus, and with it a phone's keyboard, in the box. -->
<div
  bind:this={list}
  {id}
  role="listbox"
  tabindex="-1"
  aria-label={copy.list}
  class="bg-popover text-popover-foreground absolute inset-x-3 bottom-full z-20 mb-1 max-h-64 overflow-y-auto overscroll-contain rounded-xl border p-1 shadow-md"
  style:max-height={room === undefined ? undefined : `min(16rem, ${room}px)`}
  onmousedown={(event) => event.preventDefault()}
  data-testid="chat-tag-list"
>
  {#each choices as choice, at (tagKey(choice.tag))}
    {@const { tag } = choice}
    <!-- svelte-ignore a11y_click_events_have_key_events -->
    <div
      id={`${id}-${at}`}
      role="option"
      tabindex="-1"
      aria-selected={at === active}
      class={["flex min-h-8 cursor-pointer items-center gap-2 rounded-md px-2 py-1 text-sm pointer-coarse:min-h-11", at === active ? "bg-state-selected" : "hover:bg-state-hover"]}
      onclick={() => onPick(choice)}
      data-testid="chat-tag-option"
    >
      {#if tag.kind === "host"}
        <ServerIcon class="text-muted-foreground size-4 shrink-0" aria-hidden="true" />
        <span class="min-w-0 truncate font-medium">{tag.host}</span>
        <span class="text-muted-foreground ml-auto shrink-0 text-xs">{counted(choice.receivers, copy.wholeOne, copy.whole)}</span>
      {:else}
        <SquareTerminalIcon class="text-muted-foreground size-4 shrink-0" aria-hidden="true" />
        <span class="min-w-0 truncate">{tag.name}</span>
        <span class="text-muted-foreground ml-auto max-w-1/2 shrink-0 truncate text-xs">{choice.inRun ? fmt(copy.inRun, { host: tag.host }) : tag.host}</span>
      {/if}
    </div>
  {/each}
</div>
