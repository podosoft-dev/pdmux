<script lang="ts">
  /** All, the AI chat, the notes, or one other end's notes; and the search of what is loaded, opened from the menu. */
  import type { Snippet } from "svelte";
  import ChevronDownIcon from "@lucide/svelte/icons/chevron-down";
  import XIcon from "@lucide/svelte/icons/x";
  import { Button } from "#lib/components/ui/button/index.js";
  import * as DropdownMenu from "#lib/components/ui/dropdown-menu/index.js";
  import { Input } from "#lib/components/ui/input/index.js";
  import { getI18n } from "#lib/i18n/index.js";
  import { endKey, endWords } from "#lib/notes/thread-model.js";
  import type { NoteEnd } from "#lib/notes/types.js";
  import type { ChatFilter } from "../thread-view";

  let { filter, senders, finding = $bindable(), words = $bindable(), onChoose, menu, end }: {
    filter: ChatFilter;
    senders: NoteEnd[];
    finding: boolean;
    words: string;
    onChoose: (next: ChatFilter) => void;
    menu?: Snippet;
    end?: Snippet;
  } = $props();

  const i18n = getI18n();
  const copy = $derived(i18n.t.chat);
  const chosen = $derived.by(() => {
    if (filter.kind !== "end") return null;
    const key = filter.key;
    const found = senders.find((one) => endKey(one) === key);
    return found ? endWords(found, i18n.t.notes).name : null;
  });
  const pill = "tap-target shrink-0 rounded-full px-2.5";
  const KINDS = ["all", "ai", "notes"] as const;
</script>

<div class="mx-auto flex w-full max-w-3xl shrink-0 items-center gap-1 px-3 py-1.5" data-testid="chat-filters">
  <!-- On the narrowest panel the choices scroll; the menu and the frame's buttons stay. -->
  <div class="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto py-0.5 [scrollbar-width:none]" role="group" aria-label={copy.filters}>
  {#each KINDS as kind (kind)}
    <Button variant={filter.kind === kind ? "secondary" : "ghost"} size="sm" class={pill} aria-pressed={filter.kind === kind} onclick={() => onChoose({ kind })} data-testid={`chat-filter-${kind}`}>{copy[kind]}</Button>
  {/each}
  {#if senders.length > 0 || filter.kind === "end"}
    <DropdownMenu.Root>
      <DropdownMenu.Trigger>
        {#snippet child({ props })}
          <Button {...props} variant={filter.kind === "end" ? "secondary" : "ghost"} size="sm" class={pill} aria-pressed={filter.kind === "end"} data-testid="chat-filter-sender"><span class="max-w-28 truncate">{chosen ?? copy.bySender}</span><ChevronDownIcon aria-hidden="true" /></Button>
        {/snippet}
      </DropdownMenu.Trigger>
      <DropdownMenu.Content align="start" class="max-h-64 max-w-72">
        {#each senders as sender (endKey(sender))}
          {@const named = endWords(sender, i18n.t.notes)}
          <DropdownMenu.Item class="min-h-9 pointer-coarse:min-h-11" onSelect={() => onChoose({ kind: "end", key: endKey(sender) })} data-testid="chat-sender">
            <span class="truncate">{named.name}</span>
            {#if named.host || named.chip}<span class="text-muted-foreground truncate text-xs">{named.host ?? named.chip}</span>{/if}
          </DropdownMenu.Item>
        {/each}
      </DropdownMenu.Content>
    </DropdownMenu.Root>
  {/if}
  </div>
  {#if menu || end}
    <div class="flex shrink-0 items-center gap-1">{@render menu?.()}{@render end?.()}</div>
  {/if}
</div>
{#if finding}
  <div class="mx-auto flex w-full max-w-3xl shrink-0 items-center gap-1 px-3 pb-1.5">
    <!-- A press on the menu's "find" means typing next. -->
    <!-- svelte-ignore a11y_autofocus -->
    <Input autofocus class="h-8 min-w-0 flex-1 text-base! min-[900px]:text-sm! pointer-coarse:h-11" type="search" placeholder={copy.find} aria-label={copy.find} bind:value={words} data-testid="chat-find-input" />
    <Button variant="ghost" size="icon-sm" class="tap-target shrink-0" aria-label={copy.findClose} title={copy.findClose} onclick={() => { finding = false; words = ""; }} data-testid="chat-find-close"><XIcon aria-hidden="true" /></Button>
  </div>
{/if}
