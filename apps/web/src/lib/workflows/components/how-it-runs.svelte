<script lang="ts">
  /**
   * An issue template's "how it runs": without a person to the end, chosen at first, or with a
   * person's answers at the important moments (`TemplateRuns`). Each choice says, in the template's own
   * words (`runWords`), what runs by itself, where a person is asked, what is left for one at the end,
   * and under that the risk that is real there. Both choices always show all of it, so choosing one
   * moves nothing. What a person still answers, the terminal and when an issue comes back are behind
   * the info button at the heading, the way a page title keeps its explanation.
   */
  import { RadioGroup } from "bits-ui";
  import InfoHint from "#lib/dashboard/components/info-hint.svelte";
  import { getI18n } from "#lib/i18n/index.js";
  import { runWords, type IssueTemplateId } from "../run-words";
  import { TEMPLATE_RUNS, type TemplateRuns } from "../templates";

  let { value = $bindable("alone"), template }: { value?: TemplateRuns; template: IssueTemplateId } = $props();

  const i18n = getI18n();
  const words = $derived(i18n.t.workflows.gallery);
  const title = (runs: TemplateRuns): string => (runs === "alone" ? words.runsAlone : words.runsAsks);
  const said = (runs: TemplateRuns) => runWords(i18n.t.workflows, template, runs);
</script>

<div class="grid gap-1.5">
  <div class="flex items-center gap-1">
    <span id="template-runs-title" class="text-sm font-medium">{words.runs}</span>
    <InfoHint label={words.runs}>
      <div class="grid gap-1.5 whitespace-normal" data-testid="template-runs-info" data-runs={value}>
        {#if value === "alone"}
          <p class="font-medium">{words.runsInfo.alone}</p>
          <ul class="list-disc pl-4">
            <li>{words.runsInfo.blocked}</li>
            <li>{words.runsInfo.folder}</li>
            <li>{words.runsInfo.judge}</li>
          </ul>
        {/if}
        <p>{words.runsInfo.terminal}</p>
        <p data-testid="template-runs-again">{said(value).again}</p>
      </div>
    </InfoHint>
  </div>
  <RadioGroup.Root
    {value}
    onValueChange={(next) => (value = next === "asks" ? "asks" : "alone")}
    aria-labelledby="template-runs-title"
    class="grid gap-2 sm:grid-cols-2"
    data-testid="template-runs"
  >
    {#each TEMPLATE_RUNS as runs (runs)}
      <RadioGroup.Item
        value={runs}
        class="border-input hover:bg-accent/50 focus-visible:border-ring focus-visible:ring-ring/50 data-[state=checked]:border-foreground/50 flex min-h-11 items-start gap-3 rounded-md border p-3 text-left outline-none focus-visible:ring-3"
        data-testid="template-runs-choice"
        data-runs={runs}
      >
        {#snippet children({ checked })}
          <span class="border-input mt-0.5 flex size-4 shrink-0 items-center justify-center rounded-full border" aria-hidden="true">
            {#if checked}<span class="bg-foreground size-2 rounded-full"></span>{/if}
          </span>
          <span class="grid gap-1">
            <span class="text-sm font-medium">{title(runs)}</span>
            <span class="text-muted-foreground text-xs" data-testid="template-runs-what">{said(runs).what}</span>
            <span class="text-muted-foreground text-xs" data-testid="template-runs-risk">{said(runs).risk}</span>
          </span>
        {/snippet}
      </RadioGroup.Item>
    {/each}
  </RadioGroup.Root>
</div>
