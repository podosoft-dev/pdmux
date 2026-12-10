<script lang="ts">
  /** A session's activity as a badge: an icon for the kind, the word for the state. Never colour alone. */
  import CircleDashedIcon from "@lucide/svelte/icons/circle-dashed";
  import CircleHelpIcon from "@lucide/svelte/icons/circle-help";
  import KeyboardIcon from "@lucide/svelte/icons/keyboard";
  import LoaderCircleIcon from "@lucide/svelte/icons/loader-circle";
  import PlayIcon from "@lucide/svelte/icons/play";
  import SquareDashedIcon from "@lucide/svelte/icons/square-dashed";
  import CircleCheckIcon from "@lucide/svelte/icons/circle-check";
  import type { ActivityTone } from "@pdmux/core";
  import { Badge } from "#lib/components/ui/badge/index.js";
  import { getI18n } from "#lib/i18n/index.js";
  import { ATTENTION_FILL } from "../attention";

  let { tone }: { tone: ActivityTone | null } = $props();
  const i18n = getI18n();
  const ICONS = { attention: CircleHelpIcon, working: LoaderCircleIcon, ready: CircleCheckIcon, typing: KeyboardIcon, ai: PlayIcon, program: PlayIcon, free: SquareDashedIcon };
  const Icon = $derived(tone ? ICONS[tone] : CircleDashedIcon);
  const word = $derived(i18n.t.overview.status[tone ?? "unreported"]);
</script>

<Badge
  variant={tone === "attention" ? "default" : "outline"}
  class={tone === "attention" ? ATTENTION_FILL : tone === null ? "text-muted-foreground" : ""}
  data-testid="overview-session-status"
  data-tone={tone ?? "unreported"}
>
  <Icon aria-hidden="true" class={tone === "working" ? "motion-safe:animate-spin" : undefined} />{word}
</Badge>
