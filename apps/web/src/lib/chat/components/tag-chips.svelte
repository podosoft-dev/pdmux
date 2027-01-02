<script lang="ts">
  /** Who the words are for instead of the open session, each to be taken away again. */
  import ServerIcon from "@lucide/svelte/icons/server";
  import SquareTerminalIcon from "@lucide/svelte/icons/square-terminal";
  import XIcon from "@lucide/svelte/icons/x";
  import { Button } from "#lib/components/ui/button/index.js";
  import { fmt, getI18n } from "#lib/i18n/index.js";
  import { resolve, tagKey, type Known, type Tag } from "../tag-model";

  let { tags, known, disabled, onRemove }: {
    tags: readonly Tag[];
    /** Null while who can receive is not known yet. */
    known: Known | null;
    disabled: boolean;
    onRemove: (tag: Tag) => void;
  } = $props();

  const i18n = getI18n();
  const copy = $derived(i18n.t.chatTags);
  const nameOf = (tag: Tag): string => (tag.kind === "host" ? tag.host : `${tag.name}, ${tag.host}`);
</script>

<ul class="col-span-full flex max-h-24 min-w-0 flex-wrap gap-1 overflow-y-auto" aria-label={copy.to} data-testid="chat-tags">
  {#each tags as tag (tagKey(tag))}
    {@const nobody = known !== null && resolve([tag], known).to.length === 0}
    <li class={["flex max-w-full min-w-0 items-center gap-1.5 rounded-lg border pl-2 text-xs", nobody && "text-status-danger"]} data-testid="chat-tag">
      {#if tag.kind === "host"}
        <ServerIcon class="size-3.5 shrink-0" aria-hidden="true" />
        <bdi class="min-w-0 truncate font-medium">{tag.host}</bdi>
        <span class={["shrink-0", !nobody && "text-muted-foreground"]}>{nobody ? copy.cannot : copy.everyone}</span>
      {:else}
        <SquareTerminalIcon class="size-3.5 shrink-0" aria-hidden="true" />
        <bdi class="min-w-0 truncate font-medium">{tag.name}</bdi>
        <span class={["min-w-0 truncate", nobody ? "shrink-0" : "text-muted-foreground"]}>{nobody ? copy.cannot : tag.host}</span>
      {/if}
      <Button variant="ghost" size="icon-sm" class="size-7 shrink-0 pointer-coarse:size-11" {disabled} aria-label={fmt(copy.remove, { name: nameOf(tag) })} onclick={() => onRemove(tag)}>
        <XIcon class="size-3.5" aria-hidden="true" />
      </Button>
    </li>
  {/each}
</ul>
