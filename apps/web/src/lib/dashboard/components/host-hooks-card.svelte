<script lang="ts">
  /**
   * Whether each AI CLI on this host has the hooks pdmux relies on, as the agent last read
   * them (`hookState`). A workflow knows a coding CLI's turn ended from these hooks, and an
   * agent update does not rewrite them: new events arrive only after a person runs the
   * install command on the host again. This card says which programs are behind and gives
   * that command with a copy control; the dashboard never installs anything itself.
   *
   * ⚠ "NOT REPORTED" IS NOT "NOT INSTALLED". `hookState: null` is an agent that has not
   * said (older than the field, or its first reading is on the way), and the card says so.
   *
   * Colour only where a person has something to do: the word of a program that is behind.
   */
  import InfoHint from "./info-hint.svelte";
  import { Button } from "#lib/components/ui/button/index.js";
  import * as Card from "#lib/components/ui/card/index.js";
  import CheckIcon from "@lucide/svelte/icons/check";
  import CopyIcon from "@lucide/svelte/icons/copy";
  import { writeClipboard } from "@pdmux/ui";
  import type { AiPrograms, HookState } from "@pdmux/protocol";
  import { fmt, formatDateTime, getI18n } from "#lib/i18n/index.js";
  import { hookCommand, hookRows } from "#lib/hosts/hook-words.js";

  let { hookState = null, aiPrograms = null }: { hookState?: HookState | null; aiPrograms?: AiPrograms | null } = $props();

  const i18n = getI18n();
  const rows = $derived(hookRows({ hookState, aiPrograms }, i18n.t));
  const command = $derived(hookCommand(rows));
  let copied = $state(false);

  async function copy(): Promise<void> {
    if (!command) return;
    // `writeClipboard`, not `navigator.clipboard`: a self-hosted pdmux on plain http has none.
    await writeClipboard(command);
    copied = true;
  }
</script>

<Card.Root class="shrink-0" data-testid="host-hooks">
  <Card.Header>
    <Card.Title class="flex items-center gap-1">{i18n.t.dash.hooks.title}<InfoHint label={i18n.t.dash.hooks.title} text={i18n.t.dash.hooks.hint} /></Card.Title>
    <Card.Description data-testid="host-hooks-checked">
      {hookState ? fmt(i18n.t.dash.hooks.checked, { time: formatDateTime(new Date(hookState.checkedAt * 1000)) }) : i18n.t.dash.hooks.notReported}
    </Card.Description>
  </Card.Header>
  {#if rows && rows.length > 0}
    <Card.Content class="space-y-3">
      <ul class="divide-y">
        {#each rows as row (row.id)}
          <li class="grid gap-1 py-2 first:pt-0 sm:grid-cols-[minmax(0,14rem)_minmax(0,1fr)] sm:items-baseline" data-testid="host-hook" data-program={row.id} data-state={row.kind}>
            <div class="min-w-0">
              <div class="truncate text-sm font-medium">{row.name}</div>
              <div class="text-muted-foreground truncate text-xs" data-testid="host-hook-version">{row.version ?? (row.noCli ? i18n.t.dash.hooks.noCli : "")}</div>
            </div>
            <div class="flex min-w-0 flex-wrap items-baseline gap-x-2 text-sm">
              <span class={row.behind ? "text-status-warning font-medium" : ""} data-testid="host-hook-state">{row.word}</span>
              {#if row.events}<span class="text-muted-foreground text-xs tabular-nums">{row.events}</span>{/if}
            </div>
          </li>
        {/each}
      </ul>
      {#if command}
        <div class="space-y-1.5" data-testid="host-hooks-fix">
          <p class="text-muted-foreground text-xs">{i18n.t.dash.hooks.runOnHost}</p>
          <!-- The command and its copy button are one block, as in a code sample. -->
          <div class="bg-surface-recess relative rounded-md">
            <pre class="overflow-x-auto p-3 pe-12 font-mono text-xs break-all whitespace-pre-wrap" data-testid="host-hooks-command">{command}</pre>
            <Button
              variant="ghost"
              size="icon-sm"
              class="absolute end-1.5 top-1.5 pointer-coarse:size-11"
              aria-label={copied ? i18n.t.dash.hooks.copied : i18n.t.dash.hooks.copy}
              title={copied ? i18n.t.dash.hooks.copied : i18n.t.dash.hooks.copy}
              onclick={copy}
              data-testid="host-hooks-copy"
            >
              {#if copied}<CheckIcon class="size-4" aria-hidden="true" />{:else}<CopyIcon class="size-4" aria-hidden="true" />{/if}
            </Button>
          </div>
        </div>
      {/if}
    </Card.Content>
  {/if}
</Card.Root>
