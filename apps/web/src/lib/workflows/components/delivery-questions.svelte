<script lang="ts">
  /**
   * What a template asks that works in a repository on a host and carries the result further (`TemplateQuestions.delivery`):
   * where the checkout is and how its tests run, which hosts work and how many issues at once, who merges, and the labels that show how far an issue is. Each block shows
   * by its own flag. The gallery draws the fields, so an error stands at its field here as everywhere in the dialog.
   */
  import type { Snippet } from "svelte";
  import { RadioGroup } from "bits-ui";
  import { getI18n } from "#lib/i18n/index.js";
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
  <div class="grid gap-1.5">
    <span id="template-merges-title" class="text-sm font-medium">{words.merges}</span>
    <RadioGroup.Root value={value.merges} onValueChange={(next) => (value.merges = next === "itself" ? "itself" : "person")} aria-labelledby="template-merges-title" class="grid gap-2 sm:grid-cols-2" data-testid="template-merges">
      {#each DELIVERY_MERGES as merges (merges)}
        <RadioGroup.Item
          value={merges}
          class="border-input hover:bg-accent/50 focus-visible:border-ring focus-visible:ring-ring/50 data-[state=checked]:border-foreground/50 flex min-h-11 items-start gap-3 rounded-md border p-3 text-left outline-none focus-visible:ring-3"
          data-testid="template-merges-choice"
          data-merges={merges}
        >
          {#snippet children({ checked })}
            <span class="border-input mt-0.5 flex size-4 shrink-0 items-center justify-center rounded-full border" aria-hidden="true">
              {#if checked}<span class="bg-foreground size-2 rounded-full"></span>{/if}
            </span>
            <span class="grid gap-1">
              <span class="text-sm font-medium">{choice[merges].title}</span>
              <span class="text-muted-foreground text-xs">{choice[merges].what}</span>
            </span>
          {/snippet}
        </RadioGroup.Item>
      {/each}
    </RadioGroup.Root>
  </div>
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
