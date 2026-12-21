<script lang="ts">
  /**
   * The text of a select that shows a name a person typed (an organization, a member, a
   * notification target, a filter's value).
   *
   * ⚠ A BARE STRING IN `Select.Trigger` OVERFLOWS. The trigger is a nowrap flex row, so a
   * long name with no spaces runs under the chevron or out of the box. An app may
   * replace the trigger, so the shrinking lives here, in the text: in the trigger the span gives up
   * its width and ends in an ellipsis (the trigger carries the full name in `title`), in the
   * open list (`wrap`) it wraps at spaces, breaks inside a word only when the word alone is wider than the list, and shows all of it.
   */
  let { text, wrap = false, class: className = "" }: { text: string; wrap?: boolean; class?: string } = $props();
</script>

{#if wrap}
  <span class={["min-w-0 flex-1 wrap-anywhere whitespace-normal", className]} title={text} data-select-name="item">{text}</span>
{:else}
  <span class={["min-w-0 flex-1 truncate text-left", className]} data-select-name="trigger">{text}</span>
{/if}
