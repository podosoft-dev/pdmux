<script lang="ts">
  /**
   * Which way a run goes on past a step that is skipped: one row for each way, with the step it leads to. Ways that
   * would answer an approval for a person stand under them, not for choosing, with the reason.
   */
  import { RadioGroup } from "bits-ui";
  import { getI18n } from "#lib/i18n/index.js";
  import type { SkipQuestion, SkipWay } from "../run-skip";

  let { question, chosen = $bindable() }: {
    question: SkipQuestion;
    /** The row chosen, by its place; null while a person has not chosen. */
    chosen: number | null;
  } = $props();

  const i18n = getI18n();
  const words = $derived(i18n.t.workflows.runView.skipWays);
</script>

{#snippet text(way: SkipWay)}
  <span class="grid min-w-0 gap-0.5 text-left">
    <span class="wrap-anywhere">{way.label}</span>
    <span class="text-muted-foreground text-xs wrap-anywhere" data-testid="workflow-skip-way-to">{way.to}</span>
  </span>
{/snippet}

<div class="grid min-w-0 gap-2">
  {#if question.ways.length > 0}
    <p id="workflow-skip-ways-title" class="text-sm font-medium">{words.title}</p>
    {#if question.required}<p id="workflow-skip-ways-why" class="text-muted-foreground text-xs break-words" data-testid="workflow-skip-ways-required">{words.required}</p>{/if}
    <RadioGroup.Root
      class="grid min-w-0 gap-1 p-0.5"
      aria-labelledby="workflow-skip-ways-title"
      aria-describedby={question.required ? "workflow-skip-ways-why" : undefined}
      required={question.required}
      bind:value={() => (chosen === null ? "" : String(chosen)), (next) => (chosen = next === "" ? null : Number(next))}
      data-testid="workflow-skip-ways"
    >
      {#each question.ways as way, index (way.branch ?? "")}
        <RadioGroup.Item
          value={String(index)}
          class="border-input hover:bg-accent data-[state=checked]:border-primary focus-visible:ring-ring flex min-h-9 w-full min-w-0 items-start gap-2 rounded-md border px-2.5 py-1.5 text-sm outline-none focus-visible:ring-2 pointer-coarse:min-h-11"
          data-testid="workflow-skip-way"
          data-branch={way.branch ?? ""}
        >
          {#snippet children({ checked })}
            <span class={["mt-0.5 flex size-4 shrink-0 items-center justify-center rounded-full border", checked ? "border-primary" : "border-muted-foreground"]} aria-hidden="true">
              {#if checked}<span class="bg-primary size-2 rounded-full"></span>{/if}
            </span>
            {@render text(way)}
          {/snippet}
        </RadioGroup.Item>
      {/each}
    </RadioGroup.Root>
  {/if}
  {#if question.closed.length > 0}
    <p class="text-muted-foreground text-xs break-words" data-testid="workflow-skip-closed-why">{question.reason}</p>
    <ul class="grid min-w-0 gap-1 p-0.5" data-testid="workflow-skip-closed">
      {#each question.closed as way (way.branch)}
        <li class="border-input text-muted-foreground min-w-0 rounded-md border border-dashed px-2.5 py-1.5 ps-8.5 text-sm" data-testid="workflow-skip-way-closed" data-branch={way.branch ?? ""}>{@render text(way)}</li>
      {/each}
    </ul>
  {/if}
</div>
