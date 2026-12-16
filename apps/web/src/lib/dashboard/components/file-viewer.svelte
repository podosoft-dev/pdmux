<script lang="ts">
  /**
   * The file a terminal link opened, in the explorer's own preview.
   *
   * A fifth popup kind beside the menu, the confirm, the edit panel and the settings window: a
   * look at one file. It holds no list, opens nothing on top of itself, and darkens the shell
   * without blurring it. A second link replaces its content. "Open in Files" closes it and lets
   * the files dock show the file where it lives.
   *
   * ⚠ THE KEYBOARD GOES BACK TO THE TERMINAL. The viewer took it from the pane whose link was
   * clicked, and a person reading a file and pressing Escape means to go on typing there.
   */
  import { Dialog as DialogPrimitive } from "bits-ui";
  import { mode as colourScheme } from "mode-watcher";
  import DownloadIcon from "@lucide/svelte/icons/download";
  import FileWarningIcon from "@lucide/svelte/icons/file-warning";
  import FolderOpenIcon from "@lucide/svelte/icons/folder-open";
  import XIcon from "@lucide/svelte/icons/x";
  import { FileIcon, type Translate } from "@pdmux/ui";
  import * as Dialog from "#lib/components/ui/dialog/index.js";
  import * as Tabs from "#lib/components/ui/tabs/index.js";
  import { Button } from "#lib/components/ui/button/index.js";
  import { fmt, getI18n } from "#lib/i18n/index.js";
  import { SCRIM, VIEWER_CONTENT } from "#lib/popups/popup-classes.js";
  import { filesApi } from "../api";
  import type { FileViewerState } from "../file-links.svelte";
  import FilePreviewPane from "./file-preview.svelte";
  import FileCopyButton from "./file-copy-button.svelte";
  import { copyableFile } from "../file-copy";

  let {
    viewer,
    t,
    onShowInFiles,
  }: {
    viewer: FileViewerState;
    t?: Translate;
    /** Show the file in the files dock. Absent where there is no dock (a detached window). */
    onShowInFiles?: (hostId: string, file: string) => void;
  } = $props();

  const i18n = getI18n();
  const copy = $derived(i18n.t.dash.files.viewer);
  const path = $derived(viewer.target?.file ?? "");
  const name = $derived(path.split("/").pop() ?? path);
  // A file under the temporary folder is shown by its FULL absolute path: it is not under `~`, and
  // "where is this" is the one thing the header must not guess.
  const temp = $derived(viewer.target?.temp === true);
  const directory = $derived(temp
    ? path.slice(0, Math.max(1, path.lastIndexOf("/")))
    : path.includes("/") ? `~/${path.slice(0, path.lastIndexOf("/"))}` : "~");
  const line = $derived(viewer.target?.line ?? null);
  const loader = $derived(viewer.loader);
  const markdown = $derived(loader.preview?.kind === "markdown");
  const failed = $derived(!viewer.gone && Boolean(loader.file?.error));
  /** The text to copy: only while a text file is on screen, not while it loads, failed or is gone. */
  const copyFile = $derived(viewer.gone ? null : copyableFile(loader.preview, loader.file, loader.fileLoading));
  let mode = $state("preview");
  // A link with a line points into the source; a Markdown file without one opens rendered.
  $effect(() => {
    void viewer.target;
    mode = line !== null ? "source" : "preview";
  });

  let bodyElement = $state<HTMLElement | null>(null);
  const ICON_BUTTON = "size-8 shrink-0 max-[899px]:size-11";

  function showInFiles(): void {
    const hostId = viewer.hostId;
    if (!hostId || !path) return;
    viewer.leave();
    onShowInFiles?.(hostId, path);
  }
</script>

