<script lang="ts">
  /** One number at the top of the dashboard: what it counts, the count, and what it is made of. */
  import type { LucideIcon } from "@lucide/svelte";
  import * as Card from "#lib/components/ui/card/index.js";
  import { ATTENTION_TEXT } from "../attention";

  type Part = { text: string; tone?: "attention" | "bad" | "good" };
  let { id, icon: Icon, label, value, parts = [], note = "", href }: { id: string; icon: LucideIcon; label: string; value: string; parts?: Part[]; note?: string; href?: string } = $props();
  const toneClass = (tone: Part["tone"]): string =>
    tone === "attention" ? ATTENTION_TEXT : tone === "bad" ? "text-destructive" : tone === "good" ? "text-green-600 dark:text-green-400" : "";
</script>

<Card.Root class="gap-2 py-4" data-testid={`overview-kpi-${id}`}>
  <Card.Header class="px-4">
    <Card.Description class="flex items-center gap-2">
      <Icon class="size-4" aria-hidden="true" />
      {#if href}<a {href} class="hover:text-foreground hover:underline">{label}</a>{:else}<span>{label}</span>{/if}
    </Card.Description>
    <Card.Title class="text-2xl font-semibold tabular-nums" data-testid={`overview-kpi-${id}-value`}>{value}</Card.Title>
  </Card.Header>
  <Card.Content class="text-muted-foreground flex flex-wrap gap-x-3 gap-y-1 px-4 text-xs tabular-nums">
    {#each parts as part (part.text)}<span class={toneClass(part.tone)}>{part.text}</span>{/each}
    {#if note}<span>{note}</span>{/if}
  </Card.Content>
</Card.Root>
