<script lang="ts">
  /** What installing a CLI leaves alone. Always in the open: it decides whether somebody dares to press the button. */
  import { getI18n } from "#lib/i18n/index.js";
  const copy = $derived(getI18n().t.aiCliInstalls.facts);
</script>

<div class="border-line-soft text-ui grid gap-1.5 rounded-lg border p-3" data-testid="ai-cli-facts">
  <p class="font-medium">{copy.title}</p>
  <ul class="grid list-disc gap-1.5 ps-5">
    <li>{copy.own}</li>
    <li>{copy.shells}</li>
    <li>{copy.running}</li>
  </ul>
</div>
