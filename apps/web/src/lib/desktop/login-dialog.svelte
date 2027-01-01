<script lang="ts">
  /** The desktop app's sign-in window: the browser signs in, and a code can be pasted where it cannot return. */
  import * as Dialog from "#lib/components/ui/dialog/index.js";
  import DialogClose from "#lib/popups/dialog-close.svelte";
  import { Button } from "#lib/components/ui/button/index.js";
  import { Input } from "#lib/components/ui/input/index.js";
  import { Label } from "#lib/components/ui/label/index.js";
  import { desktopConnection } from "#lib/desktop.js";
  import { getI18n } from "#lib/i18n/index.js";
  import type { DesktopSession } from "./session.svelte.js";
  let { session }: { session: DesktopSession } = $props();
  const i18n = getI18n();
</script>

<Dialog.Root open={session.loginOpen} onOpenChange={open => { if (!open) void session.closeLogin(); }}>
  <Dialog.Content showCloseButton={false} class="sm:max-w-lg" onInteractOutside={event => event.preventDefault()} onEscapeKeydown={event => { if (session.busy) event.preventDefault(); }} data-testid="desktop-login-dialog">
    <Dialog.Header><Dialog.Title>{i18n.t.desktop.profile.browserTitle}</Dialog.Title><Dialog.Description>{i18n.t.desktop.profile.browserHelp}</Dialog.Description></Dialog.Header>
    {#if session.failed}<p class="text-status-danger text-sm" role="alert">{i18n.t.desktop.failed}</p>{/if}
    <div class="grid gap-2"><Label for="profile-auth-code">{i18n.t.desktop.code}</Label><Input id="profile-auth-code" bind:value={session.code} autocomplete="off" disabled={session.busy} /></div>
    <Dialog.Footer><Button variant="outline" disabled={session.busy} onclick={() => session.closeLogin()}>{i18n.t.settingsDialog.cancel}</Button>{#if session.failed}<Button disabled={session.busy} onclick={() => session.signIn()}>{i18n.t.desktop.profile.openBrowser}</Button>{:else}<Button disabled={session.busy || session.code.length < 32} onclick={() => session.run(async () => { await desktopConnection()?.authenticate(session.code); })}>{i18n.t.desktop.complete}</Button>{/if}</Dialog.Footer>
    <DialogClose />
  </Dialog.Content>
</Dialog.Root>