{#snippet body(shown: string)}
  {#if viewer.gone}
    <div class="flex flex-col items-center gap-3 p-8 text-center" data-testid="file-viewer-gone">
      <FileWarningIcon class="text-muted-foreground size-5" aria-hidden="true" />
      <p class="text-muted-foreground text-sm">{copy.gone}</p>
    </div>
  {:else if loader.fileLoading}
    <div class="space-y-2 p-4" data-testid="file-viewer-loading" aria-busy="true">
      <span class="sr-only">{copy.loading}</span>
      {#each [72, 56, 64, 40, 60] as width (width)}<div class="bg-track h-3 rounded" style:width={`${width}%`}></div>{/each}
    </div>
  {:else if failed}
    <div class="m-4 flex flex-wrap items-center gap-3 rounded-md bg-[color-mix(in_oklab,var(--status-danger)_var(--status-soft),var(--background))] p-3" data-testid="file-viewer-failed">
      <p class="text-status-danger min-w-0 flex-1 text-sm">{copy.failed}</p>
      <Button variant="outline" size="sm" class="max-[899px]:h-11" onclick={viewer.retry} data-testid="file-viewer-retry">{copy.retry}</Button>
    </div>
  {:else if loader.preview && viewer.hostId}
    {#key `${viewer.hostId}:${loader.preview.path}:${line ?? ""}`}
      <FilePreviewPane
        preview={loader.preview}
        file={loader.file}
        loading={loader.fileLoading}
        mode={shown}
        hostId={viewer.hostId}
        {line}
        {t}
        onOpenFile={(next) => viewer.hostId && viewer.show(viewer.hostId, { file: next })}
      />
    {/key}
  {/if}
{/snippet}

<Dialog.Root bind:open={viewer.open} onOpenChange={(next) => { if (!next) viewer.closed(); }}>
  <Dialog.Portal>
    <Dialog.Overlay class={SCRIM} data-pdmux-popup-scrim="viewer" />
    <DialogPrimitive.Content
      class={VIEWER_CONTENT}
      data-testid="file-viewer"
      data-pdmux-popup="viewer"
      onOpenAutoFocus={(event) => {
        // The reading area, not the first button: arrows and Page Down scroll the file at once,
        // and no button wears a focus ring nobody asked for.
        event.preventDefault();
        bodyElement?.focus({ preventScroll: true });
      }}
      onCloseAutoFocus={(event) => {
        event.preventDefault();
        viewer.restoreFocus();
      }}
    >
      <Tabs.Root bind:value={mode} class="contents">
        <header class="border-line-soft flex min-h-11 shrink-0 items-center gap-2 border-b py-1.5 ps-3 pe-1.5" data-testid="file-viewer-head">
          <span class="flex size-4 shrink-0 items-center" aria-hidden="true">
            <FileIcon name={name} scheme={colourScheme.current === "dark" ? "dark" : "light"} />
          </span>
          <Dialog.Title class="min-w-0 shrink truncate text-sm font-semibold" title={path} data-testid="file-viewer-name">{name}</Dialog.Title>
          <!-- Cut at the START: the end of a directory is what tells two files of the same name apart. -->
          <span class="text-muted-foreground min-w-0 flex-1 truncate text-xs [direction:rtl] text-left" title={directory} data-testid="file-viewer-dir"><bdi>{directory}</bdi></span>
          {#if line !== null}
            <span class="bg-surface-recess text-muted-foreground shrink-0 rounded px-1.5 py-0.5 text-2xs" data-testid="file-viewer-line">{fmt(copy.line, { line })}</span>
          {/if}
          {#if markdown}
            <Tabs.List class="h-7 shrink-0 max-[899px]:h-11">
              <Tabs.Trigger value="preview" class="px-2 text-xs">{i18n.t.dash.files.preview.rendered}</Tabs.Trigger>
              <Tabs.Trigger value="source" class="px-2 text-xs">{i18n.t.dash.files.preview.source}</Tabs.Trigger>
            </Tabs.List>
          {/if}
          {#if onShowInFiles && !temp}
            <Button variant="ghost" size="icon" class={ICON_BUTTON} title={copy.openInFiles} aria-label={copy.openInFiles} onclick={showInFiles} data-testid="file-viewer-show-in-files">
              <FolderOpenIcon class="size-4" aria-hidden="true" />
            </Button>
          {/if}
          {#if copyFile}
            <FileCopyButton file={copyFile} url={filesApi.url(viewer.hostId ?? "", path, false, temp)} class={ICON_BUTTON} testid="file-viewer-copy" />
          {/if}
          {#if viewer.hostId && path}
            <Button variant="ghost" size="icon" class={ICON_BUTTON} href={filesApi.url(viewer.hostId, path, false, temp)} title={i18n.t.dash.files.downloadLabel} aria-label={i18n.t.dash.files.downloadLabel} data-testid="file-viewer-download">
              <DownloadIcon class="size-4" aria-hidden="true" />
            </Button>
          {/if}
          <Dialog.Close>
            {#snippet child({ props })}
              <Button variant="ghost" size="icon" class={ICON_BUTTON} title={copy.close} aria-label={copy.close} data-testid="file-viewer-close" {...props}>
                <XIcon class="size-4" aria-hidden="true" />
              </Button>
            {/snippet}
          </Dialog.Close>
        </header>
        <Dialog.Description class="sr-only">{copy.description}</Dialog.Description>
        <!-- The code view scrolls itself (that is what scrolling to a line moves), so the tab wrapper
             and the body hand it a definite height. -->
        <div bind:this={bodyElement} tabindex="-1" class={["pdmux min-h-0 flex-1 overflow-auto outline-none [&_.pdmux-blob]:px-3 [&_.pdmux-blob]:py-2", loader.image && !failed && !viewer.gone ? "flex items-center justify-center p-4" : ""]} data-testid="file-viewer-body">
          {#if markdown}
            <Tabs.Content value="preview" class="m-0 h-full">{@render body("preview")}</Tabs.Content>
            <Tabs.Content value="source" class="m-0 h-full">{@render body("source")}</Tabs.Content>
          {:else}
            {@render body("source")}
          {/if}
        </div>
      </Tabs.Root>
    </DialogPrimitive.Content>
  </Dialog.Portal>
</Dialog.Root>
