<script lang="ts">
  /**
   * The confirm's buttons, in the one order (design contract §6 rule 4): Cancel, then the action,
   * at the right; side by side and 44px tall on a phone. Without `onConfirm` there is nothing to confirm, and the one
   * button puts the dialog away.
   */
  import { Button } from "#lib/components/ui/button/index.js";
  import { getI18n } from "#lib/i18n/index.js";
  import { FOOTER_BUTTON } from "./popup-classes.js";

  let {
    label = "",
    tone = "destructive",
    disabled = false,
    busy = false,
    testId,
    cancelTestId,
    cancelLabel,
    onCancel,
    onConfirm,
  }: {
    label?: string;
    tone?: "destructive" | "default";
    disabled?: boolean;
    busy?: boolean;
    testId?: string;
    cancelTestId?: string;
    cancelLabel?: string;
    onCancel: () => void;
    onConfirm?: () => void;
  } = $props();

  const i18n = getI18n();
</script>

<div class="flex items-center justify-end gap-2" data-pdmux-popup-footer>
  <Button variant="outline" class={FOOTER_BUTTON} disabled={busy} onclick={onCancel} data-testid={cancelTestId} data-pdmux-popup-button="cancel">{cancelLabel ?? (onConfirm ? i18n.t.popups.cancel : i18n.t.popups.close)}</Button>
  {#if onConfirm}<Button variant={tone} class={FOOTER_BUTTON} disabled={disabled || busy} onclick={onConfirm} data-testid={testId} data-pdmux-popup-button="primary">{label}</Button>{/if}
</div>
