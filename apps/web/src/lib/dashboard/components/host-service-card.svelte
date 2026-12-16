<script lang="ts">
  /**
   * The agent's own systemd service lacks a setting that keeps this host's terminals alive, and
   * the agent could not add it (`serviceNotice`). Drawn only then: the agent fixes most hosts
   * itself, and the card goes when a person has run the command. An update that was given up for
   * the same reason shows it too (`keptNotice`), until an update goes through.
   */
  import { Button } from "#lib/components/ui/button/index.js";
  import * as Card from "#lib/components/ui/card/index.js";
  import CheckIcon from "@lucide/svelte/icons/check";
  import CopyIcon from "@lucide/svelte/icons/copy";
  import TriangleAlertIcon from "@lucide/svelte/icons/triangle-alert";
  import { writeClipboard } from "@pdmux/ui";
  import type { AgentDiagnostic, UpdateStatus } from "@pdmux/protocol";
  import { getI18n } from "#lib/i18n/index.js";
  import { keptNotice, serviceNotice } from "#lib/hosts/service-words.js";

  /** `update`: the last update that still stands (`updateNotice`). */
  let { diagnostics, update }: { diagnostics: AgentDiagnostic[]; update: UpdateStatus | null } = $props();

  const i18n = getI18n();
  const notice = $derived(serviceNotice(diagnostics, i18n.t) ?? keptNotice(update, i18n.t));
  let copied = $state(false);

  async function copy(command: string): Promise<void> {
    // `writeClipboard`, not `navigator.clipboard`: a self-hosted pdmux on plain http has none.
    await writeClipboard(command);
    copied = true;
  }
</script>

{#if notice}
  <Card.Root class="shrink-0" data-testid="host-service-notice">
    <Card.Header>
      <Card.Title class="flex items-center gap-2"><TriangleAlertIcon class="text-status-warning size-4 shrink-0" aria-hidden="true" />{i18n.t.dash.service.title}</Card.Title>
    </Card.Header>
    <Card.Content class="space-y-3 text-sm">
      {#each notice.costs as cost (cost)}<p>{cost}</p>{/each}
      <p class="text-muted-foreground">{notice.why}</p>
      <p>{notice.todo}</p>
      {#if notice.command}
        {@const command = notice.command}
        <!-- The command and its copy button are one block, as in a code sample. -->
        <div class="bg-surface-recess relative rounded-md">
          <pre class="p-3 pe-12 font-mono text-xs wrap-anywhere whitespace-pre-wrap select-all" data-testid="host-service-command">{command}</pre>
          <Button
            variant="ghost"
            size="icon-sm"
            class="absolute end-1.5 top-1.5 pointer-coarse:size-11"
            aria-label={copied ? i18n.t.dash.hooks.copied : i18n.t.dash.hooks.copy}
            title={copied ? i18n.t.dash.hooks.copied : i18n.t.dash.hooks.copy}
            onclick={() => copy(command)}
            data-testid="host-service-copy"
          >
            {#if copied}<CheckIcon class="size-4" aria-hidden="true" />{:else}<CopyIcon class="size-4" aria-hidden="true" />{/if}
          </Button>
        </div>
      {/if}
    </Card.Content>
  </Card.Root>
{/if}
