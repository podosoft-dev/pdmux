<script lang="ts">
  /**
   * A note's text as written (`note-text.ts`): lines set apart, list items with their wraps after the marker, and a
   * path that is a file of whoever wrote the note as a button that opens it. Never markup, never a web link.
   *
   * ⚠ NO SPACE OR LINE BREAK BETWEEN THE TAGS INSIDE `<p>`: every one of them would be part of the note.
   */
  import { untrack } from "svelte";
  import type { PathCandidate } from "@pdmux/core";
  import { useFileLinks } from "#lib/dashboard/file-links.svelte.js";
  import { noteLines, spellings, type NoteLine } from "../note-text";
  import { noteWriter } from "../note-writer";
  import type { Note } from "../types";

  let { note, class: className = "", ...rest }: { note: Pick<Note, "text" | "from" | "to">; class?: string; [attribute: `data-${string}`]: string | boolean } = $props();

  const files = useFileLinks();
  const lines = $derived(noteLines(note.text));
  const paths = $derived(lines.flatMap((line) => line.paths.flatMap(spellings)));
  const writer = $derived(noteWriter(note));
  const reachable = $derived(!!files && !!writer && files.notes.reachable(writer.hostId));
  let onScreen = $state(false);

  function watch(element: Element): (() => void) | void {
    if (typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver((entries) => (onScreen = entries.at(-1)?.isIntersecting ?? false));
    observer.observe(element);
    return () => observer.disconnect();
  }

  // The note is a new object with every read of the thread; only another session or other words ask anew.
  const asked = $derived(onScreen && reachable && writer && paths.length > 0 ? JSON.stringify([writer.hostId, writer.sessionId ?? writer.tmuxId, paths]) : "");
  $effect(() => {
    if (!asked) return;
    return untrack(() => files!.notes.want(writer!, paths));
  });

  interface Link {
    /** Where the button ends in the line's body. */
    end: number;
    /** The file it opens, as the viewer names it. */
    title: string;
    run: () => void;
  }

  /** The button covers the path the host confirmed and nothing else: a cut spelling ends before the text glued to it. */
  function linkOf(candidate: PathCandidate): Link | null {
    if (!files || !writer || !reachable) return null;
    for (const path of spellings(candidate)) {
      const answer = files.notes.answer(writer, path);
      if (answer === undefined) return null;
      if (answer === null) continue;
      const { hostId } = writer;
      const temp = typeof answer !== "string";
      const file = typeof answer === "string" ? answer : answer.temp;
      const target = { file, ...(temp ? { temp: true as const } : {}), ...(candidate.line !== undefined ? { line: candidate.line } : {}) };
      const end = candidate.cut && path === candidate.cut.path ? candidate.cut.end : candidate.end;
      return { end, title: temp ? file : `~/${file}`, run: () => files.viewer.show(hostId, target) };
    }
    return null;
  }

  function parts(line: NoteLine): { text: string; link?: Link }[] {
    const out: { text: string; link?: Link }[] = [];
    let at = 0;
    for (const candidate of line.paths) {
      const link = linkOf(candidate);
      if (!link || candidate.start < at) continue;
      out.push({ text: line.body.slice(at, candidate.start) }, { text: line.body.slice(candidate.start, link.end), link });
      at = link.end;
    }
    out.push({ text: line.body.slice(at) });
    return out;
  }

  /** A drag that ends on a path selected words; it opens nothing. */
  function press(event: MouseEvent, link: Link): void {
    if (event.detail > 0 && window.getSelection()?.toString()) return;
    link.run();
  }

  /**
   * Each line is a block that ends in its own newline, and some browsers add one more for the block. What is selected
   * inside this note is copied from the text nodes instead: the text as written.
   */
  function copy(event: ClipboardEvent): void {
    const selection = window.getSelection();
    if (!event.clipboardData || !selection?.rangeCount) return;
    const range = selection.getRangeAt(0);
    if (!(event.currentTarget as Node).contains(range.commonAncestorContainer)) return;
    event.clipboardData.setData("text/plain", range.toString());
    event.preventDefault();
  }

  const gap = (line: NoteLine, index: number): string => {
    if (line.kind === "blank") return "leading-3";
    if (index === 0) return "";
    return line.kind === "indented" ? "mt-0.5" : "mt-1.5";
  };
</script>

<p class={["min-w-0 wrap-anywhere whitespace-pre-wrap", className]} {...rest} oncopy={copy} {@attach watch}>{#each lines as line, index (index)}<span class={["block", gap(line, index)]} style:padding-inline-start={line.hang ? `${line.hang}em` : undefined} style:text-indent={line.hang ? `-${line.hang}em` : undefined} data-line={line.kind}>{#if line.prefix}<span class="inline-block indent-0 text-end whitespace-pre" style:min-width="{line.hang}em">{line.prefix}</span>{/if}{#each parts(line) as part, at (at)}{#if part.link}{@const link = part.link}<button type="button" dir="ltr" class="focus-visible:ring-ring inline max-w-full cursor-pointer rounded-sm text-start indent-0 break-all underline decoration-dotted underline-offset-3 outline-none select-text [unicode-bidi:isolate] hover:decoration-solid focus-visible:ring-2 pointer-coarse:-my-1 pointer-coarse:py-1" title={link.title} onclick={(event) => press(event, link)} data-testid="note-file-link">{part.text}</button>{:else}{part.text}{/if}{/each}{index < lines.length - 1 ? "\n" : ""}</span>{/each}</p>
