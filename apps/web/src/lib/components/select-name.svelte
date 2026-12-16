<script lang="ts">
  /**
   * The text of a select that shows a name a person typed (a host, a repository, a
   * connection, a workflow step).
   *
   * ⚠ A BARE STRING IN `Select.Trigger` OVERFLOWS. The trigger is a nowrap flex row, so a
   * long name with no spaces runs under the chevron or out of the box. The trigger itself is
   * a managed file, so the shrinking lives here, in the text: in the trigger the span gives up
   * its width and ends in an ellipsis (the trigger carries the full name in `title`), in the
   * open list (`wrap`) it breaks anywhere and shows all of it.
   */
  let { text, wrap = false }: { text: string; wrap?: boolean } = $props();
</script>

{#if wrap}
  <span class="min-w-0 flex-1 break-all whitespace-normal" title={text} data-select-name="item">{text}</span>
{:else}
  <span class="min-w-0 flex-1 truncate text-left" data-select-name="trigger">{text}</span>
{/if}
