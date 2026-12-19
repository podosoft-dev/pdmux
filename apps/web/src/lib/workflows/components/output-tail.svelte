<script lang="ts">
  /**
   * What a command printed, in a box of its own that opens at the end: there a command says how it went. Text that
   * grows is followed while the end is in sight, and stays where it is for a person who scrolled up to read.
   */
  let { text, label, testid = "workflow-step-output-block" }: { text: string; label: string; testid?: string } = $props();

  let box = $state<HTMLPreElement | null>(null);
  let atEnd = true;
  $effect.pre(() => {
    void text;
    if (box) atEnd = box.scrollHeight - box.scrollTop - box.clientHeight < 2;
  });
  $effect(() => {
    void text;
    if (box && atEnd) box.scrollTop = box.scrollHeight;
  });
</script>

<!-- `min-w-0` and `wrap-anywhere`: a line with no space in it wraps inside its box instead of widening the page. A keyboard scrolls it too. -->
<!-- svelte-ignore a11y_no_noninteractive_tabindex -->
<pre bind:this={box} tabindex="0" aria-label={label} class="border-line-soft bg-background focus-visible:ring-ring/50 max-h-40 min-w-0 overflow-auto rounded-sm border p-2 font-mono text-2xs whitespace-pre-wrap outline-none select-text wrap-anywhere focus-visible:ring-3" data-testid={testid}>{text}</pre>
