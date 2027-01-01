<script lang="ts">
  import { onMount } from "svelte";
  import * as Card from "#lib/components/ui/card/index.js";
  import { Label } from "#lib/components/ui/label/index.js";
  import { Switch } from "#lib/components/ui/switch/index.js";
  import { desktopPlatform, desktopServerLink, type ServerLinkStatus } from "#lib/desktop.js";
  import { getI18n } from "#lib/i18n/index.js";
  import { serverLinkLine } from "./server-link-words.js";
  let { notShared = false }: { notShared?: boolean } = $props();
  const i18n = getI18n();
  let status = $state<ServerLinkStatus | undefined>();
  let busy = $state(false);
  const words = $derived(i18n.t.desktop.serverLink);
  const line = $derived(status ? serverLinkLine(status, words, notShared) : undefined);
  async function read(): Promise<void> { try { status = await desktopServerLink()?.status(); } catch { /* The next poll tries again. */ } }
  onMount(() => { void read(); const timer = setInterval(() => { if (!busy) void read(); }, 5_000); return () => clearInterval(timer); });
  // Applies at once, like the rest of this tab: there is no Save.
  async function change(enabled: boolean): Promise<void> {
    busy = true;
    if (status) status = { ...status, enabled, phase: enabled ? "preparing" : "off" };
    try { status = await desktopServerLink()?.set(enabled); }
    catch { await read(); }
    finally { busy = false; }
  }
</script>
{#if status}
  <Card.Root class="shrink-0" data-testid="desktop-server-link" data-pdmux-link-phase={status.phase}>
    <Card.Header><Card.Title>{words.title}</Card.Title></Card.Header>
    <Card.Content class="space-y-3">
      <div class="flex items-start gap-3">
        <Switch id="desktop-server-link" checked={status.enabled} disabled={busy} onCheckedChange={value => { void change(value); }} data-testid="desktop-server-link-toggle" />
        <div class="grid min-w-0 gap-1">
          <Label for="desktop-server-link" class="leading-5">{words.toggle}</Label>
          <p class="text-muted-foreground text-sm">{desktopPlatform() === "darwin" ? words.installsMac : words.installs}</p>
        </div>
      </div>
      {#if line}<p class={line.tone === "danger" ? "text-status-danger text-sm" : "text-sm"} role={line.tone === "danger" ? "alert" : "status"} data-testid="desktop-server-link-status">{line.text}</p>{/if}
    </Card.Content>
  </Card.Root>
{/if}
