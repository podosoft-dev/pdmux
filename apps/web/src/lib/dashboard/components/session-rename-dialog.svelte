<script lang="ts">
  import PencilIcon from "@lucide/svelte/icons/pencil";
  import PopupIcon from "#lib/components/popup-icon.svelte";
  import InfoHint, { focusPastHint } from "#lib/dashboard/components/info-hint.svelte";
  import { untrack } from "svelte";
  import type { TerminalSlot } from "@pdmux/core";
  import { SESSION_NAME_PATTERN } from "@pdmux/protocol/terminal";
  import { Button } from "#lib/components/ui/button/index.js";
  import { Input } from "#lib/components/ui/input/index.js";
  import { Label } from "#lib/components/ui/label/index.js";
  import * as Dialog from "#lib/components/ui/dialog/index.js";
  import DialogClose from "#lib/popups/dialog-close.svelte";
  import { getI18n } from "#lib/i18n/index.js";
  import { canRename, renameCopy, renameSession } from "../session-rename.js";

  let { open = $bindable(false), slot, onRenamed }: {
    open?: boolean;
    slot: TerminalSlot | null;
    /** The rename landed; `renamed` says which session it was, so slots can follow it. */
    onRenamed: (renamed: { hostId: string; sessionId?: string; tmuxId?: string; name: string }) => Promise<void>;
  } = $props();
  const i18n = getI18n();
  let name = $state("");
  let busy = $state(false);
  let error = $state("");
  const valid = $derived(SESSION_NAME_PATTERN.test(name));
  $effect(() => {
    if (!open) return;
    name = untrack(() => slot?.session ?? "");
    error = "";
  });
  async function save(event: SubmitEvent): Promise<void> {
    event.preventDefault();
    if (!valid || busy || !canRename(slot)) return;
    busy = true;
    error = "";
    try {
      const renamed = await renameSession(slot, name, renameCopy(i18n.t));
      await onRenamed(renamed).catch(() => undefined);
      open = false;
    } catch (cause: unknown) {
      error = cause instanceof Error ? cause.message : i18n.t.sessionRename.failed;
    } finally { busy = false; }
  }
</script>

<Dialog.Root bind:open>
  <Dialog.Content showCloseButton={false} class="max-h-[90dvh] overflow-y-auto sm:max-w-md" data-testid="session-rename-dialog" onOpenAutoFocus={focusPastHint} onEscapeKeydown={(event) => { if (busy) event.preventDefault(); }} onInteractOutside={(event) => { if (busy) event.preventDefault(); }}>
    <Dialog.Header class="min-w-0">
      <div class="flex min-w-0 items-center gap-1 pe-8">
        <Dialog.Title class="flex min-w-0 items-center gap-2"><PopupIcon icon={PencilIcon} /><span class="min-w-0 truncate">{i18n.t.sessionRename.title}</span></Dialog.Title>
        <span class="-my-3 inline-flex"><InfoHint label={i18n.t.sessionRename.title} text={i18n.t.sessionRename.programsHelp} /></span>
      </div>
      <Dialog.Description>{i18n.t.sessionRename.description} <span class="sr-only">{i18n.t.sessionRename.programsHelp}</span></Dialog.Description>
    </Dialog.Header>
    <form onsubmit={save} class="min-w-0 space-y-4" aria-busy={busy}>
      <div class="space-y-2">
        <Label for="terminal-session-name">{i18n.t.sessionRename.name}</Label>
        <Input id="terminal-session-name" bind:value={name} maxlength={32} disabled={busy} autocomplete="off" autocapitalize="none" spellcheck={false} aria-describedby="terminal-session-name-hint" />
        <p id="terminal-session-name-hint" class="text-muted-foreground text-sm">{i18n.t.sessionRename.hint}</p>
      </div>
      {#if error}<p role="alert" class="text-status-danger text-sm">{error}</p>{/if}
      <Dialog.Footer>
        <Button type="button" variant="outline" disabled={busy} onclick={() => open = false}>{i18n.t.dash.form.cancel}</Button>
        <Button type="submit" disabled={!valid || busy} data-testid="session-rename-save">{busy ? i18n.t.sessionRename.saving : i18n.t.dash.form.save}</Button>
      </Dialog.Footer>
    </form>
    {#if !busy}<DialogClose />{/if}
  </Dialog.Content>
</Dialog.Root>
