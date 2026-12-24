<script lang="ts">
  /**
   * The phone header's line after the session icon: the name, the host (without tags), the tags, the
   * chevron, and the CLI's state or a connection notice. How the line is shared is decided by `fitPaneHead` from
   * `@pdmux/ui`, the function the pane's own head uses, over widths measured from probes: the name
   * keeps its share and never goes under its 64px floor, the host gets what the whole name leaves and
   * is not drawn under its 48px floor (it, not the name, takes what widths round over the room), the
   * tags are whole chips and "+N", and the
   * notice steps down in whole forms (sentence, word, icon) before the name gives a pixel. The chevron
   * goes to keep the name at its floor and "+N", or to draw the run's chip. The state icon goes after
   * it, only to draw the run's chip, and never when the state asks for a person: the button's name and
   * the session sheet say the state as well.
   *
   * ⚠ THE NOTICE IS PART OF THE FIT (2026-12-13). It used to sit after this box with the box at
   * `flex: 1 1 0`: a box with no basis cannot shrink, so the notice took its whole sentence and the
   * name got what was left: 0px in English at 390 and 320, 28px in Korean.
   */
  import ChevronDownIcon from "@lucide/svelte/icons/chevron-down";
  import UnplugIcon from "@lucide/svelte/icons/unplug";
  import { joinIsolated, sessionRun, terminalTagForeground, type SessionRun, type TerminalTag } from "@pdmux/core";
  import WorkflowIcon from "@lucide/svelte/icons/workflow";
  import { fitPaneHead, type PaneHeadFit } from "@pdmux/ui";
  import { fmt, getI18n } from "#lib/i18n/index.js";
  import type { SessionPhase } from "../session-phase.js";
  import SessionPhaseMark from "./session-phase-mark.svelte";

  let {
    name,
    tags,
    run: runProp = null,
    host = "",
    notice = null,
    phase = null,
  }: {
    name: string;
    tags: readonly TerminalTag[];
    /** The workflow run holding the session: its chip and tags come first, apart from the person's tags by an icon. */
    run?: SessionRun | null;
    /** Drawn after the name when there are no tags; with tags it is left to the button's name and the sheet. */
    host?: string;
    /** A connection problem: its sentence, and a word for when the sentence does not fit (the sentence again if none). */
    notice?: { text: string; word: string } | null;
    /** The CLI's state, drawn as its icon at the end of the line; null when there is none to say. */
    phase?: Exclude<SessionPhase, "idle"> | null;
  } = $props();
  const i18n = getI18n();
  const GAP = 8;
  const TAG_GAP = 4;
  const ICON = 16;
  /** The state icon's width (`SessionPhaseMark`, `size-3.5`). */
  const MARK = 14;
  let box = $state<HTMLElement | null>(null);
  let fit = $state<PaneHeadFit | null>(null);
  /** The run as drawn: cleaned of what reorders or hides text, even from a row an older server stored. */
  const run = $derived(runProp ? sessionRun({ run: runProp }) : null);
  const runTitle = $derived(run ? fmt(run.dryRun ? i18n.t.pdmux.pane.runDry : i18n.t.pdmux.pane.run, { label: run.label }) : "");
  const runHeld = $derived(run ? fmt(run.dryRun ? i18n.t.pdmux.pane.runHeldDry : i18n.t.pdmux.pane.runHeld, { label: run.label }) : "");
  // One list, so the same fit sees them all and "+N" counts them all (the pane's head does the same).
  const chips = $derived([
    ...(run ? [{ key: `run:${run.runId}`, name: run.label, title: runTitle, run: true as const }, ...run.tags.map((name, at) => ({ key: `run:${run.runId}:${at}:${name}`, name, title: name, run: true as const }))] : []),
    ...tags.map((tag) => ({ key: `tag:${tag.name}${tag.color}`, name: tag.name, title: tag.name, run: false as const, color: tag.color, textColor: tag.textColor })),
  ]);
  const shown = $derived(fit ? chips.slice(0, fit.shown) : chips);
  const hidden = $derived(chips.length - shown.length);
  /** The whole list, for the button's name: nothing folded is lost to a reader. */
  const text = $derived(
    joinIsolated(
      [
        run ? runHeld : "",
        run && run.tags.length > 0 ? fmt(i18n.t.pdmux.pane.runTags, { tags: joinIsolated(run.tags, ", ") }) : "",
        tags.length > 0 ? fmt(i18n.t.pdmux.pane.tags, { tags: joinIsolated(tags.map((tag) => tag.name), ", ") }) : "",
      ].filter(Boolean),
      " · ",
    ),
  );
  const showHost = $derived(chips.length === 0 && host !== "");
  const noticeForm = $derived(fit?.form ?? "full");
  const hostDrawn = $derived(showHost && (!fit || fit.hostMax >= 1));

  $effect(() => {
    const element = box;
    void [chips, name, host, notice, phase];
    if (!element) return;
    const read = (): void => {
      const measure = element.querySelector<HTMLElement>("[data-tags-measure]");
      if (!measure || element.clientWidth === 0) return;
      const width = (probe: string): number => measure.querySelector<HTMLElement>(`[data-probe='${probe}']`)?.getBoundingClientRect().width ?? 0;
      const next = fitPaneHead({
        room: element.clientWidth,
        gap: GAP,
        labelGap: GAP,
        // The chevron and the state icon, counted with the label so they can be the marks that go.
        fixed: ICON + (phase ? MARK : 0),
        fixedCount: phase ? 2 : 1,
        leadSpare: phase && phase !== "needs" ? MARK : undefined,
        name: width("name"),
        original: 0,
        host: showHost ? width("host") : 0,
        chips: [...measure.querySelectorAll<HTMLElement>("[data-probe='chip']")].map((chip) => chip.getBoundingClientRect().width),
        more: width("more"),
        moreTight: width("more-tight"),
        tagGap: TAG_GAP,
        activity: notice ? { full: ICON + 6 + width("notice"), word: ICON + 6 + width("notice-word"), icon: ICON } : null,
        spare: [ICON],
        // The host is in the sheet too: it gets what the whole name leaves, or goes (as without a notice).
        hostAfterName: true,
        lead: run !== null && run !== undefined,
        // One session on screen: the chevron, then a state nobody has to answer, go before its run's chip folds.
        chipBeforeSpares: true,
      });
      const same =
        fit &&
        fit.shown === next.shown &&
        fit.more === next.more &&
        fit.tight === next.tight &&
        fit.form === next.form &&
        fit.spared === next.spared &&
        fit.leadSpared === next.leadSpared &&
        Math.abs(fit.nameMax - next.nameMax) < 0.5 &&
        Math.abs(fit.hostMax - next.hostMax) < 0.5 &&
        Math.abs(fit.tagsWidth - next.tagsWidth) < 0.5;
      if (!same) fit = next;
    };
    read();
    const observer = new ResizeObserver(read);
    observer.observe(element);
    // The probes too: the web font can arrive after the first reading (and text can be resized), which
    // changes what the chips need and not the line's room. The tags' box kept the fallback font's width.
    const measure = element.querySelector<HTMLElement>("[data-tags-measure]");
    if (measure) observer.observe(measure);
    return () => observer.disconnect();
  });
