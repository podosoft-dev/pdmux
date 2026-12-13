<script lang="ts">
  /**
   * The phone header's name and tags when the pane has tags. How the line is shared is decided by
   * `fitPaneHead` from `@pdmux/ui`, the function the pane's own head uses (name share, whole chips,
   * "+N", and the name taking whatever the chips leave), over widths measured from probes. The chips
   * are the pane head's own (`pdmux-pane-tag`, in the package stylesheet).
   */
  import { terminalTagForeground, type TerminalTag } from "@pdmux/core";
  import { fitPaneHead, type PaneHeadFit } from "@pdmux/ui";
  import { fmt, getI18n } from "#lib/i18n/index.js";

  let { name, tags }: { name: string; tags: readonly TerminalTag[] } = $props();
  const i18n = getI18n();
  const GAP = 8;
  const TAG_GAP = 4;
  let box = $state<HTMLElement | null>(null);
  let fit = $state<PaneHeadFit | null>(null);
  const shown = $derived(fit ? tags.slice(0, fit.shown) : tags);
  const hidden = $derived(tags.length - shown.length);
  const text = $derived(fmt(i18n.t.pdmux.pane.tags, { tags: tags.map((tag) => tag.name).join(", ") }));

  $effect(() => {
    const element = box;
    void [tags, name];
    if (!element) return;
    const read = (): void => {
      const measure = element.querySelector<HTMLElement>("[data-tags-measure]");
      if (!measure || element.clientWidth === 0) return;
      const width = (probe: string): number => measure.querySelector<HTMLElement>(`[data-probe='${probe}']`)?.getBoundingClientRect().width ?? 0;
      const next = fitPaneHead({
        room: element.clientWidth,
        gap: GAP,
        labelGap: 0,
        fixed: 0,
        fixedCount: 0,
        name: width("name"),
        original: 0,
        host: 0,
        chips: [...measure.querySelectorAll<HTMLElement>("[data-probe='chip']")].map((chip) => chip.getBoundingClientRect().width),
        more: width("more"),
        tagGap: TAG_GAP,
        activity: null,
      });
      if (!fit || fit.shown !== next.shown || fit.more !== next.more || Math.abs(fit.nameMax - next.nameMax) > 0.5 || Math.abs(fit.tagsWidth - next.tagsWidth) > 0.5) fit = next;
    };
    read();
    const observer = new ResizeObserver(read);
    observer.observe(element);
    return () => observer.disconnect();
  });
</script>

<span class="relative flex h-5 min-w-0 flex-1 items-center gap-2 overflow-hidden" bind:this={box} data-testid="phone-session-label">
  <span class="text-foreground min-w-0 truncate text-sm leading-5 font-medium" style:max-width={fit ? `${fit.nameMax + 1}px` : undefined} data-testid="phone-session-name">{name}</span>
  <span class="relative h-[18px] shrink-0 overflow-hidden" style:width={fit ? `${fit.tagsWidth}px` : "0px"} data-testid="phone-session-tags" data-tags-ready={fit ? "true" : undefined}>
    <span class="absolute top-0 left-0 flex h-[18px] w-max items-center gap-1" style:visibility={fit ? "visible" : "hidden"}>
      {#each shown as tag (tag.name + tag.color)}
        <span class="pdmux-pane-tag" title={tag.name} style:background-color={tag.color} style:color={terminalTagForeground(tag.color, tag.textColor)}>{tag.name}</span>
      {/each}
      {#if hidden > 0 && fit?.more}
        <span class="pdmux-pane-tag pdmux-pane-tag-more" role="img" aria-label={text} title={text} data-testid="phone-session-tags-more">+{hidden}</span>
      {/if}
    </span>
  </span>
  <span class="pointer-events-none invisible absolute top-0 left-0 flex h-0 w-max items-center gap-1 overflow-hidden whitespace-nowrap" data-tags-measure aria-hidden="true">
    <span class="text-sm leading-5 font-medium" data-probe="name">{name}</span>
    {#each tags as tag (tag.name + tag.color)}<span class="pdmux-pane-tag-probe" data-probe="chip">{tag.name}</span>{/each}<span class="pdmux-pane-tag-probe pdmux-pane-tag-more" data-probe="more">+{tags.length}</span>
  </span>
</span>
