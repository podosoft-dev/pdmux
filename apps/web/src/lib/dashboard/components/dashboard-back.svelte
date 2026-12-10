<script lang="ts">
  import ArrowLeftIcon from "@lucide/svelte/icons/arrow-left";
  import { Button } from "#lib/components/ui/button/index.js";
  import { getI18n } from "#lib/i18n/index.js";

  const i18n = getI18n();

  // ⚠ The DASHBOARD, not the terminals (2026-12-10). This button returned to the grid while the
  // grid was `/`; it is labelled with the dashboard's name, and `/` is now that dashboard. The
  // terminals have their own entry in the column. A plain link: no region to choose any more.
</script>

<Button href="/" variant="outline" size="sm" class="size-11 shrink-0 p-0 sm:h-7 sm:w-auto sm:px-2.5 pointer-coarse:h-11" aria-label={i18n.t.dash.backToDashboard} data-testid="open-dashboard">
  <ArrowLeftIcon class="size-4" aria-hidden="true" /><span class="hidden sm:inline">{i18n.t.dash.title}</span>
</Button>
