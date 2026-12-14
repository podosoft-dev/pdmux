<script lang="ts">
  /**
   * The close button of a shadcn `Dialog.Content`, with a fingertip's hit area on touch.
   *
   * shadcn draws its own close as a 28px icon button, and `ui/**` is not ours to edit, so a
   * dialog passes `showCloseButton={false}` and renders this instead. It looks the same; on a
   * coarse pointer `tap-area` makes its pressable area 44px (8px past each side, which ends at the
   * dialog's edge), the "visible shape may be smaller" case of DESIGN.md "Touch".
   */
  import { Dialog as DialogPrimitive } from "bits-ui";
  import XIcon from "@lucide/svelte/icons/x";
  import { Button } from "#lib/components/ui/button/index.js";
  import { getI18n } from "#lib/i18n/index.js";

  const i18n = getI18n();
</script>

<DialogPrimitive.Close data-slot="dialog-close">
  {#snippet child({ props })}
    <Button
      variant="ghost"
      class="tap-area absolute top-2 right-2"
      size="icon-sm"
      aria-label={i18n.t.popups.close}
      data-pdmux-dialog-close
      {...props}
    >
      <XIcon aria-hidden="true" />
    </Button>
  {/snippet}
</DialogPrimitive.Close>
