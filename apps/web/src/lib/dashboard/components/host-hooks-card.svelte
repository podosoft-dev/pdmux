<script lang="ts">
  /**
   * Whether each AI CLI on this host has the hooks pdmux relies on, as the agent last read them
   * (`hookState`), and what is going on about it: the agent installs them itself, a person chose
   * otherwise, or something is in the way. The card answers "where do I install this?" in its
   * first lines: what hooks are, then per program one sentence and at most one command that can
   * be copied. The dashboard never installs anything itself; the command runs on the host.
   *
   * ⚠ "NOT REPORTED" IS NOT "NOT INSTALLED". `hookState: null` is an agent that has not said
   * (older than the field, or its first reading is on the way), and the card says so.
   *
   * ⚠ THE CARD IS A TARGET: the chips in the host lists link to `#host-hooks`, and a page that
   * opens with that address scrolls here once the card exists.
   *
   * Colour only where a person has something to do: the word of a program that needs one.
   */
  import { onMount } from "svelte";
  import InfoHint from "./info-hint.svelte";
  import { Button } from "#lib/components/ui/button/index.js";
  import * as Card from "#lib/components/ui/card/index.js";
  import CheckIcon from "@lucide/svelte/icons/check";
  import CopyIcon from "@lucide/svelte/icons/copy";
  import { writeClipboard } from "@pdmux/ui";
  import type { AiPrograms, HookState } from "@pdmux/protocol";
  import { fmt, formatDateTime, getI18n } from "#lib/i18n/index.js";
  import { HOOKS_CARD_ID, hookRows } from "#lib/hosts/hook-words.js";

  let {
    hookState = null,
    aiPrograms = null,
    agentVersion = null,
    os = null,
  }: { hookState?: HookState | null; aiPrograms?: AiPrograms | null; agentVersion?: string | null; os?: string | null } = $props();

  const i18n = getI18n();
  const rows = $derived(hookRows({ hookState, aiPrograms, agentVersion, os }, i18n.t));
  let copied = $state<string | null>(null);
  let root = $state<HTMLElement | null>(null);

  async function copy(id: string, command: string): Promise<void> {
    // `writeClipboard`, not `navigator.clipboard`: a self-hosted pdmux on plain http has none.
    await writeClipboard(command);
    copied = id;
  }

  onMount(() => {
    if (location.hash === `#${HOOKS_CARD_ID}`) root?.scrollIntoView({ block: "start" });
  });
</script>

<Card.Root class="scroll-mt-4 shrink-0" id={HOOKS_CARD_ID} data-testid="host-hooks" bind:ref={root}>
  <Card.Header>
    <Card.Title class="flex items-center gap-1">{i18n.t.dash.hooks.title}<InfoHint label={i18n.t.dash.hooks.title} text={i18n.t.dash.hooks.hint} /></Card.Title>
    <Card.Description data-testid="host-hooks-checked">
      {hookState ? fmt(i18n.t.dash.hooks.checked, { time: formatDateTime(new Date(hookState.checkedAt * 1000)) }) : i18n.t.dash.hooks.notReported}
    </Card.Description>
  </Card.Header>
  <Card.Content class="space-y-3">
    <p class="text-ui" data-testid="host-hooks-intro">{i18n.t.dash.hooks.intro}</p>
    {#if rows && rows.length > 0}
      <ul class="divide-y">
        {#each rows as row (row.id)}
          <li class="grid gap-1.5 py-3 first:pt-0" data-testid="host-hook" data-program={row.id} data-state={row.kind}>
            <div class="flex min-w-0 flex-wrap items-baseline gap-x-2">
              <span class="text-sm font-medium">{row.name}</span>
              <span class={row.needsPerson ? "text-status-warning text-sm font-medium" : "text-sm"} data-testid="host-hook-state">{row.word}</span>
              {#if row.events}<span class="text-muted-foreground text-xs tabular-nums">{row.events}</span>{/if}
              <span class="text-muted-foreground min-w-0 truncate text-xs" data-testid="host-hook-version">{row.version ?? (row.noCli ? i18n.t.dash.hooks.noCli : "")}</span>
            </div>
            {#if row.sentence}<p class="text-ui wrap-anywhere" data-testid="host-hook-sentence">{row.sentence}</p>{/if}
            {#if row.command}
              <!-- The command and its copy button are one block, as in a code sample. A long path wraps, never widens the card. -->
              <div class="bg-surface-recess relative rounded-md" data-testid="host-hooks-fix">
                <pre class="p-3 pe-12 font-mono text-xs wrap-anywhere whitespace-pre-wrap select-all" data-testid="host-hooks-command">{row.command}</pre>
                <Button
                  variant="ghost"
                  size="icon-sm"
                  class="absolute end-1.5 top-1.5 pointer-coarse:size-11"
                  aria-label={copied === row.id ? i18n.t.dash.hooks.copied : i18n.t.dash.hooks.copy}
                  title={copied === row.id ? i18n.t.dash.hooks.copied : i18n.t.dash.hooks.copy}
                  onclick={() => copy(row.id, row.command ?? "")}
                  data-testid="host-hooks-copy"
                >
                  {#if copied === row.id}<CheckIcon class="size-4" aria-hidden="true" />{:else}<CopyIcon class="size-4" aria-hidden="true" />{/if}
                </Button>
              </div>
              {#if row.runAs}<p class="text-muted-foreground text-xs wrap-anywhere" data-testid="host-hooks-run-as">{row.runAs}</p>{/if}
            {/if}
            {#if row.noSignal}<p class="text-muted-foreground text-xs" data-testid="host-hook-no-signal">{row.noSignal}</p>{/if}
          </li>
        {/each}
      </ul>
    {/if}
  </Card.Content>
</Card.Root>
