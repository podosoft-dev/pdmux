<script lang="ts">
  /**
   * A session's tags on the phone's terminal header: the chips that fit, whole, and "+N" for the
   * rest. The fit is `fitPaneTags` from `@pdmux/ui` (the same function the pane's head uses) over
   * widths measured from the drawn chips, so it holds at every phone width. The chip is the pane
   * head's own (`pdmux-pane-tag`, in the package stylesheet): 18px high, 11px text, the tag's colours.
   */
  import { terminalTagForeground, type TerminalTag } from "@pdmux/core";
  import { fitPaneTags } from "@pdmux/ui";
  import { fmt, getI18n } from "#lib/i18n/index.js";

  let { tags }: { tags: readonly TerminalTag[] } = $props();
  const i18n = getI18n();
  const GAP = 4;
  let box = $state<HTMLElement | null>(null);
  let fit = $state<{ shown: number; more: boolean } | null>(null);
  const shown = $derived(fit ? tags.slice(0, fit.shown) : tags);
  const hidden = $derived(tags.length - shown.length);
  const text = $derived(fmt(i18n.t.pdmux.pane.tags, { tags: tags.map((tag) => tag.name).join(", ") }));

  $effect(() => {
    const element = box;
    void tags;
    if (!element) return;
    const read = (): void => {
      const measure = element.querySelector<HTMLElement>("[data-tags-measure]");
      if (!measure) return;
      const widths = [...measure.querySelectorAll<HTMLElement>("[data-probe='chip']")].map((chip) => chip.getBoundingClientRect().width);
      const more = measure.querySelector<HTMLElement>("[data-probe='more']")?.getBoundingClientRect().width ?? 0;
      const next = fitPaneTags(widths, element.clientWidth, GAP, more);
      if (!fit || fit.shown !== next.shown || fit.more !== next.more) fit = next;
    };
    read();
    const observer = new ResizeObserver(read);
    observer.observe(element);
    return () => observer.disconnect();
  });
</script>

<!-- The box takes what the name leaves; its chips are positioned inside it and add no width of their own. -->
<span class="relative h-[18px] min-w-0 flex-1 overflow-hidden" bind:this={box} data-testid="phone-session-tags" data-tags-ready={fit ? "true" : undefined}>
  <span class="absolute top-0 left-0 flex h-[18px] w-max items-center gap-1" style:visibility={fit ? "visible" : "hidden"}>
    {#each shown as tag (tag.name + tag.color)}
      <span class="pdmux-pane-tag" title={tag.name} style:background-color={tag.color} style:color={terminalTagForeground(tag.color, tag.textColor)}>{tag.name}</span>
    {/each}
    {#if hidden > 0 && fit?.more}
      <span class="pdmux-pane-tag pdmux-pane-tag-more" role="img" aria-label={text} title={text} data-testid="phone-session-tags-more">+{hidden}</span>
    {/if}
  </span>
  <span class="pointer-events-none invisible absolute top-0 left-0 flex h-0 w-max items-center gap-1 overflow-hidden whitespace-nowrap" data-tags-measure aria-hidden="true">
    {#each tags as tag (tag.name + tag.color)}<span class="pdmux-pane-tag-probe" data-probe="chip">{tag.name}</span>{/each}<span class="pdmux-pane-tag-probe pdmux-pane-tag-more" data-probe="more">+{tags.length}</span>
  </span>
</span>
