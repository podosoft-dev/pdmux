<script lang="ts">
  /** One session's notes and AI chats in one order, and the box to answer in. The panel and the list page both show it. */
  import type { Snippet } from "svelte";
  import type { Target } from "#lib/conversations/model.js";
  import type { ChatSource } from "../chat-source";
  import { chatKey } from "../model";
  import type { ChatTarget } from "../types";
  import ChatSession from "./chat-session.svelte";

  let { source, target, head = true, lead, actions, filterEnd, onTerminal }: {
    source: ChatSource;
    target: ChatTarget;
    /** The row with the session's name and menu. A phone's sheet has none: the header above it names the session. */
    head?: boolean;
    /** Before the name: a way back, where there is one. */
    lead?: Snippet;
    /** After the menu: the frame's own buttons. */
    actions?: Snippet;
    /** At the end of the filter row, where there is no head to put them in. */
    filterEnd?: Snippet;
    /** Shows the session's terminal. Absent where it is beside this already. */
    onTerminal?: (target: Target) => void;
  } = $props();

  // A string, so a new object for the same session starts nothing again. A tmux id given again is another session.
  const key = $derived(`${chatKey(target)} ${target.life ?? source.chat.life(target)}`);
</script>

<div class="flex h-full min-h-0 min-w-0 flex-1 flex-col" data-testid="chat-view" data-session={target.sessionKey}>
  <!-- Another session is another thread: its place, filter and late answers belong to it alone. -->
  <!-- So is the same session to another person: the box is that person's. -->
  {#key source.chat}
    {#key key}
      <ChatSession {source} {target} {head} {lead} {actions} {filterEnd} {onTerminal} />
    {/key}
  {/key}
</div>
