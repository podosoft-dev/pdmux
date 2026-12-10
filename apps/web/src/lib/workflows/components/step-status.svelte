<script lang="ts">
  import { Badge } from "#lib/components/ui/badge/index.js";
  import { getI18n } from "#lib/i18n/index.js";
  import { statusIcon } from "../status-icons";
  import { stepTone } from "../run-model";

  let { status }: { status: string } = $props();
  const Icon = $derived(statusIcon(status));
  const i18n = getI18n();
  // The same tone as the graph's cards, and the word beside it: colour alone says nothing.
  const tone = $derived(stepTone(status));
  const variant = $derived(tone === "bad" ? "destructive" : tone === "active" ? "default" : tone === "done" ? "secondary" : "outline");
</script>

<Badge {variant} data-testid="workflow-step-status" data-status={status}><Icon aria-hidden="true" class={status === "running" ? "motion-safe:animate-spin" : undefined} />{(i18n.t.workflows.stepStatus as Record<string, string>)[status] ?? status}</Badge>
