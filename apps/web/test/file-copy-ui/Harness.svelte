<script lang="ts">
  import { onDestroy, onMount } from "svelte";
  import { Toaster } from "../../src/lib/components/ui/sonner/index.js";
  import FilesDock from "../../src/lib/dashboard/components/files-dock.svelte";
  import FileViewer from "../../src/lib/dashboard/components/file-viewer.svelte";
  import { FilesDock as FilesState } from "../../src/lib/dashboard/files-dock.svelte";
  import { FileViewerState } from "../../src/lib/dashboard/file-links.svelte";
  import { LISTING } from "./fixtures";
  import type { HostView } from "../../src/lib/dashboard/types";

  // `?panel=dock|viewer`, `?file=<name>`, `?w=<dock px>`, `?dark`, `?lang=ko`.
  const query = new URLSearchParams(location.search);
  if (query.has("dark")) document.documentElement.classList.add("dark");
  const hostId = "11111111-1111-4111-8111-111111111111";
  const hosts = [{ id: hostId, label: "Test host", capabilities: ["files", "files-transfer-v1"] }] as HostView[];
  const panel = query.get("panel") ?? "dock";
  const file = query.get("file") ?? "notes.md";
  const files = new FilesState();
  files.hostId = hostId;
  files.path = "";
  files.dir = LISTING;
  const viewer = new FileViewerState();
  onMount(() => {
    (window as unknown as { __files: FilesState }).__files = files;
    if (panel === "viewer") viewer.show(hostId, { file, ...(query.has("temp") ? { temp: true } : {}) });
    else files.select(file, "single");
  });
  onDestroy(() => files.transfers.dispose());
</script>
<Toaster />
{#if panel === "viewer"}
  <main class="pdmux h-screen" data-testid="harness"><FileViewer {viewer} onShowInFiles={() => {}} /></main>
{:else}
  <main class="pdmux h-screen min-w-0" style:width={`${Number(query.get("w") ?? 440)}px`} data-testid="harness">
    <div class="flex h-full min-h-0">
      <FilesDock {files} {hosts} onHostChange={() => {}} onOpenDir={() => {}} onNavigate={() => {}} />
    </div>
  </main>
{/if}
