<script lang="ts">
  /**
   * The box of one session's chat in a column as tall as the window, as the chat view mounts it. The spec turns it to
   * another session (`turn`) and says that the fleet's report or the messages changed (`feed`).
   */
  import { untrack } from "svelte";
  import { api } from "../../src/lib/api";
  import { ChatPanel } from "../../src/lib/chat/chat-panel.svelte";
  import type { ChatSource } from "../../src/lib/chat/chat-source";
  import { ChatThread } from "../../src/lib/chat/chat-thread.svelte";
  import ChatComposer from "../../src/lib/chat/components/chat-composer.svelte";
  import type { ChatTarget } from "../../src/lib/chat/types";
  import type { HostView } from "../../src/lib/dashboard/types";
  import { NoteCounts } from "../../src/lib/notes/notes-counts.svelte";

  const HOST = "11111111-1111-4111-8111-111111111111";
  const session = (sessionKey: string, name: string): ChatTarget => ({ hostId: HOST, backend: "tmux", sessionKey, name, host: "build-01" });
  const query = new URLSearchParams(location.search);

  const listeners = new Set<() => void>();
  const listen = (listener: () => void): (() => void) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  };
  let hosts = $state.raw<HostView[]>([]);
  const feed = {
    get hosts() {
      return hosts;
    },
    now: Date.now(),
    onNotesChanged: listen,
    onConversationsChanged: listen,
    onChatSeen: () => () => {},
  };
  const notes = new NoteCounts();
  const source = { notes, chat: new ChatPanel(), feed, inbox: {} } as unknown as ChatSource;
  let sent = $state(0);
  let shown = $state("");

  let target = $state.raw(session("$3", "issues"));
  let thread = $state.raw(new ChatThread(session("$3", "issues")));
  $effect(() => {
    const one = thread;
    return untrack(() => {
      void one.refresh();
      return one.listen(feed);
    });
  });
  $effect(() => {
    thread.reported(hosts.find((host) => host.id === HOST)?.sessions);
  });

  async function read(): Promise<void> {
    hosts = await api.get<HostView[]>("/hosts");
  }
  void read();
  void notes.refresh();

  addEventListener("feed", () => {
    void read();
    void notes.refresh();
    for (const listener of listeners) listener();
  });
  addEventListener("turn", (event) => {
    const [key, name] = (event as CustomEvent<[string, string]>).detail;
    target = session(key, name);
    thread = new ChatThread(target);
  });
</script>

<div class="bg-background text-foreground flex h-dvh min-h-0 flex-col" data-testid="view" data-sent={sent} data-terminal={shown} data-session={target.name}>
  <div class="min-h-0 flex-1 overflow-y-auto px-3 py-2 text-sm">
    {#each thread.items as item (item.key)}
      <p class="truncate">{item.kind === "message" ? item.message.text : item.note.text}</p>
    {/each}
  </div>
  <ChatComposer {source} {thread} onSent={() => (sent += 1)} onTerminal={query.has("beside") ? undefined : (to) => (shown = to.sessionKey)} />
</div>
