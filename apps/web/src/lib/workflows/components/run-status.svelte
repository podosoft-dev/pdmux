<script lang="ts">
  import { Badge } from "#lib/components/ui/badge/index.js";
  import { getI18n } from "#lib/i18n/index.js";
  import { runStatusLabel } from "../wording";

  let { status }: { status: string } = $props();
  const i18n = getI18n();
  // Colour says which way it went; the word says what it is.
  const variant = $derived(status === "failed" || status === "needs-attention" ? "destructive" : status === "succeeded" ? "secondary" : "outline");
</script>

<Badge {variant} data-testid="workflow-run-status" data-status={status}>{runStatusLabel(status, i18n.t.workflows)}</Badge>
