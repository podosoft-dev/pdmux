<script lang="ts">
  /**
   * One row of a dropdown menu: the item (`children`) and the circled i that explains it.
   *
   * ⚠ THE CIRCLED i IS A MENU ITEM OF ITS OWN. A menu holds menu items only, and a button inside one is a button the
   * arrow keys never reach and a press there chooses the item. As an item it is the next stop of the arrow
   * keys; Enter, Space, a click or a tap opens the text, the menu stays, and the mouse resting on it shows the text too.
   *
   * Without a `text` the row is its item alone. An explanation that comes and goes while the menu is open takes only
   * the circled i with it: the item stays the same element, and gets the focus when the circled i had it.
   */
  import { tick, untrack, type Snippet } from "svelte";
  import { MediaQuery } from "svelte/reactivity";
  import InfoIcon from "@lucide/svelte/icons/info";
  import * as DropdownMenu from "#lib/components/ui/dropdown-menu/index.js";
  import * as Tooltip from "#lib/components/ui/tooltip/index.js";
  import { fmt, getI18n } from "#lib/i18n/index.js";
  import type { HintText } from "./info-hint.svelte";

  let {
    label,
    text,
    children,
  }: {
    label: string;
    text?: HintText;
    /** The item itself. It names the id it is given in `aria-describedby`, so it is read with its explanation. */
    children: Snippet<[string | undefined]>;
  } = $props();
  const i18n = getI18n();
  const descriptionId = $props.id();
  const paragraphs = $derived(typeof text === "string" ? [text] : (text ?? []));
  /** Beside the menu there is room for the text from here up; on a narrower window it lies under its row. */
  const beside = new MediaQuery("min-width: 768px");
  let row = $state<HTMLElement | null>(null);
  let trigger = $state<HTMLElement | null>(null);
  let open = $state(false);
  /** A press asks for the text: it stays when the pointer leaves, until Escape, a press elsewhere or the i again. */
  let pinned = $state(false);
  const shown = $derived(open || pinned);

  function toggle(): void {
    pinned = !pinned;
    open = pinned;
  }

  function close(): void {
    pinned = false;
    open = false;
  }

  // ⚠ A menu follows the keys of the item that has the focus. Were the circled i removed with it, no key would do anything.
  $effect.pre(() => {
    if (paragraphs.length > 0) return;
    untrack(() => {
      close();
      if (trigger === null || trigger !== document.activeElement) return;
      const item = row?.querySelector<HTMLElement>("[role^='menuitem']");
      void tick().then(() => item?.focus());
    });
  });

  /** Keys that leave the text where it is; any other one takes the person to another item. */
  const STAYS = new Set(["Enter", " ", "Escape", "Shift", "Control", "Alt", "Meta"]);

  /**
   * ⚠ While the text is open, a press on another item of the menu only puts the text away. On a phone the text lies
   * over the items under its row, and a tap beside it, meant to close it, would end the session that "End" stands for.
   */
  function pressedElsewhere(event: PointerEvent): void {
    if (!pinned || !(event.target instanceof Node)) return;
    if (!row?.closest("[role='menu']")?.contains(event.target) || trigger?.contains(event.target)) return;
    const press = new AbortController();
    const once = { capture: true, signal: press.signal };
    window.addEventListener("click", (click) => {
      press.abort();
      click.stopPropagation();
      click.preventDefault();
      close();
    }, once);
    // The press ended somewhere else: the next one is its own.
    window.addEventListener("pointerdown", () => press.abort(), once);
    window.addEventListener("keydown", () => press.abort(), once);
  }
</script>

<svelte:window onpointerdowncapture={pressedElsewhere} />

<div bind:this={row} role="none" class="flex items-center *:first:min-w-0 *:first:flex-1">
  {@render children(paragraphs.length > 0 ? descriptionId : undefined)}
  {#if paragraphs.length > 0}
  <Tooltip.Provider delayDuration={200}>
    <Tooltip.Root bind:open={() => shown, (next: boolean) => (open = next)} disableCloseOnTriggerClick>
      <Tooltip.Trigger>
        {#snippet child({ props })}
          <!-- ⚠ No `onfocus` of the tooltip: in a menu the pointer moves the focus, so the text would open without its
               delay, and it would flash over the menu for everybody who walks through it with the arrow keys. -->
          <DropdownMenu.Item
            {...props}
            bind:ref={trigger}
            onfocus={undefined}
            onblur={undefined}
            closeOnSelect={false}
            onSelect={toggle}
            onkeydown={(event: KeyboardEvent) => { if (!STAYS.has(event.key)) close(); }}
            class="text-muted-foreground size-7 shrink-0 justify-center p-0 pointer-coarse:size-11"
            aria-label={fmt(i18n.t.dash.helpFor, { topic: label })}
            aria-expanded={shown}
            data-testid="info-hint"
          >
            <InfoIcon class="size-4" aria-hidden="true" />
          </DropdownMenu.Item>
        {/snippet}
      </Tooltip.Trigger>
      <Tooltip.Content
        customAnchor={row}
        side={beside.current ? "left" : "bottom"}
        align={beside.current ? "center" : "end"}
        sideOffset={beside.current ? 8 : 4}
        collisionPadding={8}
        class="max-w-[min(24rem,calc(100vw-2rem))] text-left leading-relaxed whitespace-pre-line md:max-w-64"
        data-testid="info-hint-content"
        onEscapeKeydown={() => (pinned = false)}
        onInteractOutside={() => (pinned = false)}
      >
        <span class="flex flex-col gap-2">{#each paragraphs as paragraph, index (index)}<span class="block">{paragraph}</span>{/each}</span>
      </Tooltip.Content>
    </Tooltip.Root>
  </Tooltip.Provider>
  <span id={descriptionId} hidden>{paragraphs.join(" ")}</span>
  {/if}
</div>
