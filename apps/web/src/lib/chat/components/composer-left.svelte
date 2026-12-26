<script lang="ts">
  /** What was in the box as its session ended: to read and to copy. Nothing here can send it. */
  import { onDestroy } from "svelte";
  import CheckIcon from "@lucide/svelte/icons/check";
  import CopyIcon from "@lucide/svelte/icons/copy";
  import { writeClipboard } from "@pdmux/ui";
  import { toast } from "svelte-sonner";
  import { Button } from "#lib/components/ui/button/index.js";
  import { Textarea } from "#lib/components/ui/textarea/index.js";
  import { getI18n } from "#lib/i18n/index.js";

  let { text }: { text: string } = $props();

  const i18n = getI18n();
  const words = $derived(i18n.t.dash.tokens);
  const id = $props.id();
  /** How long the button says that it copied. */
  const COPIED_MS = 1500;
  let copied = $state(false);
  let timer: ReturnType<typeof setTimeout> | undefined;
  onDestroy(() => clearTimeout(timer));

  async function copy(): Promise<void> {
    if (!(await writeClipboard(text))) {
      toast.error(i18n.t.dash.files.copyFailed);
      return;
    }
    copied = true;
    clearTimeout(timer);
    timer = setTimeout(() => (copied = false), COPIED_MS);
  }
</script>

<div class="mx-auto w-full max-w-3xl shrink-0 px-3 pb-3" data-testid="chat-composer-left">
  <div class="border-input grid gap-1 rounded-2xl border p-2">
    <Textarea
      rows={Math.min(6, text.split("\n").length)}
      readonly
      class="max-h-[min(9rem,30dvh)] min-h-8 resize-none overflow-y-auto border-0 bg-transparent px-1.5 py-1 shadow-none pointer-coarse:text-base dark:bg-transparent"
      aria-labelledby={id}
      value={text}
    />
    <div class="flex items-center justify-between gap-2">
      <span {id} class="text-muted-foreground min-w-0 px-1.5 text-xs">{i18n.t.chatComposer.left}</span>
      <Button variant="outline" size="sm" class="shrink-0 gap-1.5 pointer-coarse:h-11" onclick={() => void copy()}>
        {#if copied}<CheckIcon aria-hidden="true" />{words.copied}{:else}<CopyIcon aria-hidden="true" />{words.copy}{/if}
      </Button>
    </div>
    <span class="sr-only" role="status">{copied ? words.copied : ""}</span>
  </div>
</div>
