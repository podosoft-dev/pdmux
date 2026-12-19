<script lang="ts">
  /**
   * What a command printed, in a box of its own that opens at the end: there a command says how it went. Text that
   * grows is followed while the end is in sight, and stays where it is for a person who scrolled up to read (`shownText`).
   */
  import { untrack } from "svelte";

  import { shownText } from "../live-output";

  let { text, label, testid = "workflow-step-output-block", held = null }: {
    text: string;
    label: string;
    testid?: string;
    /** Said under the box while somebody who scrolled up is not shown the newest text. */
    held?: string | null;
  } = $props();

  let box = $state<HTMLPreElement | null>(null);
  let atEnd = true;
  let shown = $state(untrack(() => text));
  const measure = (): void => {
    if (box) atEnd = box.scrollHeight - box.scrollTop - box.clientHeight < 2;
  };
  $effect.pre(() => {
    const next = text;
    untrack(() => {
      measure();
      shown = shownText(shown, next, atEnd);
    });
  });
  $effect(() => {
    void shown;
    if (box && atEnd) box.scrollTop = box.scrollHeight;
  });
  function scrolled(): void {
    measure();
    if (atEnd) shown = text;
  }
</script>

<!-- `min-w-0` and `wrap-anywhere`: a line with no space in it wraps inside its box instead of widening the page. A keyboard scrolls it too. -->
<!-- svelte-ignore a11y_no_noninteractive_tabindex -->
<pre bind:this={box} onscroll={scrolled} tabindex="0" aria-label={label} class="border-line-soft bg-background focus-visible:ring-ring/50 max-h-40 min-w-0 overflow-auto rounded-sm border p-2 font-mono text-2xs whitespace-pre-wrap outline-none select-text wrap-anywhere focus-visible:ring-3" data-testid={testid}>{shown}</pre>
{#if held && shown !== text}<p class="text-muted-foreground" data-testid="workflow-output-held">{held}</p>{/if}
