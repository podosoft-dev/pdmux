<script lang="ts">
  /**
   * Several AIs of one step, each a row: the names an AI that an earlier step answers may come to (`aiFrom`), or, `labelled`,
   * an AI for each label of the issue, tried from the top (`aiByLabel`).
   */
  import PlusIcon from "@lucide/svelte/icons/plus";
  import XIcon from "@lucide/svelte/icons/x";
  import { Button } from "#lib/components/ui/button/index.js";
  import { Input } from "#lib/components/ui/input/index.js";
  import type { AiRow } from "#lib/ais/ais.js";
  import { fmt, getI18n } from "#lib/i18n/index.js";
  import type { LabelledAi } from "../ai-fields";
  import AiChoice from "./ai-choice.svelte";

  let {
    id,
    pairs,
    labelled,
    max,
    rows,
    editable,
    onChange,
  }: {
    id: string;
    pairs: readonly LabelledAi[];
    labelled: boolean;
    max: number;
    rows: readonly AiRow[] | null;
    editable: boolean;
    onChange: (pairs: LabelledAi[]) => void;
  } = $props();

  const i18n = getI18n();
  const copy = $derived(i18n.t.workflows.sheet);
  const change = (index: number, part: Partial<LabelledAi>): void => onChange(pairs.map((pair, at) => (at === index ? { ...pair, ...part } : pair)));
</script>

<div class="grid min-w-0 grid-cols-1 gap-2" data-testid={labelled ? "workflow-ai-labels" : "workflow-ai-names"}>
  {#each pairs as pair, index (index)}
    <div class={["grid min-w-0 items-start gap-2", labelled ? "grid-cols-[minmax(0,2fr)_minmax(0,3fr)_auto]" : "grid-cols-[minmax(0,1fr)_auto]"]} data-testid="workflow-ai-pair">
      {#if labelled}<Input class="tap-target" value={pair.label} disabled={!editable} placeholder={copy.aiLabelText} aria-label={fmt(copy.aiLabelNth, { n: index + 1 })} autocapitalize="none" autocomplete="off" spellcheck={false} oninput={(event) => change(index, { label: event.currentTarget.value })} data-testid="workflow-ai-label" />{/if}
      <div class="grid min-w-0 grid-cols-1 gap-1"><AiChoice id={`${id}-${index}`} value={pair.ai} {rows} own={copy.aiPick} label={fmt(copy.aiNth, { n: index + 1 })} {editable} testid="workflow-ai-pair-ai" onChange={(name) => change(index, { ai: name ?? "" })} /></div>
      <Button variant="ghost" size="icon" class="size-9 pointer-coarse:size-11" disabled={!editable} onclick={() => onChange(pairs.filter((_, at) => at !== index))} aria-label={fmt(copy.aiPairRemove, { n: index + 1 })} data-testid="workflow-ai-pair-remove"><XIcon class="size-4" aria-hidden="true" /></Button>
    </div>
  {/each}
  {#if editable && pairs.length < max}
    <Button {id} variant="outline" size="sm" class="tap-target w-fit" onclick={() => onChange([...pairs, { label: "", ai: "" }])} data-testid="workflow-ai-pair-add"><PlusIcon class="size-4" aria-hidden="true" />{labelled ? copy.aiLabelAdd : copy.aiNameAdd}</Button>
  {/if}
</div>
