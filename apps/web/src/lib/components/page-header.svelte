<script lang="ts">
  // The one page header (docs/DESIGN.md "Page header"):
  //   [back] Title status ………… actions
  //   tabs, directly underneath
  // A top-level page has no back button. Put at most one filled (default
  // variant) button in `actions`: it is the page's main action.
  import ArrowLeftIcon from "@lucide/svelte/icons/arrow-left";
  import type { Snippet } from "svelte";
  import { Button } from "#lib/components/ui/button/index.js";
  import { cn } from "#lib/utils.js";

  let {
    title,
    description,
    back,
    status,
    actions,
    tabs,
    class: className,
  }: {
    title: string;
    description?: string;
    /** A link to the parent page; leave it out on a top-level page. */
    back?: { href: string; label: string };
    status?: Snippet;
    actions?: Snippet;
    tabs?: Snippet;
    class?: string;
  } = $props();
</script>

<header data-slot="page-header" class={cn("flex flex-col gap-3", className)}>
  <div class="flex min-h-9 flex-wrap items-center gap-x-3 gap-y-2 pointer-coarse:min-h-11">
    {#if back}
      <Button variant="ghost" href={back.href} class="text-ui -ml-2.5 pointer-coarse:h-11 pointer-coarse:min-w-11">
        <ArrowLeftIcon />{back.label}
      </Button>
      <span aria-hidden="true" class="bg-border h-4 w-px"></span>
    {/if}
    <!-- ⚠ The title is the one thing the header cannot lose. With no floor the block
         shrank to 0px beside actions that do not shrink, and a phone showed a page's chip
         and buttons with no title. Below 16rem the actions wrap onto their own line; the
         title still ends with an ellipsis when it alone is longer than the row. -->
    <div class="flex min-w-[min(100%,16rem)] flex-1 flex-col gap-0.5">
      <div class="flex min-w-0 items-center gap-2">
        <h1 class="truncate text-xl font-semibold">{title}</h1>
        {@render status?.()}
      </div>
      {#if description}
        <p class="text-muted-foreground text-ui">{description}</p>
      {/if}
    </div>
    {#if actions}
      <div class="flex max-w-full shrink-0 flex-wrap items-center gap-2">{@render actions()}</div>
    {/if}
  </div>
  {@render tabs?.()}
</header>
