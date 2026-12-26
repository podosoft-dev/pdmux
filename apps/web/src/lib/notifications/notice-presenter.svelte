<script lang="ts">
  /**
   * The shell's presenter of personal notices (docs/NOTIFICATIONS.md). It draws nothing: it reads
   * the feed when the stream says it grew, shows what this device's settings allow (the desktop
   * app's OS notification, else the browser's) and closes what is over, opens a clicked notice's
   * session the way the home screen's waiting list does (its chat for a note that waits),
   * and keeps the desktop app icon's count equal to the rail's.
   */
  import { onMount, untrack } from "svelte";
  import { MediaQuery } from "svelte/reactivity";
  import { goto } from "$app/navigation";
  import { page } from "$app/state";
  import { SHELL_STACKED_QUERY, soloIndex, visibleSlots, type PersonalNotice, type PersonalNoticePage } from "@pdmux/core";
  import { api } from "#lib/api.js";
  import { getI18n } from "#lib/i18n/index.js";
  import { useHostRows } from "#lib/dashboard/host-rows.svelte.js";
  import { revealSession, sessionCell } from "#lib/dashboard/reveal-session.js";
  import { managedSessions } from "#lib/dashboard/session-manager.js";
  import { TERMINALS_PATH } from "#lib/dashboard/shell-paths.js";
  import { useShellState } from "#lib/dashboard/shell-state.svelte.js";
  import { targetOf } from "#lib/chat/model.js";
  import { noteToldHere, toldOf } from "#lib/chat/told.js";
  import { openChat } from "#lib/chat/open-chat.js";
  import type { ChatTarget } from "#lib/chat/types.js";
  import { noticeTarget, type KnownSession } from "./notice-decision";
  import { NoticePresenter } from "./notice-presenter";
  import { noticeSettingsFor } from "./notice-settings.svelte";
  import { closeNotice, desktopNotices, presentNotice } from "./notice-sink";

  /** `waiting`: the shell's one attention count (`needsYouCount`), which the rail shows too. */
  let { userId, waiting }: { userId: string; waiting: number } = $props();

  const i18n = getI18n();
  const shell = useShellState();
  const rows = useHostRows();
  const stacked = new MediaQuery(SHELL_STACKED_QUERY);
  const desktop = desktopNotices();
  // The shell is mounted per signed-in person; a different person reloads it.
  const settings = noticeSettingsFor(untrack(() => userId), desktop !== undefined);

  /** The sessions the shell lists, for a click to find its pane. */
  function known(): KnownSession[] {
    const views = rows().map((row) => row.view);
    const mirrors = new Set(views.filter((view) => view.origin?.kind === "server").map((view) => view.id));
    return managedSessions(views, "", "", shell.feed.now).map(({ hostId, slot }) => ({ hostId, slot, notesElsewhere: mirrors.has(hostId) }));
  }

  /** A preview, a notice or the thread of this window has told of it (the chat tells first; a note waits a minute). */
  function told(item: PersonalNotice): boolean {
    if (!item.session || !item.hostId) return false;
    const ledger = toldOf(shell.inbox);
    if (item.kind === "note.waiting") {
      const target = noticeTarget(item, known());
      return target.kind === "chat" && noteToldHere(shell.inbox, ledger, target.target);
    }
    // The answer or the ask of a connected chat, told in front of the person a moment ago.
    if (item.kind !== "session.waiting" && item.kind !== "session.finished") return false;
    return ledger.inApp({ hostId: item.hostId, sessionKey: item.session.key }, item.kind === "session.waiting" ? "ask" : "answer");
  }

  /** This window shows what the item is about: its session's pane, or the session's chat for a note that waits. */
  function onScreen(item: PersonalNotice): boolean {
    const target = noticeTarget(item, known());
    if (target.kind === "chat") return shell.chat.showing(target.target);
    // A note that waits on another server's session: its pane may be on screen, and shows no notes.
    if (item.kind === "note.waiting") return false;
    if (target.kind !== "session" || page.url.pathname !== TERMINALS_PATH) return false;
    if (stacked.current) {
      if (shell.view !== "terminal") return false;
      const cell = shell.layout.slots[soloIndex(shell.layout)];
      return cell ? sessionCell([cell], target.slot) === 0 : false;
    }
    return sessionCell(visibleSlots(shell.layout), target.slot) >= 0;
  }

  /**
   * A session's id is used again: a notice of a session that ended since names the ended one, which the
   * inbox knows while something of it is unseen.
   */
  function endedSince(target: ChatTarget, at: string): ChatTarget {
    const ended = [...shell.inbox.rows.values()].find(
      (row) => row.hostId === target.hostId && row.sessionKey === target.sessionKey && row.endedAt !== null && row.endedAt >= at,
    );
    return ended ? targetOf(ended) : target;
  }

  async function open(item: PersonalNotice): Promise<void> {
    const target = noticeTarget(item, known());
    if (target.kind === "session") await revealSession(shell, target.slot, stacked.current);
    else if (target.kind === "chat") openChat(shell.chat, endedSince(target.target, item.at), true);
    else await goto(target.path);
  }

  const presenter = new NoticePresenter({
    read: (after) => api.get<PersonalNoticePage>(after ? `/notifications?after=${encodeURIComponent(after)}` : "/notifications"),
    listen: (listener) => shell.feed.onNotificationsChanged(listener),
    settings: () => settings.value,
    locale: () => i18n.locale,
    inFront: () => document.visibilityState === "visible" && document.hasFocus(),
    onScreen,
    told,
    show: async (item, decision) => {
      if (item.kind === "session.waiting" && item.session && item.hostId) toldOf(shell.inbox).toldByNotification({ hostId: item.hostId, sessionKey: item.session.key });
      // A relayed approval names a page of the connected server; the desktop opens it in the browser.
      await presentNotice({ id: item.id, title: decision.title, body: decision.body, path: decision.path, ...(item.opens === "server" ? { server: true } : {}) }, () => void open(item));
    },
    close: closeNotice,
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
  $effect(() => {
    const count = waiting;
    void desktop?.badge(count).catch(() => undefined);
  });
</script>
