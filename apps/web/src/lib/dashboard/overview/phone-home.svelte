<script lang="ts">
  /**
   * The phone's home (2026-12 redesign): the PC home's lists as rows, in the same order — what is
   * waiting for the person (with an approval's answers inline), what is working, what finished,
   * what is idle (folded into one line: it asks nothing), then the hosts that want looking at.
   *
   * "Waiting for you" is `needsYou()`'s list, the one the tab badge counts (`needsYouCount`), so
   * the badge and this group never disagree. Hosts are not in it (2026-12 review, e): a quiet
   * section of their own, a muted count and only the hosts with something wrong.
   *
   * The header holds what the rail's foot holds on a PC: the approvals inbox (with workflows on),
   * the language and the account menu, whose items include the settings.
   */
  import type { Snippet } from "svelte";
  import ChevronRightIcon from "@lucide/svelte/icons/chevron-right";
  import type { TerminalSlot } from "@pdmux/core";
  import LanguageSwitch from "../components/shell-language-switch.svelte";
  import { Button } from "#lib/components/ui/button/index.js";
  import type { DesktopStatusView } from "#lib/desktop.js";
  import { fmt, getI18n } from "#lib/i18n/index.js";
  import ApprovalInbox from "#lib/workflows/components/approval-inbox.svelte";
  import type { SessionUser } from "../../../app.d.ts";
  import SignInNotice from "#lib/desktop/sign-in-notice.svelte";
  import ShellUserMenu from "../components/shell-user-menu.svelte";
  import type { ShellHostRow } from "../host-rows.svelte";
  import AttentionCount from "../components/attention-count.svelte";
  import HomeHosts from "./home-hosts.svelte";
  import HomeSessions from "./home-sessions.svelte";
  import HomeClaims from "#lib/claims/components/home-claims.svelte";
  import HomeSeen from "#lib/claims/components/home-seen.svelte";
  import { NO_SEEN, type ClaimListItem, type SeenOverlapsView } from "#lib/claims/types.js";
  import type { HostIssue, NeedsYouItem, SessionGroups } from "./overview-model";

  let {
    items,
    groups,
    rows,
    issues,
    now,
    user,
    canManage,
    desktopStatus,
    workflows,
    hostsRead,
    claims,
    seen = NO_SEEN,
    onClaimsReleased,
    needsBody,
    onOpenSession,
    onOpenTerminals,
  }: {
    items: NeedsYouItem[];
    groups: SessionGroups;
    rows: readonly ShellHostRow[];
    issues: HostIssue[];
    now: number;
    user: SessionUser;
    canManage: boolean;
    desktopStatus?: DesktopStatusView;
    workflows: boolean;
    hostsRead: boolean;
    /** The organization's work claims: a quiet section, drawn only when there is one. */
    claims: ClaimListItem[];
    /** What pdmux found in the hosts' Git reports, apart from the claims; drawn in the same section. */
    seen?: SeenOverlapsView;
    onClaimsReleased: () => void;
    /** The waiting list with its loading, error and empty looks, drawn by the home page. */
    needsBody: Snippet<["cards" | "rows"]>;
    onOpenSession: (slot: TerminalSlot) => void;
    onOpenTerminals: () => void;
  } = $props();

  const i18n = getI18n();
  const copy = $derived(i18n.t.overview.home);
  const online = $derived(rows.filter((row) => row.host.state === "online").length);
  const LABEL = "text-muted-foreground flex items-center gap-2 px-4 pt-3 pb-1 text-xs";
</script>

<div class="flex min-h-0 flex-col overflow-y-auto pb-2" data-testid="phone-home" data-pdmux-region="page">
  <!-- The phone's page head: the tab's own word, and the person's controls at its end. Every
       control is a 44px target (the managed switches are 36px, so the row sizes them). -->
  <header class="border-line-soft flex h-12 shrink-0 items-center gap-0.5 border-b ps-4 pe-1 [&_button]:size-11" data-testid="phone-home-head">
    <h1 class="min-w-0 flex-1 truncate text-base font-semibold" data-testid="overview-title">{i18n.t.shellNav.rail.home}</h1>
    {#if workflows}<ApprovalInbox />{/if}
    <LanguageSwitch />
    <ShellUserMenu {user} {canManage} {desktopStatus} variant="head" />
  </header>

  <section class="border-line-soft border-b" data-pdmux-home-group="needs" data-testid="phone-home-needs">
    <h2 class={LABEL} data-pdmux-home-group-label="needs">
      {copy.needsTitle}
      {#if items.length}<AttentionCount count={items.length} aria-label={fmt(i18n.t.overview.needs.count, { n: items.length })} data-testid="overview-needs-count" />{/if}
    </h2>
    <div class="pb-1">{@render needsBody("rows")}</div>
  </section>

  <HomeSessions {groups} variant="rows" {onOpenSession} {onOpenTerminals} />

  {#if claims.length > 0 || seen.overlaps.length > 0}
    <section class="border-line-soft border-b" data-pdmux-home-group="claims" data-testid="phone-home-claims">
      <h2 class={LABEL} data-pdmux-home-group-label="claims">
        {i18n.t.claims.title}
        {#if claims.length > 0}<span class="tabular-nums" data-testid="phone-home-claims-count">{fmt(i18n.t.claims.count, { n: claims.length })}</span>{/if}
      </h2>
      <div class="pb-1">
        {#if claims.length > 0}<HomeClaims {claims} {now} {canManage} variant="rows" onReleased={onClaimsReleased} />{/if}
        {#if seen.overlaps.length > 0}<HomeSeen {seen} variant="rows" />{/if}
      </div>
    </section>
  {/if}

  <section data-pdmux-home-group="hosts" data-testid="phone-home-hosts">
    <h2 class={LABEL} data-pdmux-home-group-label="hosts">
      {copy.hosts}
      <span class="tabular-nums" data-testid="phone-home-hosts-count">{fmt(copy.hostsSummary, { online, total: rows.length })}</span>
    </h2>
    <SignInNotice class="mx-4 mb-1" />
    {#if issues.length}
      <HomeHosts {rows} {issues} {now} variant="rows" />
    {/if}
    {#if hostsRead}
      <Button href="/hosts" variant="ghost" class="text-muted-foreground h-11 w-full justify-between rounded-none px-4 font-normal">
        {copy.viewHosts}<ChevronRightIcon class="size-4" aria-hidden="true" />
      </Button>
    {/if}
  </section>
</div>
