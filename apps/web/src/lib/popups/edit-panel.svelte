<script lang="ts">
  /**
   * The edit panel (design contract §6 rule 4): making or changing ONE thing. 480px on the right,
   * full height; a sheet from the bottom on a phone. Head (title, close), a body that scrolls on
   * its own, and a footer in the one order: Delete at the far left, then Cancel, then the action.
   *
   * ⚠ NO POPUP OPENS ON TOP OF IT except a confirm. A step that used to be a second dialog (the
   * host's install command after "create") is a step INSIDE the panel: the caller swaps the body
   * and the footer, the panel stays.
   *
   * With no `primary` the footer is one Close button (a step that only shows something).
   */
  import type { Snippet } from "svelte";
  import { Dialog as DialogPrimitive } from "bits-ui";
  import XIcon from "@lucide/svelte/icons/x";
  import * as Dialog from "#lib/components/ui/dialog/index.js";
  import { Button } from "#lib/components/ui/button/index.js";
  import { getI18n } from "#lib/i18n/index.js";
  import { FOOTER_BUTTON, PANEL_CONTENT, PANEL_SCRIM } from "./popup-classes.js";

  type Action = { label: string; onSelect?: () => void; disabled?: boolean; testId?: string; form?: string };

  let {
    open = $bindable(false),
    title,
    description,
    testId = "edit-panel",
    busy = false,
    remove,
    primary,
    cancelLabel,
    onClose,
    head,
    children,
  }: {
    open?: boolean;
    title: string;
    /** For screen readers; the body says what the panel is for on screen. */
    description?: string;
    testId?: string;
    /** While true nothing closes the panel and every footer button waits. */
    busy?: boolean;
    /** Delete, at the far left. It should ask first (a confirm over the panel). */
    remove?: Action;
    /** The panel's one action. With `form`, the button submits that form. */
    primary?: Action;
    cancelLabel?: string;
    /** Called whenever the panel closes (Cancel, Close, the ×, Escape, a press outside). */
    onClose?: () => void;
    /** Drawn under the title, above the scrolling body (a step indicator). */
    head?: Snippet;
    children: Snippet;
  } = $props();

  const i18n = getI18n();

  function close(): void {
    if (busy) return;
    open = false;
    onClose?.();
  }
</script>

<Dialog.Root
  {open}
  onOpenChange={(next) => {
    if (!next) close();
  }}
>
  <Dialog.Portal>
    <Dialog.Overlay class={PANEL_SCRIM} data-pdmux-popup-scrim="panel" />
    <DialogPrimitive.Content
      class={PANEL_CONTENT}
      data-testid={testId}
      data-pdmux-popup="panel"
      onEscapeKeydown={(event) => {
        if (busy) event.preventDefault();
      }}
      onInteractOutside={(event) => {
        if (busy) event.preventDefault();
      }}
    >
      <!-- The handle says "this came up from below" on a phone; it is not a control. -->
      <div class="bg-track mx-auto mt-2 hidden h-1 w-9 shrink-0 rounded-full max-[899px]:block" aria-hidden="true"></div>
      <header class="border-line-soft flex h-14 shrink-0 items-center gap-2 border-b ps-5 pe-3 max-[899px]:h-12">
        <Dialog.Title class="min-w-0 flex-1 truncate text-base font-semibold">{title}</Dialog.Title>
        {#if description}<Dialog.Description class="sr-only">{description}</Dialog.Description>{/if}
        <Button variant="ghost" size="icon" class="pointer-coarse:size-11" disabled={busy} aria-label={i18n.t.popups.close} onclick={close} data-pdmux-popup-close>
          <XIcon class="size-4" aria-hidden="true" />
        </Button>
      </header>
      {#if head}<div class="shrink-0 px-5 pt-4">{@render head()}</div>{/if}
      <div class="min-h-0 flex-1 overflow-y-auto px-5 py-4" data-pdmux-popup-body>
        {@render children()}
      </div>
      <footer class="border-line-soft flex shrink-0 items-center gap-2 border-t px-5 py-3 max-[899px]:pb-[calc(0.75rem+env(safe-area-inset-bottom))]" data-pdmux-popup-footer>
        {#if remove}
          <Button
            variant="ghost"
            class="text-destructive hover:text-destructive -ms-2.5 max-[899px]:h-11"
            disabled={busy || remove.disabled}
            onclick={remove.onSelect}
            data-testid={remove.testId}
            data-pdmux-popup-button="delete"
          >{remove.label}</Button>
        {/if}
        <span class="flex-1 max-[899px]:hidden" aria-hidden="true"></span>
        {#if primary}
          <Button variant="outline" class={FOOTER_BUTTON} disabled={busy} onclick={close} data-pdmux-popup-button="cancel">{cancelLabel ?? i18n.t.popups.cancel}</Button>
          <Button
            class={FOOTER_BUTTON}
            type={primary.form ? "submit" : "button"}
            form={primary.form}
            disabled={busy || primary.disabled}
            onclick={primary.form ? undefined : primary.onSelect}
            data-testid={primary.testId}
            data-pdmux-popup-button="primary"
          >{primary.label}</Button>
        {:else}
          <Button variant="outline" class={FOOTER_BUTTON} disabled={busy} onclick={close} data-pdmux-popup-button="cancel" data-testid={`${testId}-close`}>{cancelLabel ?? i18n.t.popups.close}</Button>
        {/if}
      </footer>
    </DialogPrimitive.Content>
  </Dialog.Portal>
</Dialog.Root>
