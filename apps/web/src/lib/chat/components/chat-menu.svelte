<script lang="ts">
  /** What can be done with the session's chat. A disconnect asks first, with what it does and does not end. */
  import CheckCheckIcon from "@lucide/svelte/icons/check-check";
  import EllipsisIcon from "@lucide/svelte/icons/ellipsis";
  import SearchIcon from "@lucide/svelte/icons/search";
  import SquareTerminalIcon from "@lucide/svelte/icons/square-terminal";
  import UnplugIcon from "@lucide/svelte/icons/unplug";
  import { Button } from "#lib/components/ui/button/index.js";
  import * as DropdownMenu from "#lib/components/ui/dropdown-menu/index.js";
  import { getI18n } from "#lib/i18n/index.js";
  import ConfirmActions from "#lib/popups/confirm-actions.svelte";
  import ConfirmFrame from "#lib/popups/confirm-frame.svelte";

  let { accepting, known, ended, unread, busy, connected, onAccepting, onMarkRead, onFind, onTerminal, onDisconnect }: {
    accepting: boolean;
    /** Whether the switch's value was read. */
    known: boolean;
    ended: boolean;
    unread: number;
    busy: boolean;
    connected: boolean;
    onAccepting: (next: boolean) => void;
    onMarkRead: () => void;
    onFind: () => void;
    onTerminal?: () => void;
    onDisconnect: () => Promise<boolean>;
  } = $props();

  const i18n = getI18n();
  const copy = $derived(i18n.t.chat);
  const ai = $derived(i18n.t.conversations);
  let confirming = $state(false);
  const item = "min-h-9 pointer-coarse:min-h-11";

  async function disconnect(): Promise<void> {
    await onDisconnect();
    confirming = false;
  }
</script>

<DropdownMenu.Root>
  <DropdownMenu.Trigger>
    {#snippet child({ props })}
      <Button {...props} variant="ghost" size="icon-sm" class="tap-target shrink-0" aria-label={copy.menu} title={copy.menu} data-testid="chat-menu"><EllipsisIcon aria-hidden="true" /></Button>
    {/snippet}
  </DropdownMenu.Trigger>
  <DropdownMenu.Content align="end" class="min-w-52">
    {#if !ended}
      <DropdownMenu.CheckboxItem class={item} checked={accepting} disabled={!known || busy} onCheckedChange={onAccepting} data-testid="chat-accepting">{i18n.t.notes.accepting}</DropdownMenu.CheckboxItem>
      {#if unread > 0}
        <DropdownMenu.Item class={item} disabled={busy} onSelect={onMarkRead} data-testid="chat-mark-read"><CheckCheckIcon aria-hidden="true" />{i18n.t.notes.markRead}</DropdownMenu.Item>
      {/if}
    {/if}
    <DropdownMenu.Item class={item} onSelect={onFind} data-testid="chat-find"><SearchIcon aria-hidden="true" />{copy.find}</DropdownMenu.Item>
    {#if onTerminal}
      <DropdownMenu.Item class={item} onSelect={onTerminal} data-testid="chat-terminal"><SquareTerminalIcon aria-hidden="true" />{ai.terminal}</DropdownMenu.Item>
    {/if}
    {#if connected}
      <DropdownMenu.Separator />
      <DropdownMenu.Item class={item} onSelect={() => (confirming = true)} data-testid="chat-disconnect"><UnplugIcon aria-hidden="true" />{ai.disconnect}</DropdownMenu.Item>
    {/if}
  </DropdownMenu.Content>
</DropdownMenu.Root>

{#if confirming}
  <ConfirmFrame bind:open={confirming} title={ai.disconnect} description={ai.disclosure} testId="chat-disconnect-confirm" {busy}>
    <ConfirmActions label={ai.disconnect} {busy} testId="chat-disconnect-yes" onCancel={() => (confirming = false)} onConfirm={() => void disconnect()} />
  </ConfirmFrame>
{/if}
