<script lang="ts">
  /** What is wrong with a workflow document, one line each (`problemLines`): the import dialog's and the JSON dialog's. */
  let { problems, testid, scrolls = false }: { problems: readonly string[]; testid: string; /** In a dialog of one height, which the list must not push out; another dialog scrolls as a whole. */ scrolls?: boolean } = $props();
</script>

{#if problems.length > 0}
  <!-- A path or an id has no space to break at, so a line may break anywhere rather than run out of a phone's dialog. -->
  <ul class="text-status-danger grid min-w-0 gap-1 text-xs wrap-anywhere {scrolls ? 'max-h-40 overflow-y-auto' : ''}" data-testid={testid}>
    {#each problems as problem, index (index)}<li class="min-w-0">{problem}</li>{/each}
  </ul>
{/if}
