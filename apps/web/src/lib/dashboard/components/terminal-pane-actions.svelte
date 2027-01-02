<script lang="ts">
  /** Product chrome for the operations exposed by `@pdmux/ui`'s terminal pane. */
  import { goto } from "$app/navigation";
  import { joinIsolated, sessionRun } from "@pdmux/core";
  import type { TerminalPaneActionContext } from "@pdmux/ui";
  import ReplaceIcon from "@lucide/svelte/icons/replace";
  import ChevronsUpDownIcon from "@lucide/svelte/icons/chevrons-up-down";
  import ScrollTextIcon from "@lucide/svelte/icons/scroll-text";
  import MaximizeIcon from "@lucide/svelte/icons/maximize-2";
  import MinimizeIcon from "@lucide/svelte/icons/minimize-2";
  import EllipsisIcon from "@lucide/svelte/icons/ellipsis";
  import ExternalLinkIcon from "@lucide/svelte/icons/external-link";
  import XIcon from "@lucide/svelte/icons/x";
  import ArrowLeftIcon from "@lucide/svelte/icons/arrow-left";
  import ArrowRightIcon from "@lucide/svelte/icons/arrow-right";
  import ArrowUpIcon from "@lucide/svelte/icons/arrow-up";
  import ArrowDownIcon from "@lucide/svelte/icons/arrow-down";
  import FocusIcon from "@lucide/svelte/icons/focus";
  import SquareIcon from "@lucide/svelte/icons/square";
  import PencilIcon from "@lucide/svelte/icons/pencil";
  import MessageSquareIcon from "@lucide/svelte/icons/message-square";
  import type { ChatSource } from "#lib/chat/chat-source.js";
  import { chatRef } from "#lib/chat/model.js";
  import { chatMark } from "#lib/chat/notice-model.js";
  import { chatButtonName } from "#lib/chat/notice-words.js";
  import ChatCount from "#lib/chat/components/chat-count.svelte";
  import TagsIcon from "@lucide/svelte/icons/tags";
  import WorkflowIcon from "@lucide/svelte/icons/workflow";
  import BellRingIcon from "@lucide/svelte/icons/bell-ring";
  import LockIcon from "@lucide/svelte/icons/lock";
  import HandIcon from "@lucide/svelte/icons/hand";
  import UnlockIcon from "@lucide/svelte/icons/lock-open";
  import FullscreenIcon from "@lucide/svelte/icons/fullscreen";
  import ImagePlusIcon from "@lucide/svelte/icons/image-plus";
  import { toast } from "svelte-sonner";
  import { terminalApi, errorCode } from "#lib/dashboard/api.js";
  import { automationState, automationText, inputHeld, reportedSession, type InputGates } from "#lib/dashboard/session-automation.js";
  import { Badge } from "#lib/components/ui/badge/index.js";
  import { Button } from "#lib/components/ui/button/index.js";
  import * as DropdownMenu from "#lib/components/ui/dropdown-menu/index.js";
  import * as Tooltip from "#lib/components/ui/tooltip/index.js";
  import { fmt, getI18n } from "#lib/i18n/index.js";
  import type { HostView } from "#lib/dashboard/types.js";
  import VmPowerMenu from "#lib/vm/vm-power-menu.svelte";
  import { isTeamEntry, sharingOf } from "#lib/team-shares/list-origin.js";
  import { registerPaneOutput } from "../pane-output.js";
  import { hostLive } from "../session-manager.js";
  import InfoHintMenuRow from "./info-hint-menu-row.svelte";
  import type { HintText } from "./info-hint.svelte";

  let {
    actions,
    source,
    compact = false,
    slim = false,
    host,
    canManage = false,
    now = Date.now(),
    standalone = false,
    gates = {},
    onEditPresentation,
    onRenameSession,
  }: {
    actions: TerminalPaneActionContext;
    source: Pick<ChatSource, "inbox" | "chat">;
    compact?: boolean;
    /**
     * The desktop slab's head: output, zoom and the menu only. Change target and scroll mode
     * move into the menu, which keeps every action the head had one press further away.
     */
    slim?: boolean;
    /** The pane's host — only consulted for its machine, when a provider manages one. */
    host?: HostView;
    canManage?: boolean;
    now?: number;
    standalone?: boolean;
    /** The server's switch and the organization's pause, as the page read them. */
    gates?: InputGates;
    onRenameSession?: (slot: TerminalPaneActionContext["slot"]) => void;
    onEditPresentation?: (slot: TerminalPaneActionContext["slot"]) => void;
  } = $props();

  const i18n = getI18n();
  // A session's row asks for this pane's output by slot (`pane-output.ts`): on a phone the output
  // is a menu item here, not a button a row could find.
  $effect(() => registerPaneOutput(actions.slot.id, actions.showOutput));
  let moreButton = $state<HTMLElement | null>(null);
  // ⚠ EVERY ITEM OF THE MENU IS `pointer-coarse:min-h-11`: the items are shadcn's (`ui/**`, not ours to edit), so the
  // class is given where this file writes each one. A finger gets 44px in the desktop head too; the head grows to 44px on touch to hold them.
  const buttonClass = $derived(compact ? "size-11" : "size-7 pointer-coarse:size-11");

  // Only a session pdmux can name — a native UUID or a tmux id — can be allowed.
  const nameable = $derived(!actions.unshared && Boolean(actions.slot.sessionId || actions.slot.tmuxId) && actions.slot.kind !== "shell");
  const reported = $derived(reportedSession(host, actions.slot));
  /** The session's chat, for a session with a stable id. */
  const chatTarget = $derived.by(() => {
    const ref = nameable ? chatRef(actions.slot) : null;
    return ref ? { ...ref, name: reported?.name ?? actions.slot.session ?? "", host: host?.label ?? null } : null;
  });
  const row = $derived(source.inbox.of(actions.slot));
  /** The same number the session's row shows. */
  const mark = $derived(chatMark(row));
  const chatName = $derived(chatButtonName(mark, row ? row.notes + row.answers : 0, i18n.t.chatNotice));

  const automation = $derived(reported?.automation);
  /** The switch's own value while the request runs; the next host read replaces it. */
  let pending = $state<boolean | null>(null);
  const allowed = $derived(pending ?? automation?.enabled ?? false);
  /**
   * ⚠ NOT "OFF": a session just opened is not in its host's report yet, so what it takes is not known here for some seconds.
   * One that is in the report without its switches is of an older server, where nobody allowed it: that is off, and can be changed.
   */
  const unread = $derived(reported === undefined);
  /**
   * Nothing goes into any session now: the server's switch is off, or the organization paused it. An on is drawn as a dash then
   * and not as a tick, which would say that it works. It can still be changed, for when the pause ends.
   */
  const held = $derived(inputHeld(host, gates));
  /** Why, in the circled i of the row. An on that only the organization's default gives is not enough for a workflow that picks by itself. */
  const allowHelp = $derived.by((): HintText | undefined => {
    const copy = i18n.t.pdmux.pane.automation;
    if (unread) return copy.unread;
    if (held) return copy.held[held];
    return allowed && automation?.enabledFrom === "organization" ? copy.byDefault : undefined;
  });
  /**
   * "Wake it when a note arrives". Not where this person cannot turn it on: a session of a team's share (the server asks
   * for the organization's own people), or a server too old to know it, which answers an allowed session without the field.
   */
  const wakeShown = $derived(!isTeamEntry(sharingOf(host ?? {})) && !(automation?.enabled && automation.wakeOnNotes === undefined));
  let wakePending = $state<boolean | null>(null);
  const wakes = $derived(allowed && (wakePending ?? automation?.wakeOnNotes ?? false));
  /** What waking means and, while the switch cannot be turned, why not. */
  const wakeHelp = $derived.by((): HintText => {
    const { wake, unread: notReported, held: why } = i18n.t.pdmux.pane.automation;
    if (unread) return [wake.what, notReported];
    if (!allowed) return [wake.what, wake.needs];
    return held ? [wake.what, why[held]] : wake.what;
  });
  const automationNow = $derived(automationState(automation));
  /** The run holding this session: its chip is on the head, and the menu opens it. */
  const holdingRun = $derived(sessionRun(automation?.lease));
  /** The status line when a run holds the session: the run's own sentence (dry-run form too), its label isolated for direction. */
  const runHeldLine = $derived(holdingRun ? fmt(holdingRun.dryRun ? i18n.t.pdmux.pane.runHeldDry : i18n.t.pdmux.pane.runHeld, { label: joinIsolated([holdingRun.label], "") }) : null);
  const automationLabel = $derived(automationText(automation, i18n.t.pdmux.pane.automation.state, i18n.t.pdmux.pane.automation.stopped, i18n.t.humanInput, i18n.t.pdmux.pane.automation.run));
  // ⚠ A run's chip in the head says who holds the session, so the lock beside it is not drawn: it took 52px of a
  // four-pane tablet head and with it the "+N" (2026-12-14). The menu and the head's name still say it is held.
  const showBadge = $derived(automationNow !== null && !(holdingRun !== null && automationNow === "leased"));
  /**
   * "Fit to this screen", on a phone. The desktop head draws it inside the pane's line (`@pdmux/ui`
   * fits it there); a phone has no pane head, so the header's slot for the pane's buttons holds it.
   * The icon only: the header has no room for the words, and the sizes are in its name.
   */
  const offer = $derived(actions.sizeOffer ?? null);
  const sizeOffer = $derived(compact ? offer : null);
  /**
   * The button's place, kept empty on a phone while a run holds the session and there is no button. The
   * header fits its line to the room it has at that moment, so a button that came after the first draw
   * folded a run's chip that had been drawn whole. The condition is the chip's own (`session-manager.ts`).
   */
  const sizePlace = $derived(compact && offer === null && holdingRun !== null && host !== undefined && hostLive(host));
  /**
   * A pane head too short for the control beside the name's floor, the chip and "+N" leaves it out;
   * the menu offers it then, as its first item.
   */
  const sizeInMenu = $derived(!compact && offer !== null && actions.sizeInHead === false);
  const sizeName = $derived(
    offer
      ? `${i18n.t.pdmux.pane.size.fit}. ${fmt(i18n.t.pdmux.pane.size.other, { size: `${offer.session.cols}×${offer.session.rows}`, own: `${offer.own.cols}×${offer.own.rows}` })}`
      : "",
  );

  async function setAllowed(next: boolean): Promise<void> {
    if (!host) return;
    pending = next;
    try {
      await terminalApi.setAutomation(host.id, next, actions.slot.sessionId, actions.slot.tmuxId);
    } catch (cause) {
      toast.error(i18n.t.pdmux.pane.automation.failed, { description: errorCode(cause) });
    } finally {
      pending = null;
    }
  }

  async function setWake(next: boolean): Promise<void> {
    if (!host) return;
    wakePending = next;
    try {
      await terminalApi.setWakeOnNotes(host.id, next, actions.slot.sessionId, actions.slot.tmuxId);
    } catch (cause) {
      toast.error(i18n.t.pdmux.pane.automation.wake.failed, { description: errorCode(cause) });
    } finally {
      wakePending = null;
    }
  }

  async function releaseLease(): Promise<void> {
    const leaseId = automation?.lease?.leaseId;
    if (!leaseId) return;
    try {
      await terminalApi.releaseLease(leaseId);
    } catch (cause) {
      toast.error(i18n.t.pdmux.pane.automation.failed, { description: errorCode(cause) });
    }
  }
