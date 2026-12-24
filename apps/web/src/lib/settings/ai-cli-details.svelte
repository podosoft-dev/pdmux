<script lang="ts">
  /**
   * One AI CLI that pdmux installs, in place of the list of programs: its version, how that was checked, where it goes and
   * how it stands on every host. Everybody who sees the hosts reads it; only who may manage them gets the buttons.
   */
  import type { Snippet } from "svelte";
  import type { AiCliInstallView, AiCliRemoval } from "@pdmux/core";
  import ChevronLeftIcon from "@lucide/svelte/icons/chevron-left";
  import { sizeRange } from "#lib/ai-cli-installs/sizes.js";
  import { standingOf } from "#lib/ai-cli-installs/standing.js";
  import { Button } from "#lib/components/ui/button/index.js";
  import { fmt, getI18n } from "#lib/i18n/index.js";
  import CliFact from "./ai-cli-fact.svelte";
  import CliFacts from "./ai-cli-facts.svelte";
  import CliHosts from "./ai-cli-hosts.svelte";

  let { program, install, removal, canManage, targetNames, notLoaded, busy = false, onBack, onChange, onRetry, onStop }: {
    program: string;
    install: AiCliInstallView | null;
    /** Hosts that still have it although no version is set any more. */
    removal: AiCliRemoval | null;
    canManage: boolean;
    targetNames: (install: AiCliInstallView) => string[];
    /** Says that the last read failed, so that what is below may be old. */
    notLoaded: Snippet;
    busy?: boolean;
    onBack: () => void;
    onChange: () => void;
    onRetry: (hostId?: string) => void;
    onStop: () => void;
  } = $props();

  const i18n = getI18n();
  const copy = $derived(i18n.t.aiCliInstalls);
  const failing = $derived(install?.hosts.filter((host) => ["failed", "retrying"].includes(standingOf(host))).length ?? 0);
</script>

<div class="flex min-h-full flex-col" data-testid="ai-cli-details" data-pdmux-inline-editor>
  <div class="border-line-soft flex min-h-11 shrink-0 items-center gap-1 border-b ps-1 pe-4 text-ui">
    <Button variant="ghost" size="icon" class="pointer-coarse:size-11" onclick={onBack} aria-label={i18n.t.aiPrograms.title} data-testid="ai-cli-back"><ChevronLeftIcon class="size-4" aria-hidden="true" /></Button>
    <h3 class="min-w-0 truncate font-medium">{fmt(copy.title, { program })}</h3>
  </div>
  <div class="grid content-start gap-5 p-4 sm:p-6">
    {@render notLoaded()}
    {#if install}
      <dl class="text-ui grid gap-2" data-testid="ai-cli-about">
        <CliFact name={copy.version} value={install.version} />
        <CliFact name={copy.checked} value={copy.checks[install.checkedBy]} />
        <CliFact name={copy.targets} value={targetNames(install).join(", ") || copy.noTargets} />
        <CliFact name={copy.download} value={sizeRange(install.files.map(({ size }) => size), i18n.locale)} />
      </dl>
    {:else}
      <p class="text-ui" data-testid="ai-cli-left">{removal ? copy.left : copy.notSet}</p>
    {/if}
    {#if canManage}
      <div class="flex flex-wrap gap-2">
        <Button class="tap-target" variant="outline" size="sm" onclick={onChange} data-testid="ai-cli-change">{install ? copy.change : copy.setVersion}</Button>
        {#if failing > 0}<Button class="tap-target" variant="outline" size="sm" disabled={busy} onclick={() => onRetry()} data-testid="ai-cli-retry-all">{copy.retryAll}</Button>{/if}
        {#if install}<Button class="tap-target" variant="outline" size="sm" onclick={onStop} data-testid="ai-cli-stop">{copy.stop.open}</Button>{/if}
      </div>
    {/if}
    {#if install && install.hosts.length === 0}<p class="text-muted-foreground text-ui">{copy.summary.none}</p>{/if}
    <CliHosts hosts={install?.hosts ?? removal?.hosts ?? []} version={install?.version ?? null} {busy} onRetry={canManage && install ? onRetry : undefined} />
    {#if install}<CliFacts />{/if}
  </div>
</div>
