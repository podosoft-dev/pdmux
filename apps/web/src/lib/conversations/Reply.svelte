<script lang="ts">
  import { onMount } from "svelte";

  let { text }: { text: string } = $props();
  let render = $state<typeof import("./markdown").renderReply>();
  onMount(() => {
    void import("./markdown").then((module) => render = module.renderReply).catch(() => undefined);
  });
  const html = $derived.by(() => {
    try {
      return render?.(text);
    } catch {
      return undefined;
    }
  });
</script>

{#if html}
  <div class="reply min-w-0 wrap-anywhere">{@html html}</div>
{:else}
  <p class="whitespace-pre-wrap wrap-anywhere">{text}</p>
{/if}

<style>
  .reply :global(* + *) { margin-block-start: .5em; }
  .reply :global(ul) { list-style: disc; padding-inline-start: 1.5em; }
  .reply :global(ol) { list-style: decimal; padding-inline-start: 1.5em; }
  .reply :global(pre), .reply :global(table) { display: block; max-width: 100%; overflow-x: auto; }
  .reply :global(code), .reply :global(pre) { background: var(--muted); border-radius: var(--radius-sm); padding: .1em .3em; font-size: .95em; }
  .reply :global(pre) { padding: .75em; }
  .reply :global(th), .reply :global(td) { padding: .25em .5em; border: 1px solid var(--border); }
  .reply :global(blockquote) { padding-inline-start: .75em; border-inline-start: 2px solid var(--border); }
  .reply :global(:is(h1,h2,h3,h4,h5,h6)) { font-weight: 600; }
</style>
