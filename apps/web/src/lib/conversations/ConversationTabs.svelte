<script lang="ts">
  import { Button } from "#lib/components/ui/button/index.js";
  import { CONVERSATIONS_PATH, NOTES_PATH } from "#lib/dashboard/shell-paths.js";
  import { getI18n } from "#lib/i18n/index.js";

  let { notes = false }: { notes?: boolean } = $props();
  const i18n = getI18n();
  const copy = $derived(i18n.t.conversationNav);
</script>

<nav class="flex shrink-0 gap-1 border-b px-3 py-1" aria-label={copy.title}>
  <Button href={CONVERSATIONS_PATH} size="sm" class="tap-target" variant={notes ? "ghost" : "secondary"} aria-current={!notes ? "page" : undefined}>{copy.ai}</Button>
  <Button href={`${NOTES_PATH}?view=history`} size="sm" class="tap-target" variant={notes ? "secondary" : "ghost"} aria-current={notes ? "page" : undefined}>{copy.notes}</Button>
</nav>
