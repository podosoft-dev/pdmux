<script lang="ts">
  import { onMount } from "svelte";
  import { toast } from "svelte-sonner";
  import { goto } from "$app/navigation";
  import { CONVERSATIONS_PATH } from "#lib/dashboard/shell-paths.js";
  import { getI18n } from "#lib/i18n/index.js";
  import { conversationsApi } from "./api";
  import type { Summary } from "./model";
  import { notice } from "./notices";

  const i18n = getI18n();
  onMount(() => {
    let previous = new Map<string, Summary>();
    let stopped = false;
    let pending = false;
    async function check(): Promise<void> {
      if (pending || document.hidden) return;
      pending = true;
      try {
        const { conversations } = await conversationsApi.list();
        if (stopped) return;
        for (const current of conversations) {
          const kind = notice(previous.get(current.id), current);
          if (!kind) continue;
          const copy = i18n.t.conversationNav;
          const url = `${CONVERSATIONS_PATH}?id=${encodeURIComponent(current.id)}`;
          toast(copy[kind], { id: current.id, action: { label: copy.open, onClick: () => void goto(url) } });
        }
        previous = new Map(conversations.map((row) => [row.id, row]));
      } catch {
        // A failed poll says nothing about whether the session is alive.
      } finally {
        pending = false;
      }
    }
    void check();
    document.addEventListener("visibilitychange", check);
    const timer = setInterval(check, 20_000);
    return () => {
      stopped = true;
      document.removeEventListener("visibilitychange", check);
      clearInterval(timer);
    };
  });
</script>
