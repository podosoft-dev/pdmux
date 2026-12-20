<script lang="ts">
  /** One cost in a sentence, the amount heavier than its words, and under it quietly what kind of figure it is. */
  import InfoHint from "#lib/dashboard/components/info-hint.svelte";
  import { fmt, getI18n } from "#lib/i18n/index.js";
  import { judgeCostText } from "../outcome-period";
  import { aroundCost } from "../run-costs";

  let { usd, template, note = null, hint = null, help, quiet = false, testid }: {
    usd: number;
    /** The sentence with its `{cost}`. */
    template: string;
    /** Beside the amount: what it is the sum of. */
    note?: string | null;
    hint?: string | null;
    /** What the figure is made of, behind a circled i at the end of the sentence. */
    help?: string;
    /** On the run's page the words are quiet and the amount is not; in a step's detail both are plain. */
    quiet?: boolean;
    testid: string;
  } = $props();

  const i18n = getI18n();
  const cost = $derived(judgeCostText(usd, i18n.locale));
  const words = $derived(aroundCost(template));
</script>

{#if cost}
  <div class="min-w-0 break-words" data-testid={testid}>
    <p class={["tabular-nums", quiet && "text-muted-foreground text-sm"]} data-cost>{words.before}<span class={["font-medium", quiet && "text-foreground"]}>{cost}</span>{words.after}{#if note}{" "}<span class="text-muted-foreground">{note}</span>{/if}{#if help}<span class="-my-3 ms-1 inline-flex align-middle pointer-coarse:my-0"><InfoHint label={fmt(template, { cost })} text={help} /></span>{/if}</p>
    {#if hint}<p class="text-muted-foreground text-xs" data-cost-hint>{hint}</p>{/if}
  </div>
{/if}