</script>

<!-- Always there for a session with an id, with the number only when there is one. -->
{#snippet chatButton()}
  {#if chatTarget}
    <Tooltip.Root>
      <Tooltip.Trigger>
        {#snippet child({ props })}
          <Button
            {...props}
            variant="ghost"
            size="icon-sm"
            class={[buttonClass, "relative", compact ? "" : "w-auto min-w-7 gap-1 px-1.5 pointer-coarse:w-auto pointer-coarse:min-w-11 pointer-coarse:@max-[300px]:px-0", "aria-pressed:bg-[color-mix(in_srgb,currentColor_14%,transparent)]"]}
            aria-label={chatName}
            aria-pressed={source.chat.showing(chatTarget)}
            data-pdmux-chat
            onclick={() => chatTarget && source.chat.toggle(chatTarget)}
          >
            <MessageSquareIcon class="size-4" />
            <!-- On a narrow touch pane the number sits on the icon, so the name and "+N" keep their room. -->
            <ChatCount count={mark.count} waiting={mark.waiting} class={compact ? "absolute end-0 top-0.5" : "pointer-coarse:@max-[300px]:absolute pointer-coarse:@max-[300px]:end-0 pointer-coarse:@max-[300px]:top-0.5"} />
          </Button>
        {/snippet}
      </Tooltip.Trigger>
      <Tooltip.Content side="bottom">{chatName}</Tooltip.Content>
    </Tooltip.Root>
  {/if}
{/snippet}

<Tooltip.Provider delayDuration={300}>
  <!-- Outside the actions that show only under a pointer or on the focused pane: a message is
       noticed on every pane. -->
  {#if !compact}{@render chatButton()}{/if}
  <span class="pdmux-pane-acts" data-testid="pane-actions">
    {#if host?.vm}
      <VmPowerMenu host={{ ...host, vm: host.vm }} {canManage} {now} {buttonClass} />
    {/if}
    {#if showBadge}
      <!-- A status, not a control: an outlined badge, so it does not pass for one of the
           buttons beside it. ⚠ AN ICON AND WORDS, NEVER COLOUR ALONE — the tooltip and the
           accessible name carry the state, and the menu repeats it for touch.
           ⚠ NOT THE BOT GLYPH: the activity chip beside it already uses that for the CLI. -->
      <Tooltip.Root>
        <Tooltip.Trigger>
          {#snippet child({ props })}
            <Badge
              {...props}
              role="img"
              variant={automationNow === "intervened" ? "destructive" : "outline"}
              class="mx-0.5 px-1.5"
              aria-label={automationLabel}
              data-pdmux-automation={automationNow}
            >
              {#if automationNow === "intervened"}<HandIcon />{:else if automationNow === "leased"}<LockIcon />{:else}<WorkflowIcon />{/if}
            </Badge>
          {/snippet}
        </Tooltip.Trigger>
        <Tooltip.Content side="bottom">{automationLabel}</Tooltip.Content>
      </Tooltip.Root>
    {/if}
    {#if !standalone && !slim}
    <Tooltip.Root>
      <Tooltip.Trigger>
        {#snippet child({ props })}
          <Button
            {...props}
            variant="ghost"
            size="icon-sm"
            class={buttonClass}
            aria-label={i18n.t.pdmux.pane.retarget}
            data-pdmux-retarget
            onclick={(event: MouseEvent) => actions.retarget(event.currentTarget as HTMLElement)}
          >
            <ReplaceIcon class="size-4" />
          </Button>
        {/snippet}
      </Tooltip.Trigger>
      <Tooltip.Content side="bottom">{i18n.t.pdmux.pane.retarget}</Tooltip.Content>
    </Tooltip.Root>
    {/if}

    {#if !compact && !slim && actions.canScrollback}
      <Tooltip.Root>
        <Tooltip.Trigger>
          {#snippet child({ props })}
            <Button
              {...props}
              variant="ghost"
              size="icon-sm"
              class={buttonClass}
              aria-label={i18n.t.pdmux.pane.scrollback}
              aria-pressed={actions.scrollMode}
              data-pdmux-scrollback
              onclick={actions.toggleScrollback}
            >
              <ChevronsUpDownIcon class="size-4" />
            </Button>
          {/snippet}
        </Tooltip.Trigger>
        <Tooltip.Content side="bottom">{i18n.t.pdmux.pane.scrollback}</Tooltip.Content>
      </Tooltip.Root>
    {/if}

    <!-- On a phone the output is a menu item: the header's width goes to the session's name first
         (2026-12 review, a). -->
    {#if !compact && !actions.yielded && !actions.unshared}
    <Tooltip.Root>
      <Tooltip.Trigger>
        {#snippet child({ props })}
          <Button
            {...props}
            variant="ghost"
            size="icon-sm"
            class={buttonClass}
            aria-label={i18n.t.pdmux.pane.history}
            data-pdmux-yields
            data-pdmux-history
            onclick={actions.showOutput}
          >
            <ScrollTextIcon class="size-4" />
          </Button>
        {/snippet}
      </Tooltip.Trigger>
      <Tooltip.Content side="bottom">{i18n.t.pdmux.pane.history}</Tooltip.Content>
    </Tooltip.Root>
    {/if}

    {#if !compact && !standalone && !actions.yieldedLast}
      <Tooltip.Root>
        <Tooltip.Trigger>
          {#snippet child({ props })}
            <Button
              {...props}
              variant="ghost"
              size="icon-sm"
              class={buttonClass}
              aria-label={actions.zoomed ? i18n.t.pdmux.pane.zoomOut : i18n.t.pdmux.pane.zoomIn}
              data-pdmux-zoom
              data-pdmux-yields-last
              onclick={actions.toggleZoom}
            >
              {#if actions.zoomed}
                <MinimizeIcon class="size-4" />
              {:else}
                <MaximizeIcon class="size-4" />
              {/if}
            </Button>
          {/snippet}
        </Tooltip.Trigger>
        <Tooltip.Content side="bottom">
          {actions.zoomed ? i18n.t.pdmux.pane.zoomOut : i18n.t.pdmux.pane.zoomIn}
        </Tooltip.Content>
      </Tooltip.Root>
    {/if}

    {#if sizeOffer}
      <!-- Not the warning colour and not filled: nothing is wrong, and it is not the screen's main action. -->
      <Button
        variant="ghost"
        size="icon-sm"
        class="{buttonClass} text-muted-foreground"
        title={sizeName}
        aria-label={sizeName}
        data-pdmux-size-take
        data-testid="phone-size-take"
        onclick={() => actions.takeSize?.()}
      >
        <FullscreenIcon class="size-4" />
      </Button>
    {:else if sizePlace}
      <span class="{buttonClass} shrink-0" aria-hidden="true" data-testid="phone-size-place"></span>
    {/if}
    {#if compact}{@render chatButton()}{/if}
    {#if chatTarget || compact || !standalone || sizeInMenu || actions.addPicture || actions.viewport || actions.terminate || onEditPresentation || onRenameSession}
    <DropdownMenu.Root>
      <DropdownMenu.Trigger>
        {#snippet child({ props })}
          <Button
            {...props}
            bind:ref={moreButton}
            variant="ghost"
            size="icon-sm"
            class={buttonClass}
            title={i18n.t.pdmux.pane.more}
            aria-label={i18n.t.pdmux.pane.more}
            data-pdmux-pane-more
          >
            <EllipsisIcon class="size-4" />
          </Button>
        {/snippet}
      </DropdownMenu.Trigger>
      <!-- ⚠ CAPPED TO THE SPACE THERE IS: with the automation rows this menu is ~475px, more
           than a bottom pane has above it, and uncapped it ran off the top of the window. -->
      <DropdownMenu.Content align="end" class="w-52 max-h-(--bits-dropdown-menu-content-available-height)" data-testid="pane-actions-menu">
        {#if sizeInMenu}
          <!-- The same name as the head's button: the words, then both sizes. -->
          <DropdownMenu.Item class="pointer-coarse:min-h-11" onSelect={() => actions.takeSize?.()} title={sizeName} aria-label={sizeName} data-pdmux-size-take>
            <FullscreenIcon class="mr-2 size-4" />{i18n.t.pdmux.pane.size.fit}
          </DropdownMenu.Item>
          <DropdownMenu.Separator />
        {/if}
        {#if slim && !standalone}
          <!-- The picker opens where the head's button was: on the menu's own trigger. -->
          <DropdownMenu.Item class="pointer-coarse:min-h-11" onSelect={() => { if (moreButton) actions.retarget(moreButton); }} data-pdmux-retarget>
            <ReplaceIcon class="mr-2 size-4" />{i18n.t.pdmux.pane.retarget}
          </DropdownMenu.Item>
        {/if}
        <!-- On a phone the head is slim as well; there the entry stands lower, as it always did. -->
        {#if slim && !compact && actions.canScrollback}
          <DropdownMenu.CheckboxItem class="pointer-coarse:min-h-11" checked={actions.scrollMode} onCheckedChange={() => actions.toggleScrollback()} data-pdmux-scrollback>
            <ChevronsUpDownIcon class="mr-2 size-4" />{i18n.t.pdmux.pane.scrollback}
          </DropdownMenu.CheckboxItem>
        {/if}
        {#if (compact || actions.yielded) && !actions.unshared}
          <DropdownMenu.Item class="pointer-coarse:min-h-11" onSelect={actions.showOutput} data-pdmux-history>
            <ScrollTextIcon class="mr-2 size-4" />{i18n.t.pdmux.pane.history}
          </DropdownMenu.Item>
        {/if}
        {#if actions.yieldedLast && !standalone}
          <DropdownMenu.Item class="pointer-coarse:min-h-11" onSelect={actions.toggleZoom} data-pdmux-zoom>
            {#if actions.zoomed}<MinimizeIcon class="mr-2 size-4" />{:else}<MaximizeIcon class="mr-2 size-4" />{/if}{actions.zoomed ? i18n.t.pdmux.pane.zoomOut : i18n.t.pdmux.pane.zoomIn}
          </DropdownMenu.Item>
        {/if}
        {#if actions.addPicture}
          <!-- ⚠ STRAIGHT FROM THE PRESS: a browser opens the file picker only for something a person just did. -->
          <DropdownMenu.Item class="pointer-coarse:min-h-11" onSelect={() => actions.addPicture?.()} data-pdmux-add-picture>
            <ImagePlusIcon class="mr-2 size-4" />{i18n.t.pdmux.picture.add}
          </DropdownMenu.Item>
        {/if}
        {#if (slim && (!standalone || actions.canScrollback)) || actions.addPicture || actions.yielded || actions.yieldedLast}
          <DropdownMenu.Separator />
        {/if}
        {#if chatTarget}
          <DropdownMenu.Item class="pointer-coarse:min-h-11" onSelect={() => chatTarget && source.chat.show(chatTarget)} data-testid="pane-menu-chat" data-pdmux-chat-unread={mark.count}>
            <MessageSquareIcon class="mr-2 size-4" aria-hidden="true" />{i18n.t.chatNotice.chat}
            <ChatCount count={mark.count} waiting={mark.waiting} class="ms-auto" />
            {#if mark.count > 0}<span class="sr-only">{chatName}</span>{/if}
          </DropdownMenu.Item>
        {/if}
        {#if onRenameSession && !actions.unshared && (actions.slot.sessionId || actions.slot.tmuxId) && actions.slot.kind !== "shell"}
          <DropdownMenu.Item class="pointer-coarse:min-h-11" onSelect={() => onRenameSession?.(actions.slot)} data-pdmux-rename-session>
            <PencilIcon class="mr-2 size-4" />{i18n.t.sessionRename.title}
          </DropdownMenu.Item>
        {/if}
        {#if onEditPresentation}
          <DropdownMenu.Item class="pointer-coarse:min-h-11" onSelect={() => onEditPresentation?.(actions.slot)} data-pdmux-edit-presentation>
            <TagsIcon class="mr-2 size-4" />{i18n.t.terminalPresentation.title}
          </DropdownMenu.Item>
        {/if}
        {#if nameable && host}
          {#if automationNow}
            <DropdownMenu.Label class="text-xs font-normal break-words whitespace-normal text-muted-foreground" data-pdmux-automation-note>
              {automationNow === "leased" && runHeldLine ? runHeldLine : automationLabel}
            </DropdownMenu.Label>
          {/if}
          <InfoHintMenuRow label={i18n.t.pdmux.pane.automation.allow} text={allowHelp}>
            {#snippet children(descriptionId)}
              <DropdownMenu.CheckboxItem class="pointer-coarse:min-h-11"
                checked={allowed && !held}
                indeterminate={unread || (allowed && held !== null)}
                disabled={unread || pending !== null}
                onCheckedChange={() => void setAllowed(!allowed)}
                aria-describedby={descriptionId}
                data-pdmux-automation-switch
              >
                <WorkflowIcon class="mr-2 size-4" />{i18n.t.pdmux.pane.automation.allow}
              </DropdownMenu.CheckboxItem>
            {/snippet}
          </InfoHintMenuRow>
          {#if wakeShown}
            <InfoHintMenuRow label={i18n.t.pdmux.pane.automation.wake.allow} text={wakeHelp}>
              {#snippet children(descriptionId)}
                <DropdownMenu.CheckboxItem class="pointer-coarse:min-h-11"
                  checked={wakes && !held}
                  indeterminate={unread || (wakes && held !== null)}
                  disabled={!allowed || pending !== null || wakePending !== null}
                  onCheckedChange={() => void setWake(!wakes)}
                  aria-describedby={descriptionId}
                  data-pdmux-wake-switch
                >
                  <BellRingIcon class="mr-2 size-4" />{i18n.t.pdmux.pane.automation.wake.allow}
                </DropdownMenu.CheckboxItem>
              {/snippet}
            </InfoHintMenuRow>
          {/if}
          {#if holdingRun}
            <DropdownMenu.Item class="pointer-coarse:min-h-11" onSelect={() => void goto(`/workflows/runs/${encodeURIComponent(holdingRun.runId)}`)} data-pdmux-open-run>
              <WorkflowIcon class="mr-2 size-4" />{i18n.t.pdmux.pane.openRun}
            </DropdownMenu.Item>
          {/if}
          {#if automation?.lease}
            <DropdownMenu.Item class="pointer-coarse:min-h-11" onSelect={() => void releaseLease()} data-pdmux-automation-release>
              <UnlockIcon class="mr-2 size-4" />{i18n.t.pdmux.pane.automation.release}
            </DropdownMenu.Item>
          {/if}
        {/if}
        {#if onEditPresentation || (nameable && host)}
          <DropdownMenu.Separator />
        {/if}
        {#if actions.viewport}
          <DropdownMenu.Item class="pointer-coarse:min-h-11" onSelect={() => actions.followCursor?.()} data-pdmux-follow>
            <FocusIcon class="mr-2 size-4" />{i18n.t.pdmux.pane.followCursor}
          </DropdownMenu.Item>
          <DropdownMenu.Item class="pointer-coarse:min-h-11" onSelect={() => actions.pan?.(-10, 0)} data-pdmux-pan-left>
            <ArrowLeftIcon class="mr-2 size-4" />{i18n.t.pdmux.pane.panLeft}
          </DropdownMenu.Item>
          <DropdownMenu.Item class="pointer-coarse:min-h-11" onSelect={() => actions.pan?.(10, 0)} data-pdmux-pan-right>
            <ArrowRightIcon class="mr-2 size-4" />{i18n.t.pdmux.pane.panRight}
          </DropdownMenu.Item>
          <DropdownMenu.Item class="pointer-coarse:min-h-11" onSelect={() => actions.pan?.(0, -5)} data-pdmux-pan-up>
            <ArrowUpIcon class="mr-2 size-4" />{i18n.t.pdmux.pane.panUp}
          </DropdownMenu.Item>
          <DropdownMenu.Item class="pointer-coarse:min-h-11" onSelect={() => actions.pan?.(0, 5)} data-pdmux-pan-down>
            <ArrowDownIcon class="mr-2 size-4" />{i18n.t.pdmux.pane.panDown}
          </DropdownMenu.Item>
          <DropdownMenu.Separator />
        {/if}
        {#if compact && actions.canScrollback}
          <DropdownMenu.Item class="pointer-coarse:min-h-11" onSelect={actions.toggleScrollback} data-pdmux-scrollback-menu>
            <ChevronsUpDownIcon class="mr-2 size-4" />
            {i18n.t.pdmux.pane.scrollback}
          </DropdownMenu.Item>
        {/if}
        {#if !standalone && !actions.unshared}
        <DropdownMenu.Item class="pointer-coarse:min-h-11" onSelect={actions.detach} data-pdmux-detach>
          <ExternalLinkIcon class="mr-2 size-4" />
          {i18n.t.pdmux.pane.detach}
        </DropdownMenu.Item>
        <DropdownMenu.Separator />
        {/if}
        {#if actions.terminate}
          <DropdownMenu.Item class="pointer-coarse:min-h-11" variant="destructive" onSelect={actions.terminate} data-pdmux-terminate>
            <SquareIcon class="mr-2 size-4" />{i18n.t.pdmux.pane.terminate}
          </DropdownMenu.Item>
        {/if}
        {#if !standalone}
        <DropdownMenu.Item class="pointer-coarse:min-h-11" variant="destructive" onSelect={actions.close} data-pdmux-close>
          <XIcon class="mr-2 size-4" />
          {i18n.t.pdmux.pane.close}
        </DropdownMenu.Item>
        {/if}
      </DropdownMenu.Content>
    </DropdownMenu.Root>
    {/if}
  </span>
</Tooltip.Provider>
