<script lang="ts">
  /**
   * The hosts a session pick was asked to try first, in order, and what it was asked for and did not go by, each with why. What a
   * script printed may stand here: a name is drawn as text, whatever is in it.
   */
  import { getI18n } from "#lib/i18n/index.js";
  import type { PickPrefer } from "../pick-chooser";

  let { view }: { view: PickPrefer } = $props();

  const i18n = getI18n();
  const copy = $derived(i18n.t.workflows);
</script>

<section class="grid min-w-0 gap-1.5 text-xs" data-testid="workflow-pick-prefer">
  {#if view.used.length > 0 || view.usedMore}
    <div class="flex min-w-0 flex-wrap gap-x-1.5 gap-y-0.5" data-testid="workflow-prefer-used">
      <span class="text-muted-foreground">{copy.fields.prefer}</span>
      <ol class="flex min-w-0 flex-wrap gap-x-3 gap-y-0.5">
        {#each view.used as name, index (index)}<li class="min-w-0"><bdi class="wrap-anywhere">{name}</bdi></li>{/each}
        {#if view.usedMore}<li class="text-muted-foreground">{view.usedMore}</li>{/if}
      </ol>
    </div>
  {/if}
  {#if view.ignored.length > 0 || view.ignoredMore}
    <div class="grid min-w-0 gap-0.5" data-testid="workflow-prefer-ignored">
      <p class="text-muted-foreground">{copy.runView.prefer.ignored}</p>
      <ul class="grid min-w-0 gap-0.5">
        {#each view.ignored as one, index (index)}
          <li class="flex min-w-0 flex-wrap gap-x-2"><bdi class="min-w-0 font-medium wrap-anywhere">{one.name}</bdi><span class="min-w-0 break-words">{one.why}</span></li>
        {/each}
      </ul>
      {#if view.ignoredMore}<p class="text-muted-foreground">{view.ignoredMore}</p>{/if}
    </div>
  {/if}
</section>
