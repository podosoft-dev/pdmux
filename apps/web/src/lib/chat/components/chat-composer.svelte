<script lang="ts">
  /** The box to answer in, the AI's question above it, and the line that says the session ended. */
  import type { Target } from "#lib/conversations/model.js";
  import type { ChatSource } from "../chat-source";
  import type { ChatThread } from "../chat-thread.svelte";
  import { chatKey } from "../model";
  import ComposerBox from "./composer-box.svelte";

  let { source, thread, onSent, onTerminal }: {
    source: ChatSource;
    thread: ChatThread;
    /** Something was sent and the thread was read again. */
    onSent?: (held: boolean) => void;
    /** Shows the session's terminal. Absent where it is beside this already. */
    onTerminal?: (target: Target) => void;
  } = $props();
</script>

<!-- Another session gets another box: nothing of one is ever shown for the next. -->
{#key chatKey(thread.target)}
  <ComposerBox {source} {thread} {onSent} {onTerminal} />
{/key}
