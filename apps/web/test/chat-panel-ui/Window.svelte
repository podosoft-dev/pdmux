<script lang="ts">
  /** The terminal window's real page, for a session of the fixture's host, with its chat opened as a pane's button opens it. */
  import { ChatPanel } from "../../src/lib/chat/chat-panel.svelte";
  import TerminalWindow from "../../src/routes/terminal/+page.svelte";
  import type { LayoutSet } from "../../src/lib/dashboard/types";
  /** `set`: whose layouts the desktop app shows, as the page's load answers it. A server names none. */
  const query = new URLSearchParams(location.search);
  // The window's own panel is the page's: the first pane to be followed hands it over, for the spec to open.
  let panel: ChatPanel | null = null;
  const follow = ChatPanel.prototype.follow;
  ChatPanel.prototype.follow = function (this: ChatPanel, target) {
    panel = this;
    follow.call(this, target);
  };
  addEventListener("open-chat", () => panel?.openHere());
  const data = { hostId: "11111111-1111-4111-8111-111111111111", kind: "attach" as const, session: "checkout-api", hostLabel: "build-01", host: null, tmuxId: "$3", layoutSet: (query.get("set") ?? undefined) as LayoutSet | undefined };
</script>

<TerminalWindow {data} />
