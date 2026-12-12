<script lang="ts">
  /** A session's row while it is renamed in place: the desktop list's and the phone sheet's. */
  import type { Component } from "svelte";
  import { getI18n } from "#lib/i18n/index.js";
  import type { ListedSession } from "../session-list.js";
  import type { SessionRowActions } from "./session-row-actions.svelte.js";

  let {
    session,
    actions,
    icon: Icon,
    class: className,
    noteClass,
    inputClass = "h-6 pointer-coarse:h-9",
  }: {
    session: ListedSession;
    actions: SessionRowActions;
    icon: Component<{ class?: string; "aria-hidden"?: "true" }>;
    class: string | (string | false | null | undefined)[];
    noteClass: string;
    inputClass?: string;
  } = $props();

  const i18n = getI18n();
  const copy = $derived(i18n.t.shellNav.list);
</script>

<form class={className} onsubmit={(event) => void actions.saveRename(event, session)} data-pdmux-session-rename={session.name}>
  <Icon class="text-muted-foreground size-3.5 shrink-0" aria-hidden="true" />
  <input
    class={["border-input bg-background focus-visible:ring-ring/50 min-w-0 flex-1 rounded-sm border px-1 text-ui outline-none focus-visible:ring-2", inputClass]}
    bind:value={actions.draft}
    maxlength={32}
    readonly={actions.renameBusy}
    autocomplete="off"
    autocapitalize="none"
    spellcheck={false}
    aria-label={i18n.t.sessionRename.name}
    aria-describedby="session-rename-note-{session.key}"
    aria-invalid={actions.renameError ? "true" : undefined}
    title={copy.renameHint}
    onkeydown={(event) => {
      if (event.key !== "Escape") return;
      // The list's or the sheet's own Escape (closing it) is not this one.
      event.stopPropagation();
      actions.cancelRename();
    }}
    onblur={() => {
      if (!actions.renameBusy) actions.cancelRename();
    }}
    {@attach (node: HTMLInputElement) => {
      node.focus();
      node.select();
    }}
    data-testid="session-list-rename-input"
  />
</form>
<p id="session-rename-note-{session.key}" class={[noteClass, actions.renameError ? "text-status-danger" : "sr-only"]} role={actions.renameError ? "alert" : undefined}>{actions.renameError || copy.renameHint}</p>
