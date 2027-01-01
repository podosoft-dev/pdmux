<script lang="ts">
  /**
   * Why the server's hosts are not listed, where the hosts are listed: the server ended the sign-in. Nothing
   * when the person signed out, never signed in, or is signed in. The button is the account menu's sign-in.
   */
  import { Button } from "#lib/components/ui/button/index.js";
  import { getI18n } from "#lib/i18n/index.js";
  import { useDesktopSession } from "./session.svelte.js";

  let { class: className = "" }: { class?: string } = $props();
  const i18n = getI18n();
  const session = useDesktopSession();
</script>

{#if session?.status.signInEnded}
  <div class={["border-line-soft bg-surface-recess flex shrink-0 flex-col items-start gap-1.5 rounded-md border px-2.5 py-2", className]} role="status" data-testid="desktop-sign-in-ended">
    <p class="text-muted-foreground text-xs">{i18n.t.desktop.signInEnded}</p>
    <Button size="sm" variant="outline" class="pointer-coarse:h-11" disabled={session.busy} onclick={() => void session.signIn()} data-testid="desktop-sign-in-again">{i18n.t.desktop.profile.signIn}</Button>
  </div>
{/if}
