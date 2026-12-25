<script lang="ts">
  /**
   * The address and signing secret a press made. ⚠ They are on the screen and nowhere else: not in the page's address,
   * not in the browser's storage, not in a log.
   */
  import type { NewWebhook } from "@pdmux/core";
  import { writeClipboard } from "@pdmux/ui";
  import CheckIcon from "@lucide/svelte/icons/check";
  import CopyIcon from "@lucide/svelte/icons/copy";
  import { Button } from "#lib/components/ui/button/index.js";
  import { getI18n } from "#lib/i18n/index.js";

  let { webhook }: { webhook: NewWebhook } = $props();
  const i18n = getI18n();
  const words = $derived(i18n.t.secretRequest.webhook);

  let copied = $state<string | null>(null);
  let failed = $state(false);

  const shown = $derived([
    // The server answers the path; the address is this site's.
    { id: "url", label: words.url, value: `${window.location.origin}${webhook.url}` },
    ...(webhook.secret === null ? [] : [{ id: "secret", label: words.secret, value: webhook.secret }]),
  ]);

  async function copy(id: string, value: string): Promise<void> {
    const written = await writeClipboard(value);
    copied = written ? id : null;
    failed = !written;
  }
</script>

<section class="grid gap-3" data-testid="secret-webhook">
  {#each shown as item (item.id)}
    <div class="grid gap-1.5">
      <p class="text-muted-foreground text-xs">{item.label}</p>
      <div class="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-2">
        <p class="bg-surface text-ui rounded-lg border px-3 py-2 font-mono break-all select-all" data-testid="secret-webhook-{item.id}">{item.value}</p>
        <Button variant="outline" class="h-11 min-w-20 gap-1.5" aria-label="{words.copy}: {item.label}" onclick={() => void copy(item.id, item.value)} data-testid="secret-copy-{item.id}">
          {#if copied === item.id}
            <CheckIcon class="size-4" aria-hidden="true" />{words.copied}
          {:else}
            <CopyIcon class="size-4" aria-hidden="true" />{words.copy}
          {/if}
        </Button>
      </div>
    </div>
  {/each}
  <!-- There before the press, so that what is put into it is read out. -->
  <p class="sr-only" role="status" data-testid="secret-copy-said">{copied ? `${shown.find((item) => item.id === copied)?.label}: ${words.copied}` : ""}</p>
  {#if failed}
    <p class="text-status-danger" role="alert">{words.copyFailed}</p>
  {/if}
</section>
