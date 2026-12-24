<script lang="ts">
  import ConversationView from "../../src/lib/conversations/ConversationView.svelte";

  const query = new URLSearchParams(location.search);
  const compact = query.has("compact");
  const initial = query.has("target") ? { hostId: "box", backend: "tmux" as const, sessionKey: "$3" } : undefined;
  let opened = $state("");
</script>

<main class={["bg-background text-foreground flex h-dvh min-w-0 flex-col", compact && "max-w-[380px] border-e"]} data-terminal={opened}>
  <ConversationView {compact} {initial} initialId={query.get("id") ?? undefined} onTerminal={(target) => opened = target.sessionKey} />
</main>
