<script lang="ts">
  /**
   * The work claims on the home page (`docs/CLAIMS.md`): what sessions say they are working on,
   * by repository. A quiet section: the home page draws it only when the organization has a
   * claim, and nothing in it is counted in "waiting for you" or any badge.
   *
   * ⚠ ONE COLOUR, AND ONLY FOR AN OVERLAP. A claim is a signal, not a problem; the warning chip on
   * a row whose paths can be the same file as another session's is the one thing here somebody may
   * want to act on (talk to the other session). The stage is a plain word (`claimStageWord`).
   *
   * Administrators can release a row behind a confirm: the release is audited as forced, and the
   * session itself is not touched.
   */
  import { toast } from "svelte-sonner";
  import { Button } from "#lib/components/ui/button/index.js";
  import StatusChip from "#lib/components/status-chip.svelte";
  import { fmt, getI18n } from "#lib/i18n/index.js";
  import ConfirmDialog from "#lib/dashboard/components/confirm-dialog.svelte";
  import { agoWords } from "#lib/dashboard/disconnected.js";
  import { claimsApi } from "../api";
  import { CLAIM_ROWS, claimGroups, claimOverlapWords, claimOwnerWords, claimStageWord, visibleClaimGroups } from "../claims-model";
  import type { ClaimListItem } from "../types";
  import ClaimHint from "./claim-hint.svelte";

  let { claims, now, canManage, variant, onReleased }: { claims: ClaimListItem[]; now: number; canManage: boolean; variant: "card" | "rows"; onReleased: () => void } = $props();

  const i18n = getI18n();
  const copy = $derived(i18n.t.claims);
  const ago = $derived({ ago: i18n.t.overview.home.approvalAge, justNow: i18n.t.overview.terminals.justNow, days: i18n.t.shellNav.list.days, hours: i18n.t.pdmux.pane.activity.hours, minutes: i18n.t.pdmux.pane.activity.minutes });
  const phone = $derived(variant === "rows");

  let all = $state(false);
  const groups = $derived(claimGroups(claims));
  const shown = $derived(visibleClaimGroups(groups, CLAIM_ROWS, all));

  let releasing = $state<ClaimListItem | null>(null);
  let confirmOpen = $state(false);
  function askRelease(claim: ClaimListItem): void {
    releasing = claim;
    confirmOpen = true;
  }
  async function release(): Promise<boolean> {
    const claim = releasing;
    if (!claim) return true;
    try {
      await claimsApi.forceRelease(claim.id);
      onReleased();
      return true;
    } catch {
      toast.error(copy.releaseFailed);
      return false;
    }
  }

  const PAD = $derived(phone ? "px-4" : "px-2");
  const ROW = $derived(phone ? "min-h-14 py-2" : "min-h-9 py-1 pointer-coarse:min-h-11");
</script>

