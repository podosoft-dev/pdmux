<script lang="ts">
  /**
   * What pdmux FOUND, drawn apart from what sessions SAID (`docs/CLAIMS.md` §9): two checkouts of one repository on
   * two hosts with the same file changed and not yet committed. Worded as found, never as somebody working on it.
   *
   * ⚠ QUIET ON PURPOSE. No colour, no chip, no count in the section's title or any menu, no notification: nothing
   * is blocked or asked because of it, and a person reads it when they look at the home page.
   *
   * The files line puts the count first, so a line cut on a narrow screen still says how many; the names the server
   * sent follow, cut after two lines, and how many it did not send sits beside them, outside the cut, so it stays in
   * view at 320px. `repo` and `files` are null for a reader that may not see Git
   * content: the folder name and the count alone still make a sentence.
   */
  import InfoHint from "#lib/dashboard/components/info-hint.svelte";
  import { fmt, getI18n } from "#lib/i18n/index.js";
  import { seenFilesRestWords, seenFilesWords, seenHostsWords } from "../claims-model";
  import type { SeenOverlapsView } from "../types";

  let { seen, variant }: { seen: SeenOverlapsView; variant: "card" | "rows" } = $props();

  const i18n = getI18n();
  const copy = $derived(i18n.t.claims);
  const phone = $derived(variant === "rows");
  const PAD = $derived(phone ? "px-4" : "px-2");
</script>

<!-- `minmax(0, 1fr)`: a long repository address or file list wraps or truncates instead of widening the page.
     The address wraps whole (`wrap-anywhere`): cut, a phone had no way to read the rest (no pointer, no tooltip). -->
<div class="grid grid-cols-[minmax(0,1fr)] gap-0.5 pt-1" data-testid="home-seen">
  <div class={["flex min-w-0 items-center gap-1", PAD]}>
    <h3 class="text-muted-foreground min-w-0 text-xs font-medium" data-testid="home-seen-title">{copy.seenTitle}</h3>
    <InfoHint label={copy.seenTitle} text={fmt(copy.seenNote, { minutes: Math.max(1, Math.round(seen.freshSec / 60)) })} />
  </div>
  <ul>
    {#each seen.overlaps as overlap (`${overlap.a.hostId}/${overlap.a.name}/${overlap.b.hostId}/${overlap.b.name}`)}
      {@const files = seenFilesWords(overlap, copy)}
      {@const rest = seenFilesRestWords(overlap, copy)}
      <li class={["flex min-w-0 flex-col gap-0.5", PAD, phone ? "py-2" : "py-1"]} data-testid="home-seen-row">
        <span class="text-ui font-medium wrap-anywhere" data-testid="home-seen-repo">{overlap.repo ?? overlap.a.name}</span>
        <span class="text-muted-foreground text-xs [overflow-wrap:anywhere]" data-testid="home-seen-hosts">{seenHostsWords(overlap, copy)}</span>
        <span class="text-muted-foreground flex min-w-0 items-end gap-1 text-xs" title={overlap.files ? overlap.files.join("\n") : files} data-testid="home-seen-files">
          <span class="line-clamp-2 min-w-0 [overflow-wrap:anywhere]">{files}</span>
          {#if rest}<span class="shrink-0 whitespace-nowrap" data-testid="home-seen-files-rest">{rest}</span>{/if}
        </span>
      </li>
    {/each}
  </ul>
  {#if seen.more}<p class={["text-muted-foreground pb-1 text-xs", PAD]} data-testid="home-seen-more">{copy.seenMore}</p>{/if}
</div>
