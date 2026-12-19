<script lang="ts">
  /**
   * The entries of a conversation, oldest first: who said what, and each tool as a line that opens to what it was given and what
   * came back.
   *
   * ⚠ TEXT IS TEXT. What the AI, a tool or a web page wrote is never drawn as markup or markdown, and no address in it is a link.
   */
  import ChevronDownIcon from "@lucide/svelte/icons/chevron-down";
  import { Button } from "#lib/components/ui/button/index.js";
  import type { Conversation } from "@pdmux/core";
  import { fmt, getI18n } from "#lib/i18n/index.js";
  import { entryView } from "../conversation";
  import { formatFlowClock, formatFlowDateTime } from "../time";

  let { conversation, name, opened = [] }: {
    conversation: Conversation;
    /** Names this conversation on the page, for the ids of what its lines open. */
    name: string;
    /** The tools open at first, by their entries' ids. */
    opened?: string[];
  } = $props();

  const i18n = getI18n();
  const copy = $derived(i18n.t.workflows.runView.conversation);
  const views = $derived(conversation.entries.map((entry) => entryView(entry, copy)));
  // svelte-ignore state_referenced_locally
  let open = $state<string[]>(opened);
  const press = (id: string): void => {
    open = open.includes(id) ? open.filter((one) => one !== id) : [...open, id];
  };
</script>

{#snippet who(label: string, subagent: boolean, at: string | null)}
  <p class="text-muted-foreground flex min-w-0 flex-wrap items-baseline gap-x-2">
    <span class="text-foreground font-medium">{label}</span>
    {#if subagent}<span data-testid="workflow-conversation-subagent">{copy.subagent}</span>{/if}
    {#if at}<time class="font-mono text-2xs tabular-nums" datetime={at} title={formatFlowDateTime(at, i18n.locale)}>{formatFlowClock(at, i18n.locale)}</time>{/if}
  </p>
{/snippet}

{#snippet block(label: string, text: string)}
  <p class="text-muted-foreground">{label}</p>
  <pre class="bg-muted min-w-0 rounded-sm p-2 font-mono text-2xs whitespace-pre-wrap select-text wrap-anywhere">{text}</pre>
{/snippet}

<ol class="grid min-w-0 gap-3 p-3">
  {#each views as entry (entry.id)}
    <li class="grid min-w-0 gap-1" data-testid="workflow-conversation-entry" data-kind={entry.kind}>
      {#if entry.tool}
        {@const tool = entry.tool}
        {@const isOpen = open.includes(entry.id)}
        {@const panel = `conversation-${name}-${entry.id}`}
        <Button
          variant="ghost"
          size="sm"
          class="hover:bg-state-hover aria-expanded:bg-transparent aria-expanded:hover:bg-state-hover dark:hover:bg-state-hover relative -mx-2 h-auto min-h-7 min-w-0 justify-start gap-2 py-1 pr-8 pl-[7px] text-left text-xs font-normal pointer-coarse:min-h-11"
          aria-expanded={isOpen}
          aria-controls={isOpen ? panel : undefined}
          onclick={() => press(entry.id)}
          data-testid="workflow-conversation-tool"
        >
          <span class="text-muted-foreground shrink-0">{entry.who}</span>
          {#if entry.subagent}<span class="text-muted-foreground shrink-0">{copy.subagent}</span>{/if}
          <span class="max-w-40 min-w-8 truncate font-medium">{tool.name}</span>
          <span class="text-muted-foreground min-w-0 flex-1 truncate font-mono text-2xs">{tool.line}</span>
          {#if tool.failed}<span class="text-status-danger shrink-0">{copy.failed}</span>{/if}
          <ChevronDownIcon class={["text-muted-foreground absolute top-1/2 right-2 size-3.5 -translate-y-1/2 motion-safe:transition-[rotate]", isOpen && "rotate-180"]} aria-hidden="true" />
        </Button>
        {#if isOpen}
          <div id={panel} class="grid min-w-0 gap-1 pb-1" data-testid="workflow-conversation-tool-detail">
            {#if tool.input}{@render block(copy.input, tool.input)}{/if}
            {#if tool.inputCut}<p class="text-muted-foreground">{copy.cut}</p>{/if}
            {#if tool.result}
              {@render block(copy.result, tool.result)}
              {#if entry.cut}<p class="text-muted-foreground">{copy.cut}</p>{/if}
            {:else}<p class="text-muted-foreground">{tool.result === null ? copy.noResult : copy.emptyResult}</p>{/if}
            {#if entry.others > 0}<p class="text-muted-foreground">{fmt(copy.others, { count: entry.others })}</p>{/if}
          </div>
        {/if}
      {:else if entry.kind === "gap"}
        <p class="text-muted-foreground">{entry.text}</p>
      {:else}
        {@render who(entry.who, entry.subagent, entry.at)}
        {#if entry.text}<p dir="auto" class={["text-ui min-w-0 whitespace-pre-wrap select-text wrap-anywhere", entry.kind === "prompt" && "bg-muted rounded-sm p-2"]} data-testid="workflow-conversation-text">{entry.text}</p>{/if}
        {#if entry.cut}<p class="text-muted-foreground">{copy.cut}</p>{/if}
        {#if entry.others > 0}<p class="text-muted-foreground">{fmt(copy.others, { count: entry.others })}</p>{/if}
      {/if}
    </li>
  {/each}
</ol>
