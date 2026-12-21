<script lang="ts" module>
  /** One text, or several that share one anchor: each is a paragraph of the same hint. */
  export type HintText = string | readonly string[];

  const CONTENT = "[data-slot$='dialog-content'], [data-slot='sheet-content']";
  const FOCUSABLE = "a[href], button, input, select, textarea, [tabindex]";

  /**
   * `onOpenAutoFocus` of a dialog or a sheet that has a hint beside its title.
   *
   * ⚠ Without it the hint is the first thing that can take the focus, so the window opens
   * on it: the text covers what the person came for, and the field that should have the
   * focus does not have it.
   */
  export function focusPastHint(event: Event): void {
    const content = [...document.querySelectorAll<HTMLElement>(CONTENT)].at(-1);
    if (!content) return;
    event.preventDefault();
    requestAnimationFrame(() => {
      if (!content.isConnected || content.contains(document.activeElement)) return;
      const first = [...content.querySelectorAll<HTMLElement>(FOCUSABLE)].find(
        (element) => element.tabIndex >= 0 && !element.matches(":disabled, [data-info-hint]") && element.getClientRects().length > 0,
      );
      (first ?? content).focus({ preventScroll: true });
    });
  }
</script>

<script lang="ts">
  // The circled i beside a title or a label, and the explanation behind it. docs/DESIGN.md
  // "Explanations" says which texts go behind one, which stay on the page, and the markup
  // for each place. In a menu: `info-hint-menu-row.svelte`.
  import type { Snippet } from "svelte";
  import { MediaQuery } from "svelte/reactivity";
  import InfoIcon from "@lucide/svelte/icons/info";
  import { Button } from "#lib/components/ui/button/index.js";
  import * as Popover from "#lib/components/ui/popover/index.js";
  import * as Tooltip from "#lib/components/ui/tooltip/index.js";
  import { fmt, getI18n } from "#lib/i18n/index.js";

  let {
    label,
    text,
    descriptionId,
    children,
  }: {
    /** The words of the title or the label the hint stands beside. */
    label: string;
    text?: HintText;
    /** The id a field names in `aria-describedby`, so that it is read with `text` although nothing of it is drawn. */
    descriptionId?: string;
    /** Instead of `text`. No link and no button: the pointer cannot rely on reaching them. */
    children?: Snippet;
  } = $props();

  const i18n = getI18n();
  const uid = $props.id();
  const coarse = new MediaQuery("pointer: coarse");
  const paragraphs = $derived(typeof text === "string" ? [text] : (text ?? []));
  const textId = $derived(descriptionId ?? `${uid}-text`);
  const describes = $derived(paragraphs.length > 0 ? { "aria-describedby": textId } : {});
  // ⚠ The button is 24px and, on touch, its pressable area is 44px: the `after` box (11px
  // around the 22px inside the border) lies over the line instead of making it 44px high. The negative margin of the wrapper does the same
  // for a label, whose line is lower than the button.
  const BUTTON =
    "text-muted-foreground relative size-6 shrink-0 p-0 pointer-coarse:after:absolute pointer-coarse:after:-inset-[11px] pointer-coarse:after:content-['']";
  let open = $state(false);
  /**
   * A click is a request, not a pass-over, so it pins the hint until the person dismisses it
   * (Escape, a click outside, or the button again). Hover still behaves as a tooltip.
   *
   * ⚠ Without the pin a scroll that is still in flight closes what the click opened: the
   * tooltip closes when its trigger's container scrolls, and a scroll's event arrives a frame
   * after the click's focus has opened the hint. Trackpad inertia does the same to a person.
   */
  let pinned = $state(false);
  const shown = $derived(open || pinned);

  function toggle(): void {
    pinned = !pinned;
    open = pinned;
  }
</script>

{#snippet explanation()}
  {#if children}
    {@render children()}
  {:else}
    <span class="flex flex-col gap-2">{#each paragraphs as paragraph, index (index)}<span class="block">{paragraph}</span>{/each}</span>
  {/if}
{/snippet}

<span class="-my-1.5 inline-flex shrink-0">
  {#if coarse.current}
    <!-- A tooltip follows the pointer, and a finger leaves at once: touch needs a panel that stays until it is dismissed. -->
    <Popover.Root bind:open>
      <Popover.Trigger>
        {#snippet child({ props })}
          <Button {...props} {...describes} type="button" variant="ghost" size="icon" class={BUTTON} aria-label={fmt(i18n.t.common.helpFor, { topic: label })} data-info-hint data-testid="info-hint">
            <InfoIcon class="size-4" aria-hidden="true" />
          </Button>
        {/snippet}
      </Popover.Trigger>
      <!-- Above the line: what it explains, a field or a card, is below it. -->
      <Popover.Content side="top" sideOffset={4} collisionPadding={8} class="bg-foreground text-background max-h-(--bits-popover-content-available-height) w-fit max-w-[min(24rem,calc(100vw-2rem))] overflow-y-auto p-3 text-xs leading-relaxed whitespace-pre-line ring-0" onOpenAutoFocus={(event) => event.preventDefault()} data-testid="info-hint-content">
        {@render explanation()}
      </Popover.Content>
    </Popover.Root>
  {:else}
    <Tooltip.Provider delayDuration={200}>
      <!-- ⚠ `ignoreNonKeyboardFocus`: when the control that has the focus goes away (a pressed "Clear finished", an
           upload that ends), a dialog gives the focus to its first control, which is the hint beside its title.
           Without the prop the text then opens unasked over what the person presses next. -->
      <Tooltip.Root bind:open={() => shown, (next: boolean) => (open = next)} disableCloseOnTriggerClick ignoreNonKeyboardFocus>
        <Tooltip.Trigger>
          {#snippet child({ props })}
            <Button {...props} {...describes} type="button" variant="ghost" size="icon" class={BUTTON} aria-label={fmt(i18n.t.common.helpFor, { topic: label })} aria-expanded={shown} data-info-hint data-testid="info-hint" onclick={toggle}>
              <InfoIcon class="size-4" aria-hidden="true" />
            </Button>
          {/snippet}
        </Tooltip.Trigger>
        <Tooltip.Content side="top" sideOffset={4} collisionPadding={8} class="max-w-[min(24rem,calc(100vw-2rem))] text-left leading-relaxed whitespace-pre-line" data-testid="info-hint-content" onEscapeKeydown={() => (pinned = false)} onInteractOutside={() => (pinned = false)}>
          {@render explanation()}
        </Tooltip.Content>
      </Tooltip.Root>
    </Tooltip.Provider>
  {/if}
  <!-- Read with the button, and with the field that names `descriptionId`, without opening anything. -->
  {#if paragraphs.length > 0}<span id={textId} hidden>{paragraphs.join(" ")}</span>{/if}
</span>
