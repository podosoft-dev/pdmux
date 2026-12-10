<script lang="ts">
  /**
   * Everything waiting for a person, each with the one action that answers it. The wording
   * for each kind is fixed here; the order and the membership are `needsYou()`'s.
   */
  import BellRingIcon from "@lucide/svelte/icons/bell-ring";
  import CircleCheckIcon from "@lucide/svelte/icons/circle-check";
  import CircleHelpIcon from "@lucide/svelte/icons/circle-help";
  import DownloadIcon from "@lucide/svelte/icons/download";
  import ServerOffIcon from "@lucide/svelte/icons/server-off";
  import WorkflowIcon from "@lucide/svelte/icons/workflow";
  import type { TerminalSlot } from "@pdmux/core";
  import { Badge } from "#lib/components/ui/badge/index.js";
  import { Button } from "#lib/components/ui/button/index.js";
  import * as Card from "#lib/components/ui/card/index.js";
  import { fmt, formatDateTime, getI18n } from "#lib/i18n/index.js";
  import type { NeedsYouItem } from "./overview-model";
  import AttentionCount from "../components/attention-count.svelte";
  import { ATTENTION_TEXT } from "../attention";

  let { items, onOpenSession }: { items: NeedsYouItem[]; onOpenSession: (slot: TerminalSlot) => void } = $props();
  const i18n = getI18n();
  const copy = $derived(i18n.t.overview.needs);
  const actionClass = "h-7 shrink-0 pointer-coarse:h-11";
</script>

<Card.Root class="gap-3" data-testid="overview-needs">
  <Card.Header>
    <Card.Title class="flex items-center gap-2 text-sm font-medium"><BellRingIcon class="size-4" aria-hidden="true" />{copy.title}</Card.Title>
    <!-- Something waiting is the attention count; nothing waiting is a neutral zero. -->
    <Card.Action>
      {#if items.length}
        <AttentionCount count={items.length} aria-label={fmt(copy.count, { n: items.length })} data-testid="overview-needs-count" />
      {:else}
        <Badge variant="secondary" class="tabular-nums" aria-label={fmt(copy.count, { n: 0 })} data-testid="overview-needs-count">0</Badge>
      {/if}
    </Card.Action>
  </Card.Header>
  <Card.Content>
    {#if items.length === 0}
      <p class="text-muted-foreground flex items-center gap-2 py-6 text-sm" data-testid="overview-needs-empty">
        <CircleCheckIcon class="size-4" aria-hidden="true" />{copy.empty}
      </p>
    {:else}
      <ul class="divide-border -my-2 divide-y">
        {#each items as item (item.key)}
          <li class="flex items-center gap-3 py-2" data-testid="overview-needs-item" data-kind={item.kind}>
            {#if item.kind === "approval"}
              <WorkflowIcon class="text-muted-foreground size-4 shrink-0" aria-hidden="true" />
              <div class="min-w-0 flex-1">
                <p class="truncate text-sm font-medium">{item.approval.title || item.approval.workflowName}</p>
                <p class="text-muted-foreground truncate text-xs">{copy.approval} · {item.approval.workflowName ?? i18n.t.overview.workflows.untitled}</p>
              </div>
              <Button href={`/workflows/runs/${encodeURIComponent(item.approval.runId)}`} variant="outline" size="sm" class={actionClass}>{copy.openApproval}</Button>
            {:else if item.kind === "session"}
              <CircleHelpIcon class={`size-4 shrink-0 ${ATTENTION_TEXT}`} aria-hidden="true" />
              <div class="min-w-0 flex-1">
                <p class="truncate text-sm font-medium">{item.session.name}</p>
                <p class="text-muted-foreground truncate text-xs">{fmt(copy.session, { host: item.session.hostName })}{item.session.activity?.program ? ` · ${item.session.activity.program}` : ""}</p>
              </div>
              <Button variant="outline" size="sm" class={actionClass} onclick={() => onOpenSession(item.session.slot)}>{copy.openTerminal}</Button>
            {:else if item.kind === "offline"}
              <ServerOffIcon class="text-destructive size-4 shrink-0" aria-hidden="true" />
              <div class="min-w-0 flex-1">
                <p class="truncate text-sm font-medium">{item.hostName}</p>
                <p class="text-muted-foreground truncate text-xs">{copy.offline} · {item.lastSeenAt ? fmt(copy.lastSeen, { time: formatDateTime(item.lastSeenAt) }) : copy.neverSeen}</p>
              </div>
              <Button href={`/hosts/${encodeURIComponent(item.hostId)}`} variant="outline" size="sm" class={actionClass}>{copy.openHost}</Button>
            {:else}
              <DownloadIcon class="size-4 shrink-0 {item.urgent ? 'text-destructive' : 'text-muted-foreground'}" aria-hidden="true" />
              <div class="min-w-0 flex-1">
                <p class="truncate text-sm font-medium">{item.hostName}</p>
                <p class="text-muted-foreground truncate text-xs">{copy.update} · {item.label}</p>
              </div>
              <Button href={`/hosts/${encodeURIComponent(item.hostId)}`} variant="outline" size="sm" class={actionClass}>{copy.openHost}</Button>
            {/if}
          </li>
        {/each}
      </ul>
    {/if}
  </Card.Content>
</Card.Root>
