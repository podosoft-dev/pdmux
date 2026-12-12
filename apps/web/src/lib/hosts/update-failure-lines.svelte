<script lang="ts">
  /** The lines under a failed batch's toast: one sentence per reason (`failureReasons`). */
  let { lines }: { lines: string[] } = $props();
</script>

{#each lines as line, index (index)}
  <p data-pdmux-reason-line>{line}</p>
{/each}