</script>

<span class="relative flex h-5 min-w-0 flex-1 items-center gap-2 overflow-hidden" bind:this={box} data-testid="phone-session-label">
  <!-- With the host drawn, the host takes what the widths round over the room: its basis is its fitted
       width (flex shrinks from the content width, so a max-width alone left the overflow to the name). -->
  <span class={["text-foreground min-w-0 truncate text-sm leading-5 font-medium", hostDrawn && "shrink-0"]} style:max-width={fit ? `${fit.nameMax + 1}px` : undefined} data-testid="phone-session-name">{name}</span>
  {#if hostDrawn}
    <span class="text-muted-foreground min-w-0 truncate text-xs leading-5" style:max-width={fit ? `${fit.hostMax + 1}px` : undefined} style:flex-basis={fit ? `${fit.hostMax + 1}px` : undefined} data-testid="phone-session-host">{host}</span>
  {/if}
  {#if chips.length > 0}
    <span class="relative h-[18px] shrink-0 overflow-hidden" style:width={fit ? `${fit.tagsWidth}px` : "0px"} data-testid="phone-session-tags" data-tags-ready={fit ? "true" : undefined}>
      <span class="absolute top-0 left-0 flex h-[18px] w-max items-center gap-1" style:visibility={fit ? "visible" : "hidden"}>
        {#each shown as tag (tag.key)}
          {#if tag.run}
            <span class="pdmux-pane-tag pdmux-pane-tag-run" data-pdmux-run-chip title={tag.title}><WorkflowIcon aria-hidden="true" /><span class="pdmux-pane-tag-text">{tag.name}</span></span>
          {:else}
            <span class="pdmux-pane-tag" title={tag.title} style:background-color={tag.color} style:color={terminalTagForeground(tag.color, tag.textColor)}>{tag.name}</span>
          {/if}
        {/each}
        {#if hidden > 0 && fit?.more}
          <span class={["pdmux-pane-tag pdmux-pane-tag-more", fit?.tight && "pdmux-pane-tag-tight"]} role="img" aria-label={text} title={text} data-testid="phone-session-tags-more">+{hidden}</span>
        {/if}
      </span>
    </span>
  {/if}
  {#if !fit?.spared}<ChevronDownIcon class="text-muted-foreground size-4 shrink-0" aria-hidden="true" data-testid="phone-session-chevron" />{/if}
  {#if phase && !fit?.leadSpared}<SessionPhaseMark {phase} iconOnly class="ms-auto" />{/if}
  {#if notice}
    <!-- Whole in each form: the sentence, a word, or the icon alone. The button's name carries the sentence. -->
    <span class="text-status-danger ms-auto flex shrink-0 items-center gap-1.5 text-xs leading-5 whitespace-nowrap" title={notice.text} data-testid="phone-notice" data-form={noticeForm}>
      <UnplugIcon class="size-4 shrink-0" aria-hidden="true" />
      {#if noticeForm === "full"}<span>{notice.text}</span>{:else if noticeForm === "word"}<span>{notice.word}</span>{/if}
    </span>
  {/if}
  <span class="pointer-events-none invisible absolute top-0 left-0 flex h-0 w-max items-center gap-1 overflow-hidden whitespace-nowrap" data-tags-measure aria-hidden="true">
    <span class="text-sm leading-5 font-medium" data-probe="name">{name}</span>
    {#if showHost}<span class="text-xs leading-5" data-probe="host">{host}</span>{/if}
    {#each chips as tag (tag.key)}
      {#if tag.run}<span class="pdmux-pane-tag-probe pdmux-pane-tag-run" data-probe="chip"><WorkflowIcon aria-hidden="true" /><span class="pdmux-pane-tag-text">{tag.name}</span></span>{:else}<span class="pdmux-pane-tag-probe" data-probe="chip">{tag.name}</span>{/if}
    {/each}<span class="pdmux-pane-tag-probe pdmux-pane-tag-more" data-probe="more">+{chips.length}</span><span class="pdmux-pane-tag-probe pdmux-pane-tag-more pdmux-pane-tag-tight" data-probe="more-tight">+{chips.length}</span>
    {#if notice}<span class="text-xs leading-5" data-probe="notice">{notice.text}</span><span class="text-xs leading-5" data-probe="notice-word">{notice.word}</span>{/if}
  </span>
</span>
