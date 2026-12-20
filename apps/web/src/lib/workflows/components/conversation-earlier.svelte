<script lang="ts">
  /** The way back through a long conversation: the button that reads what is before its first entry here, and what came of it. */
  import { Button } from "#lib/components/ui/button/index.js";
  import { getI18n } from "#lib/i18n/index.js";

  let { more, reading, said, onpress }: {
    /** There is an earlier part. */
    more: boolean;
    reading: boolean;
    said: string;
    onpress: () => void;
  } = $props();

  const i18n = getI18n();
  const copy = $derived(i18n.t.workflows.runView.conversation);
  let button = $state<HTMLElement | null>(null);

  export const hasFocus = (): boolean => button !== null && document.activeElement === button;
</script>

<!-- Not `disabled` while it reads: that would take the focus from whoever pressed it. -->
{#if more}<Button bind:ref={button} variant="outline" size="sm" class="tap-target aria-disabled:opacity-50" aria-disabled={reading} onclick={() => { if (!reading) onpress(); }} data-testid="workflow-step-conversation-earlier">{reading ? copy.earlierReading : copy.earlier}</Button>{/if}
<p role="status" class="text-muted-foreground min-w-0 wrap-anywhere empty:hidden" data-testid="workflow-step-conversation-earlier-said">{said}</p>
