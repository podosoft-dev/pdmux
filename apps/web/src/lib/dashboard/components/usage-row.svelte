<script lang="ts">
  /**
   * One coding agent's usage row, with the app's hint for a program that runs and reported no
   * budget. The host panel and the overview card both draw usage, so the hint is one control.
   *
   * Only a provider whose reporting the agent can switch on says something: Claude Code tells
   * its plan limits to the status line alone, and `hooks install` wraps that (USAGE-COLLECTION.md).
   */
  import type { AgentRow } from "@pdmux/core";
  import { UsageGaugeRow, type Translate } from "@pdmux/ui";
  import { getI18n } from "#lib/i18n/index.js";
  import InfoHint from "./info-hint.svelte";

  let { row, windowLabels, t }: { row: AgentRow; windowLabels: Record<string, string>; t: Translate } = $props();
  const i18n = getI18n();
  const setup = $derived(row.provider === "claude" ? i18n.t.dash.usageSetup.claude : null);
</script>

{#snippet hint(_row: AgentRow)}
  <InfoHint label={i18n.t.dash.usageSetup.label} text={setup ?? ""} />
{/snippet}

<UsageGaugeRow {row} {windowLabels} {t} emptyHint={setup ? hint : undefined} />
