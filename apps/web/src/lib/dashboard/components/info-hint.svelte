<script lang="ts" module>
  /** One text, or several that share one anchor: each is a paragraph of the same hint. */
  export type HintText = string | readonly string[];

  const CONTENT = "[data-slot$='dialog-content'], [data-slot='sheet-content']";
  const FOCUSABLE = "a[href], button, input, select, textarea, [tabindex]";

  /**
   * `onOpenAutoFocus` of a dialog or a sheet that has a hint beside its title.
   *
   * ⚠ Without it the hint is the first thing that can take the focus, so the window opens on it: the text
   * covers what the person came for, and the field that used to have the focus does not have it.
   */
  export function focusPastHint(event: Event): void {
    const content = [...document.querySelectorAll<HTMLElement>(CONTENT)].at(-1);
    if (!content) return;
    event.preventDefault();
    requestAnimationFrame(() => {
      if (!content.isConnected || content.contains(document.activeElement)) return;
      const first = [...content.querySelectorAll<HTMLElement>(FOCUSABLE)].find(
        (element) => element.tabIndex >= 0 && !element.matches(":disabled, [data-testid='info-hint']") && element.getClientRects().length > 0,
      );
      (first ?? content).focus({ preventScroll: true });
    });
  }
</script>

<script lang="ts">
  /**
   * The circled i beside a title or a label, and the explanation behind it. `docs/COMPONENTS.md` §5 says which
   * texts go behind one, which stay on the page, and the markup for each place. In a menu: `info-hint-menu-row.svelte`.
   */
  import type { Snippet } from "svelte";
  import { MediaQuery } from "svelte/reactivity";
  import InfoIcon from "@lucide/svelte/icons/info";
  import { Button } from "#lib/components/ui/button/index.js";
  import * as Tooltip from "#lib/components/ui/tooltip/index.js";
  import * as Popover from "#lib/components/ui/popover/index.js";
  import { fmt, getI18n } from "#lib/i18n/index.js";

  let {
    label,
    text,
    descriptionId,
    children,
  }: {
    label: string;
    text?: HintText;
    /**
     * Also keep `text` on the page for a screen reader, under this id: the field's `aria-describedby` names it,
     * so the field is read with its explanation although nothing of it is drawn.
     */
    descriptionId?: string;
    children?: Snippet;
  } = $props();
  const i18n = getI18n();
  const coarse = new MediaQuery("pointer: coarse");
  const paragraphs = $derived(typeof text === "string" ? [text] : (text ?? []));
  let open = $state(false);
  /**
   * A click is a request, not a pass-over, so it pins the hint until the person dismisses it
   * (Escape, a click outside, or the button again). Hover still behaves as a tooltip.
   *
   * ⚠ Without the pin a scroll that is still in flight closes what the click opened: the
   * tooltip closes when its trigger's container scrolls, and a scroll's event arrives a
   * frame after the scroll — after the click's focus has already opened the hint. Measured
   * 2026-12-10 on a trigger at the bottom edge of the 720px settings dialog: open at 76ms,
   * closed at 83ms by the scroll that revealed it. Trackpad inertia does the same to a person.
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
  {:else if paragraphs.length > 1}
    <span class="flex flex-col gap-2">{#each paragraphs as paragraph, index (index)}<span class="block">{paragraph}</span>{/each}</span>
  {:else}{paragraphs[0] ?? ""}{/if}
{/snippet}

{#snippet button()}
{#if coarse.current}
  <!-- Tooltips follow pointer exit; touch help needs an explicitly dismissible panel. -->
  <Popover.Root bind:open>
    <Popover.Trigger>
      {#snippet child({ props })}
        <Button {...props} type="button" variant="ghost" size="icon" class="text-muted-foreground size-11 shrink-0 p-0" aria-label={fmt(i18n.t.dash.helpFor, { topic: label })} data-testid="info-hint">
          <InfoIcon class="size-4" aria-hidden="true" />
        </Button>
      {/snippet}
    </Popover.Trigger>
    <Popover.Content side="bottom" sideOffset={4} collisionPadding={8} class="bg-foreground text-background max-h-(--bits-popover-content-available-height) w-fit max-w-[min(24rem,calc(100vw-2rem))] overflow-y-auto border-0 p-3 text-xs leading-relaxed whitespace-pre-line" onOpenAutoFocus={(event) => event.preventDefault()} data-testid="info-hint-content">
      {@render explanation()}
    </Popover.Content>
  </Popover.Root>
{:else}
<Tooltip.Provider delayDuration={200}>
  <!-- ⚠ `ignoreNonKeyboardFocus`: when the control that has the focus goes away (a pressed "Clear finished", an upload
       that ends), a dialog gives the focus to its first control, which is the hint beside its title. Without the prop
       the text then opens unasked over what the person presses next. Read in bits-ui 2.24.0: it asks for `:focus-visible`. -->
  <Tooltip.Root bind:open={() => shown, (next: boolean) => (open = next)} disableCloseOnTriggerClick ignoreNonKeyboardFocus>
    <Tooltip.Trigger>
      {#snippet child({ props })}
        <Button {...props} type="button" variant="ghost" size="icon" class="text-muted-foreground size-6 shrink-0 p-0" aria-label={fmt(i18n.t.dash.helpFor, { topic: label })} aria-expanded={shown} data-testid="info-hint" onclick={toggle}>
          <InfoIcon class="size-4" aria-hidden="true" />
        </Button>
      {/snippet}
    </Tooltip.Trigger>
    <Tooltip.Content side="bottom" sideOffset={4} collisionPadding={8} class="max-w-[min(24rem,calc(100vw-2rem))] text-left leading-relaxed whitespace-pre-line" data-testid="info-hint-content" onEscapeKeydown={() => (pinned = false)} onInteractOutside={() => (pinned = false)}>
      {@render explanation()}
    </Tooltip.Content>
  </Tooltip.Root>
</Tooltip.Provider>
{/if}
{/snippet}

{#if descriptionId}
  <!-- ⚠ `relative`: an sr-only element is absolute, and one that hangs from a box outside the scrolling part makes that box scroll. -->
  <span class="relative inline-flex shrink-0">{@render button()}<span id={descriptionId} class="sr-only">{paragraphs.join(" ")}</span></span>
{:else}
  {@render button()}
{/if}
