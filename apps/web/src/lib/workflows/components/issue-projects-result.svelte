<script lang="ts">
  /** The repositories an `issue.find` could not read, each with why, and how many it did not get to. Which one it chose is among the step's facts. */
  import { getI18n } from "#lib/i18n/index.js";
  import { notLookedText, projectErrorsOf, projectErrorText } from "../issue-project-result";

  let { output }: { output: Record<string, unknown> | null } = $props();
  const i18n = getI18n();
  const copy = $derived(i18n.t.workflows);
  const errors = $derived(projectErrorsOf(output));
  const notLooked = $derived(notLookedText(output, copy));
</script>

{#if errors.length > 0 || notLooked}
  <div class="grid min-w-0 gap-1 text-xs" data-testid="workflow-projects-result">
    {#if errors.length > 0}
      <p class="font-medium">{copy.issueProjects.notRead}</p>
      <ul class="grid min-w-0 gap-1">
        {#each errors as error, index (index)}
          <li class="min-w-0 wrap-anywhere" data-testid="workflow-project-unread" data-project={error.project}>
            <bdi class="font-medium">{error.project}</bdi> <span class="text-muted-foreground">{projectErrorText(error, copy)}</span>
          </li>
        {/each}
      </ul>
    {/if}
    {#if notLooked}<p class="text-muted-foreground" data-testid="workflow-projects-not-looked">{notLooked}</p>{/if}
  </div>
{/if}
