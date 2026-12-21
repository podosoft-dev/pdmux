<script lang="ts">
  /**
   * An issue's key, as a link to the tracker when the server gave a web address for it, as the runs list draws it.
   * ⚠ The address and the key came from a tracker: only http and https become a link (`subjectHref`).
   */
  import ExternalLinkIcon from "@lucide/svelte/icons/external-link";
  import { subjectHref } from "../queue-text";

  let { subject, class: className = "", testId = "workflow-issue-key" }: { subject: { key: string; url: string | null }; class?: string; testId?: string } = $props();
  const href = $derived(subjectHref(subject.url));
</script>

{#if href}
  <a class={["inline-flex min-w-0 max-w-full items-center gap-1 hover:underline pointer-coarse:min-h-11", className]} {href} target="_blank" rel="noopener noreferrer" data-testid={testId} data-issue-key={subject.key}><span class="truncate">{subject.key}</span><ExternalLinkIcon class="size-3 shrink-0" aria-hidden="true" /></a>
{:else}
  <span class={["inline-block min-w-0 max-w-full truncate align-bottom", className]} data-testid={testId} data-issue-key={subject.key}>{subject.key}</span>
{/if}
