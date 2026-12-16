<script lang="ts">
  /**
   * "Copy all" for a file preview, beside the download button — the same button in the files dock
   * and in the viewer a terminal link opens. Absent where there is no text to copy (a picture, a
   * binary file, a failed read); the rule is `copyableFile`. What it copies, and how the clipboard
   * is reached from inside the tap, is `copyWholeFile`.
   *
   * ⚠ NO `await` BEFORE THE WRITE. `copyWholeFile` hands the clipboard its work in the same turn as
   * the tap; anything awaited here first would lose it in Safari.
   */
  import { onDestroy } from "svelte";
  import CheckIcon from "@lucide/svelte/icons/check";
  import CopyIcon from "@lucide/svelte/icons/copy";
  import LoaderIcon from "@lucide/svelte/icons/loader-circle";
  import { writeClipboard } from "@pdmux/ui";
  import { toast } from "svelte-sonner";
  import { Button } from "#lib/components/ui/button/index.js";
  import { getI18n } from "#lib/i18n/index.js";
  import { copyWholeFile } from "../file-copy";
  import type { FsFileView } from "../types";

  let { file, url, class: className = "", testid = "file-copy" }: { file: FsFileView; url: string; class?: string; testid?: string } = $props();

  const i18n = getI18n();
  const words = $derived(i18n.t.dash.files);
  /** How long the button says "Copied" before it goes back to what it was. */
  const COPIED_MS = 1500;
  let copied = $state(false);
  let busy = $state(false);
  /** A whole file the browser would not take at the end of the wait: the next tap puts it out. */
  let ready = $state<string | null>(null);
  let timer: ReturnType<typeof setTimeout> | null = null;
  let running: AbortController | null = null;

  function stop(): void {
    running?.abort();
    running = null;
    busy = false;
  }
  // Another file, or the same file at another place: the request for the old one is dropped, and so is its text.
  $effect(() => {
    void url;
    ready = null;
    return stop;
  });
  onDestroy(() => {
    stop();
    if (timer) clearTimeout(timer);
  });

  function done(): void {
    copied = true;
    ready = null;
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => (copied = false), COPIED_MS);
  }

  function size(bytes: number): string {
    return `${Math.round(bytes / (1024 * 1024))} MB`;
  }

  async function copy(): Promise<void> {
    // One request at a time: a second tap while the file is coming changes nothing.
    if (busy) return;
    if (ready !== null) {
      const text = ready;
      if (await writeClipboard(text)) done();
      else toast.error(words.copyFailed);
      return;
    }
    const controller = new AbortController();
    running = controller;
    busy = true;
    const outcome = await copyWholeFile(file, url, controller.signal);
    if (running !== controller) return;
    running = null;
    busy = false;
    switch (outcome.status) {
      case "copied": done(); break;
      case "refused": toast.error(words.copyFailed); break;
      case "too-large": toast.error(words.copyTooLarge.replace("{size}", size(outcome.bytes))); break;
      case "ready": ready = outcome.text; toast.info(words.copyReady); break;
      case "fetch-failed": toast.error(words.copyFetchFailed); break;
      case "aborted": break;
    }
  }
</script>

<Button
  variant="ghost"
  size="icon"
  class={className}
  title={busy ? words.copying : copied ? words.copied : words.copyAll}
  aria-label={busy ? words.copying : copied ? words.copied : words.copyAll}
  data-testid={testid}
  data-copied={copied ? "true" : undefined}
  data-copying={busy ? "true" : undefined}
  data-ready={ready !== null ? "true" : undefined}
  aria-busy={busy ? "true" : undefined}
  onclick={() => void copy()}
>
  {#if busy}<LoaderIcon class="size-4 animate-spin" aria-hidden="true" />{:else if copied}<CheckIcon class="size-4" aria-hidden="true" />{:else}<CopyIcon class="size-4" aria-hidden="true" />{/if}
  <span class="sr-only" role="status">{copied ? words.copied : ""}</span>
</Button>
