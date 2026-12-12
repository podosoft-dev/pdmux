<script lang="ts">
  /**
   * The one confirm's frame (design contract §6 rule 4): 400px in the middle, a sheet from the
   * bottom on a phone, a scrim that darkens and never blurs. `ConfirmDialog` is the ordinary body
   * (a sentence, Cancel, the action); a confirm whose body decides more than that — the agent
   * update's pane counts and second step — draws its own body inside this frame, so both look and
   * sit the same.
   *
   * A confirm is the one popup that may open over another (an edit panel's Delete asks first), so
   * the frame never closes a popup underneath it.
   */
  import type { Snippet } from "svelte";
  import { Dialog as DialogPrimitive } from "bits-ui";
  import * as Dialog from "#lib/components/ui/dialog/index.js";
  import { CONFIRM_CONTENT, SCRIM } from "./popup-classes.js";

  let {
    open = $bindable(false),
    title,
    description,
    testId = "confirm-dialog",
    busy = false,
    children,
  }: {
    open?: boolean;
    title: string;
    /** The sentence under the title; leave it out when the body says it. */
    description?: string;
    testId?: string;
    /** While true, Escape and a press outside do not close it (a request is in flight). */
    busy?: boolean;
    children: Snippet;
  } = $props();
</script>

<Dialog.Root bind:open>
  <Dialog.Portal>
    <Dialog.Overlay class={SCRIM} data-pdmux-popup-scrim="confirm" />
    <DialogPrimitive.Content
      class={CONFIRM_CONTENT}
      data-testid={testId}
      data-pdmux-popup="confirm"
      onEscapeKeydown={(event) => {
        if (busy) event.preventDefault();
      }}
      onInteractOutside={(event) => {
        if (busy) event.preventDefault();
      }}
    >
      <div class="flex flex-col gap-1.5">
        <Dialog.Title class="text-base font-semibold">{title}</Dialog.Title>
        {#if description}
          <Dialog.Description class="text-muted-foreground text-sm">{description}</Dialog.Description>
        {/if}
      </div>
      {@render children()}
    </DialogPrimitive.Content>
  </Dialog.Portal>
</Dialog.Root>
