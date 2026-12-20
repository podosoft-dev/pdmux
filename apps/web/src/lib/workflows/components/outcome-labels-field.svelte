<script lang="ts">
  /**
   * One outcome's names in other languages: a box per language, built as the approval options' translation boxes are.
   * An empty box shows the name. The name itself (what templates and lines read) is edited in the row above.
   */
  import { Input } from "#lib/components/ui/input/index.js";
  import { Label } from "#lib/components/ui/label/index.js";
  import { fmt, getI18n } from "#lib/i18n/index.js";
  import { LOCALES, localeNames } from "#lib/i18n/messages.js";
  import { outcomeLabelIn, outcomeLanguages, withOutcomeLabel } from "../outcome-labels";

  let {
    id,
    row,
    siblings,
    editable,
    onChange,
  }: {
    id: string;
    row: Record<string, unknown>;
    /** Every row of the node, so a language written on any of them has a box on each. */
    siblings: readonly Record<string, unknown>[];
    editable: boolean;
    onChange: (row: Record<string, unknown>) => void;
  } = $props();

  const i18n = getI18n();
  const copy = $derived(i18n.t.workflows.sheet);
  const name = $derived(typeof row.name === "string" ? row.name : "");
  const languages = $derived(outcomeLanguages(siblings, LOCALES));
</script>

<div class="grid gap-1.5" data-testid="workflow-outcome-labels">
  <p class="flex flex-wrap gap-x-2 text-xs"><span>{copy.outcomeLabels}</span><span class="text-muted-foreground">{copy.outcomeLabelsEmpty}</span></p>
  <div class="grid grid-cols-[minmax(0,6rem)_minmax(0,1fr)] items-center gap-x-2 gap-y-1.5">
    {#each languages as language (language)}
      <Label for={`${id}-${language}`} class="text-muted-foreground truncate text-xs" title={localeNames[language] ?? language}>{localeNames[language] ?? language}</Label>
      <Input class="tap-target" id={`${id}-${language}`} value={outcomeLabelIn(row, language)} placeholder={name} disabled={!editable} autocomplete="off"
        aria-label={fmt(copy.outcomeLabelIn, { name, language: localeNames[language] ?? language })}
        oninput={(event) => onChange(withOutcomeLabel(row, language, event.currentTarget.value))} data-testid="workflow-outcome-label" data-language={language} />
    {/each}
  </div>
</div>
