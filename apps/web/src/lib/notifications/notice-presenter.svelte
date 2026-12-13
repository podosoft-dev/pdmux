<script lang="ts">
  /**
   * The shell's presenter of personal notices (docs/NOTIFICATIONS.md). It draws nothing: it reads
   * the feed when the stream says it grew, shows what this device's settings allow (the desktop
   * app's OS notification, else the browser's), opens a clicked notice's session the way the
   * home screen's waiting list does, and keeps the desktop app icon's count equal to the rail's.
   */
  import { onMount, untrack } from "svelte";
  import { MediaQuery } from "svelte/reactivity";
  import { goto } from "$app/navigation";
  import { page } from "$app/state";
  import { SHELL_STACK_MAX_WIDTH, soloIndex, visibleSlots, type PersonalNotice, type PersonalNoticePage } from "@pdmux/core";
  import { api } from "#lib/api.js";
  import { getI18n } from "#lib/i18n/index.js";
  import { useWorkflowApprovals } from "#lib/workflows/approvals.svelte.js";
  import { useHostRows } from "#lib/dashboard/host-rows.svelte.js";
  import { needsYouCount } from "#lib/dashboard/overview/overview-model.js";
  import { revealSession, sessionCell } from "#lib/dashboard/reveal-session.js";
  import { managedSessions } from "#lib/dashboard/session-manager.js";
  import { TERMINALS_PATH } from "#lib/dashboard/shell-paths.js";
  import { useShellState } from "#lib/dashboard/shell-state.svelte.js";
  import { noticeTarget } from "./notice-decision";
  import { NoticePresenter } from "./notice-presenter";
  import { noticeSettingsFor } from "./notice-settings.svelte";
  import { desktopNotices, presentNotice } from "./notice-sink";

  let { userId }: { userId: string } = $props();

  const i18n = getI18n();
  const shell = useShellState();
  const rows = useHostRows();
  const approvals = useWorkflowApprovals();
  const stacked = new MediaQuery(`max-width: ${SHELL_STACK_MAX_WIDTH - 1}px`);
  const desktop = desktopNotices();
  // The shell is mounted per signed-in person; a different person reloads it.
  const settings = noticeSettingsFor(untrack(() => userId), desktop !== undefined);

  /** The sessions the shell lists, for a click to find its pane. */
  function known(): { hostId: string; slot: ReturnType<typeof managedSessions>[number]["slot"] }[] {
    return managedSessions(rows().map((row) => row.view), "", "", shell.feed.now);
  }

  /** The item's session has a pane this window shows now. */
  function onScreen(item: PersonalNotice): boolean {
    if (page.url.pathname !== TERMINALS_PATH) return false;
    const target = noticeTarget(item, known());
    if (target.kind !== "session") return false;
    if (stacked.current) {
      if (shell.view !== "terminal") return false;
      const cell = shell.layout.slots[soloIndex(shell.layout)];
      return cell ? sessionCell([cell], target.slot) === 0 : false;
    }
    return sessionCell(visibleSlots(shell.layout), target.slot) >= 0;
  }

  async function open(item: PersonalNotice): Promise<void> {
    const target = noticeTarget(item, known());
    if (target.kind === "session") await revealSession(shell, target.slot, stacked.current);
    else await goto(target.path);
  }

  const presenter = new NoticePresenter({
    read: (after) => api.get<PersonalNoticePage>(after ? `/notifications?after=${encodeURIComponent(after)}` : "/notifications"),
    listen: (listener) => shell.feed.onNotificationsChanged(listener),
    settings: () => settings.value,
    locale: () => i18n.locale,
    inFront: () => document.visibilityState === "visible" && document.hasFocus(),
    onScreen,
    show: async (item, decision) => {
      await presentNotice({ id: item.id, title: decision.title, body: decision.body, path: decision.path }, () => void open(item));
    },
  });

  // A hidden page keeps its stream only while this device wants notifications.
  shell.feed.keepStreamWhileHidden = () => settings.value.enabled;

  onMount(() => {
    void presenter.start();
    // The desktop's click comes back here: the item this window handled, else its path.
    const stopOpen = desktop?.onOpen(({ id, path }) => {
      const item = presenter.item(id);
      if (item) void open(item);
      else void goto(path);
    });
    return () => {
      presenter.stop();
      stopOpen?.();
      shell.feed.keepStreamWhileHidden = () => false;
    };
  });

  /** The rail's attention count, on the desktop app's icon. */
  const waiting = $derived(needsYouCount(rows(), approvals?.items ?? [], shell.feed.now));
  $effect(() => {
    const count = waiting;
    void desktop?.badge(count).catch(() => undefined);
  });
</script>