<!-- `minmax(0, 1fr)`: a long repository or session name truncates instead of widening the page. -->
<div class="grid grid-cols-[minmax(0,1fr)] gap-1" data-testid="home-claims-list">
  {#each shown.groups as group (group.repo.toLowerCase())}
    <section class="min-w-0" data-pdmux-claim-repo={group.repo}>
      <h3 class={["text-muted-foreground truncate pt-1 text-xs font-medium", PAD]} title={group.repo} data-testid="home-claims-repo">{group.repo}</h3>
      <ul>
        {#each group.claims as claim (claim.id)}
          {@const overlapWord = claimOverlapWords(claim, copy)}
          <!--
            A PC row is one line: who (the issue, the session, the overlap chip) on the left, the same
            columns on the right. A phone row is two: who and the release, then the chip and the rest,
            both starting where the issue does.
            ⚠ AN ISSUE KEY CAN BE 200 CHARACTERS (an owner of 39 and a repository of 100 make about 150).
            It is never cut: a key wider than its part takes a line of its own and folds inside it, and
            the session and the chip go on the next line. The session's name asks for 4rem only, so a
            short key keeps everything on one line and a long session name is cut, as before.
          -->
          <li class={["flex flex-wrap items-center gap-x-3 gap-y-0.5", PAD, ROW]} data-testid="home-claim" data-pdmux-claim={claim.id} data-pdmux-overlap={claim.overlaps.length > 0 ? "yes" : "no"}>
            <span class={["flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5", phone ? "basis-full" : "flex-[1_1_18rem]"]}>
              {#if claim.issue}<span class="text-ui max-w-full shrink-0 font-medium tabular-nums [overflow-wrap:anywhere]" data-testid="home-claim-issue">{claim.issue}</span>{/if}
              <span class={["max-w-max min-w-0 grow basis-16 truncate", claim.issue ? "text-muted-foreground text-xs" : "text-ui font-medium"]} title={claimOwnerWords(claim.owner, copy)} data-testid="home-claim-owner">{claimOwnerWords(claim.owner, copy)}</span>
              {#if overlapWord && !phone}{@render chip(claim, overlapWord)}{/if}
              {#if phone}{@render releaseButton(claim)}{/if}
            </span>
            <span class={["text-muted-foreground flex min-w-0 flex-wrap items-center gap-x-3 gap-y-0.5 text-xs", phone ? "basis-full" : "ml-auto justify-end"]}>
              {#if overlapWord && phone}{@render chip(claim, overlapWord)}{/if}
              {#if claim.branch}<span class="max-w-48 min-w-0 truncate font-mono" title={claim.branch} data-testid="home-claim-branch">{claim.branch}</span>{/if}
              <span class="shrink-0" data-testid="home-claim-stage">{claimStageWord(claim.stage, copy)}</span>
              {#if claim.paths.length === 0}
                <span class="shrink-0" data-testid="home-claim-paths">{copy.wholeRepo}</span>
              {:else}
                <ClaimHint label={copy.pathsTitle} testId="home-claim-paths">
                  {#snippet trigger()}<span class="underline decoration-dotted underline-offset-2 tabular-nums">{fmt(copy.paths, { n: claim.paths.length })}</span>{/snippet}
                  <p class="mb-1 font-medium">{copy.pathsTitle}</p>
                  <ul class="font-mono">
                    {#each claim.paths as path (path)}<li class="break-all">{path}</li>{/each}
                  </ul>
                </ClaimHint>
              {/if}
              <span class="shrink-0 tabular-nums" data-testid="home-claim-updated">{fmt(copy.updated, { age: agoWords(claim.updatedAt, now, ago) })}</span>
              {#if !phone}{@render releaseButton(claim)}{/if}
            </span>
          </li>
        {/each}
      </ul>
    </section>
  {/each}
  {#if shown.hidden > 0}
    <Button variant="ghost" class={["text-muted-foreground h-8 w-full justify-start font-normal pointer-coarse:h-11", phone ? "rounded-none px-4" : "px-2"]} onclick={() => (all = true)} data-testid="home-claims-show-all">{fmt(copy.showAll, { n: claims.length })}</Button>
  {/if}
</div>

{#snippet chip(claim: ClaimListItem, word: string)}
  <!-- The one colour in the section. It keeps "overlaps" whole; a long session name is cut, and the explanation has it in full. -->
  <ClaimHint label={word} testId="home-claim-overlap" class={phone ? "max-w-full min-w-0" : "max-w-[45%] min-w-24"}>
    {#snippet trigger()}<StatusChip kind="warning" class="max-w-full min-w-0 shrink"><span class="truncate">{word}</span></StatusChip>{/snippet}
    <p class="mb-1 font-medium">{copy.overlapTitle}</p>
    {#each claim.overlaps as overlap (overlap.claimId)}
      <p class="mt-1 [overflow-wrap:anywhere]">{fmt(copy.overlapWith, { session: overlap.owner.name, host: overlap.owner.hostLabel ?? "?" })}{overlap.issue ? ` (${overlap.issue})` : ""}</p>
      <ul class="font-mono">
        {#each overlap.pairs as pair, index (index)}<li class="break-all">{pair.mine} ↔ {pair.theirs}</li>{/each}
        {#if overlap.truncated}<li>{copy.overlapMorePairs}</li>{/if}
      </ul>
    {/each}
  </ClaimHint>
{/snippet}

{#snippet releaseButton(claim: ClaimListItem)}
  {#if canManage}
    <Button size="sm" variant="ghost" class="text-muted-foreground ml-auto h-7 shrink-0 px-2 pointer-coarse:h-11" aria-label={fmt(copy.releaseLabel, { session: claim.owner.name })} onclick={() => askRelease(claim)} data-testid="home-claim-release">{copy.release}</Button>
  {/if}
{/snippet}

{#if canManage}
  <ConfirmDialog
    bind:open={confirmOpen}
    title={copy.releaseTitle}
    warning={releasing ? fmt(copy.releaseWarning, { session: releasing.owner.name, repo: releasing.repo }) : ""}
    confirmLabel={copy.release}
    tone="default"
    testId="home-claim-release-confirm"
    onConfirm={release}
  />
{/if}
