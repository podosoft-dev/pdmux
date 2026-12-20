<script lang="ts">
  /**
   * The circled i in each place it is used: beside a label, beside the title of a dialog and of a sheet, at the edge
   * of a box that cuts what sticks out, in a part that scrolls, and as an item of a menu. The markup is the one `docs/COMPONENTS.md` §5 gives.
   */
  import InfoHint, { focusPastHint } from "../../src/lib/dashboard/components/info-hint.svelte";
  import InfoHintMenuRow from "../../src/lib/dashboard/components/info-hint-menu-row.svelte";
  import { Button } from "../../src/lib/components/ui/button/index.js";
  import { Input } from "../../src/lib/components/ui/input/index.js";
  import { Label } from "../../src/lib/components/ui/label/index.js";
  import * as Dialog from "../../src/lib/components/ui/dialog/index.js";
  import * as DropdownMenu from "../../src/lib/components/ui/dropdown-menu/index.js";
  import * as Sheet from "../../src/lib/components/ui/sheet/index.js";

  const part = new URLSearchParams(location.search).get("part") ?? "page";
  const NAME = new URLSearchParams(location.search).get("title") ?? "Rename the session";
  const TITLE = "The name everyone who opens this host sees. The programs in the session go on running.";
  const FIELD = "The program starts in this folder. A folder that is not there is made first.";
  const WAKE = ["Other sessions can then make this one work.", "Allow automated input first."];
  let open = $state(false);
  let done = $state<string[]>([]);
  let checked = $state(false);
  let finished = $state(true);
  let uploading = $state(true);
  window.addEventListener("upload-done", () => (uploading = false));
</script>

{#snippet fields()}
  <!-- Two fields side by side: the one with a hint starts where the one without does. -->
  <div class="grid grid-cols-2 gap-3">
    <div class="grid min-w-0 content-start gap-1.5" data-testid="with-hint">
      <div class="flex items-center gap-1"><Label for="folder">Folder</Label><span class="-my-3 inline-flex pointer-coarse:my-0"><InfoHint label="Folder" text={FIELD} descriptionId="folder-help" /></span></div>
      <Input id="folder" aria-describedby="folder-help" />
    </div>
    <div class="grid min-w-0 content-start gap-1.5" data-testid="without-hint">
      <div class="flex items-center gap-1 pointer-coarse:min-h-11"><Label for="branch">Branch</Label></div>
      <Input id="branch" />
    </div>
  </div>
{/snippet}

<main class="bg-background text-foreground min-h-dvh min-w-0 p-4" data-testid="part">
  {#if part === "page"}
    <div class="w-72 max-w-full space-y-3 overflow-hidden rounded-lg border p-3" data-testid="box">
      <div class="flex min-w-0 items-center gap-1"><h2 class="min-w-0 truncate text-sm font-medium">Session names of the hosts in this workspace</h2><InfoHint label="Session names" text={[TITLE, FIELD]} /></div>
      {@render fields()}
    </div>
  {:else if part === "scroll"}
    <!-- A part that scrolls and is not positioned, as the body of the settings window: what is absolute in it hangs from the page. -->
    <div class="h-40 overflow-y-auto border p-3" data-testid="box"><div class="h-[1600px]">More of the form.</div>{@render fields()}</div>
  {:else if part === "dialog"}
    <Button onclick={() => (open = true)} data-testid="open">Open</Button>
    <Dialog.Root bind:open>
      <Dialog.Content class="max-h-60 overflow-y-auto" onOpenAutoFocus={focusPastHint} data-testid="window">
        <Dialog.Header class="min-w-0">
          <div class="flex min-w-0 items-center gap-1 pe-8"><Dialog.Title class="min-w-0 truncate">{NAME}</Dialog.Title><span class="-my-3 inline-flex"><InfoHint label={NAME} text={TITLE} /></span></div>
          <Dialog.Description class="sr-only">{TITLE}</Dialog.Description>
        </Dialog.Header>
        {@render fields()}
        <div class="h-40 shrink-0">More of the form.</div>
        <Button onclick={() => done.push("save")} data-testid="save">Save</Button>
      </Dialog.Content>
    </Dialog.Root>
  {:else if part === "sheet"}
    <Button onclick={() => (open = true)} data-testid="open">Open</Button>
    <Sheet.Root bind:open>
      <Sheet.Content onOpenAutoFocus={focusPastHint} data-testid="window">
        <Sheet.Header>
          <div class="flex min-w-0 items-center gap-1 pe-8"><Sheet.Title class="min-w-0 truncate">{NAME}</Sheet.Title><span class="-my-3 inline-flex"><InfoHint label={NAME} text={TITLE} /></span></div>
          <Sheet.Description class="sr-only">{TITLE}</Sheet.Description>
        </Sheet.Header>
        <div class="px-4">{@render fields()}</div>
      </Sheet.Content>
    </Sheet.Root>
  {:else if part === "leaves"}
    <!-- Controls that go away while they have the focus: one by its own press, one when its upload ends. -->
    <Button onclick={() => (open = true)} data-testid="open">Open</Button>
    <Dialog.Root bind:open>
      <Dialog.Content onOpenAutoFocus={focusPastHint} data-testid="window">
        <Dialog.Header class="min-w-0">
          <div class="flex min-w-0 items-center gap-1 pe-8"><Dialog.Title class="min-w-0 truncate">Transfers</Dialog.Title><span class="-my-3 inline-flex"><InfoHint label="Transfers" text={FIELD} /></span></div>
          <Dialog.Description class="sr-only">{FIELD}</Dialog.Description>
        </Dialog.Header>
        <Button variant="outline" class="w-full" onclick={() => done.push("history")} data-testid="history">History</Button>
        {#if uploading}<Button variant="outline" onclick={() => done.push("pause")} data-testid="pause">Pause</Button>{/if}
        {#if finished}<Button variant="outline" onclick={() => (finished = false)} data-testid="clear">Clear finished</Button>{/if}
      </Dialog.Content>
    </Dialog.Root>
  {:else}
    <div class="flex justify-end">
      <DropdownMenu.Root>
        <DropdownMenu.Trigger>{#snippet child({ props })}<Button {...props} data-testid="open">Open</Button>{/snippet}</DropdownMenu.Trigger>
        <DropdownMenu.Content align="end" class="w-52" data-testid="window">
          <DropdownMenu.Item class="pointer-coarse:min-h-11" onSelect={() => done.push("rename")}>Rename</DropdownMenu.Item>
          <InfoHintMenuRow label="Wake it when a note arrives" text={WAKE}>
            {#snippet children(descriptionId)}
              <DropdownMenu.CheckboxItem class="pointer-coarse:min-h-11" bind:checked aria-describedby={descriptionId} data-testid="wake">Wake it when a note arrives</DropdownMenu.CheckboxItem>
            {/snippet}
          </InfoHintMenuRow>
          <DropdownMenu.Item class="pointer-coarse:min-h-11" variant="destructive" onSelect={() => done.push("end")} data-testid="end">End the session</DropdownMenu.Item>
          <DropdownMenu.Item class="pointer-coarse:min-h-11" onSelect={() => done.push("close")}>Close</DropdownMenu.Item>
        </DropdownMenu.Content>
      </DropdownMenu.Root>
    </div>
  {/if}
  <output data-testid="done">{done.join(" ")}</output>
</main>
