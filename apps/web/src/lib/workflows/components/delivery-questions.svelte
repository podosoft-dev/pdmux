<script lang="ts">
  /**
   * What a template asks that works in a repository on a host and carries the result further (`TemplateQuestions.delivery`):
   * where the checkout is and how its tests run, which hosts work and how many issues at once, who merges, and the labels that show how far an issue is. Each block shows
   * by its own flag. The gallery draws the fields, so an error stands at its field here as everywhere in the dialog.
   */
  import type { Snippet } from "svelte";
  import { getI18n } from "#lib/i18n/index.js";
  import ChoiceCards from "./choice-cards.svelte";
  import { DELIVERY_MERGES, type DeliveryAnswers, type DeliveryMerges, type TemplateAnswerField, type TemplateQuestions } from "../templates";

  let {
    asks,
    value,
    field,
  }: {
    asks: NonNullable<TemplateQuestions["delivery"]>;
    /** Written in place: it is the gallery's state. */
    value: DeliveryAnswers;
    field: Snippet<[TemplateAnswerField, string, string, (next: string) => void, string?, string?]>;
  } = $props();

  const words = $derived(getI18n().t.workflows.gallery.delivery);
  const choice = $derived<Record<DeliveryMerges, { title: string; what: string }>>({
    person: { title: words.mergesPerson, what: words.mergesPersonWhat },
    itself: { title: words.mergesItself, what: words.mergesItselfWhat },
  });
</script>

{#if asks.checkout}
  {@render field("folder", words.folder, value.folder, (next) => (value.folder = next), words.folderHelp, words.folderAbout)}
  {@render field("tests", words.tests, value.tests, (next) => (value.tests = next), words.testsHelp, words.testsAbout)}
  <div class="grid items-start gap-4 sm:grid-cols-2">
    {@render field("tag", words.tag, value.tag, (next) => (value.tag = next), words.tagHelp)}
    {@render field("atOnce", words.atOnce, value.atOnce, (next) => (value.atOnce = next), words.atOnceHelp)}
  </div>
{/if}
{#if asks.merges}
  <ChoiceCards id="template-merges-title" title={words.merges} bind:value={value.merges} choices={DELIVERY_MERGES.map((merges) => ({ value: merges, ...choice[merges] }))} testid="template-merges" />
{/if}
{#if asks.stages}
  <div class="grid gap-3" role="group" aria-labelledby="template-stages-title" aria-describedby="template-stages-help">
    <span class="grid gap-0.5">
      <span id="template-stages-title" class="text-sm font-medium">{words.stages}</span>
      <span id="template-stages-help" class="text-muted-foreground text-xs">{words.stagesHelp}</span>
    </span>
    <div class="grid items-start gap-3 sm:grid-cols-3" data-testid="template-stages">
      {@render field("working", words.working, value.stages.working, (next) => (value.stages.working = next))}
      {@render field("finished", words.finished[value.merges], value.stages.finished, (next) => (value.stages.finished = next))}
      {@render field("person", words.person, value.stages.person, (next) => (value.stages.person = next))}
    </div>
  </div>
{/if}
