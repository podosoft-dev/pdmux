<script lang="ts">
  /**
   * A session's state as a badge: the phase's icon and its one word (`pdmux.pane.phase`, the words
   * the pane head and the lists use). Never colour alone. A session whose agent says nothing is
   * "unreported", which is not a phase.
   */
  import CircleDashedIcon from "@lucide/svelte/icons/circle-dashed";
  import CircleHelpIcon from "@lucide/svelte/icons/circle-help";
  import LoaderCircleIcon from "@lucide/svelte/icons/loader-circle";
  import SquareDashedIcon from "@lucide/svelte/icons/square-dashed";
  import CircleCheckIcon from "@lucide/svelte/icons/circle-check";
  import { sessionPhase, type ActivityTone } from "@pdmux/core";
  import { Badge } from "#lib/components/ui/badge/index.js";
  import { getI18n } from "#lib/i18n/index.js";
  import { ATTENTION_FILL } from "../attention";

  let { tone }: { tone: ActivityTone | null } = $props();
  const i18n = getI18n();
  const ICONS = { needs: CircleHelpIcon, working: LoaderCircleIcon, done: CircleCheckIcon, idle: SquareDashedIcon };
  const phase = $derived(tone ? sessionPhase({ tone }) : null);
  const Icon = $derived(phase ? ICONS[phase] : CircleDashedIcon);
  const word = $derived(phase ? i18n.t.pdmux.pane.phase[phase] : i18n.t.overview.status.unreported);
</script>

<Badge
  variant={tone === "attention" ? "default" : "outline"}
  class={tone === "attention" ? ATTENTION_FILL : tone === null ? "text-muted-foreground" : ""}
  data-testid="overview-session-status"
  data-tone={tone ?? "unreported"}
  data-pdmux-phase={phase ?? "unreported"}
>
  <Icon aria-hidden="true" class={phase === "working" ? "motion-safe:animate-spin" : undefined} />{word}
</Badge>
