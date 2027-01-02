<script lang="ts">
  /** A pane of a computer that is shared in no workspace, as the terminals page draws it. */
  import { defaultLayout } from "@pdmux/core";
  import { TerminalGrid, type TerminalPaneActionContext } from "@pdmux/ui";
  import TerminalPaneActions from "../../src/lib/dashboard/components/terminal-pane-actions.svelte";
  import { uiTranslate } from "../../src/lib/dashboard/ui-i18n";
  import VmPaneVeil from "../../src/lib/vm/vm-pane-veil.svelte";
  import { getI18n } from "../../src/lib/i18n/index";

  const i18n = getI18n();
  const key = "host:3b0f1f5e-0000-4000-8000-000000000001:3b0f1f5e-0000-4000-8000-000000000002";
  const layout = { ...defaultLayout(), slots: [{ id: "s1", hostId: key, kind: "attach" as const, session: "checkout-api", backend: "tmux" as const, tmuxId: "$3" }] };
  const hosts = [{ id: key, name: i18n.t.pdmux.pane.unsharedHost, online: false, elsewhere: true, unshared: true }];
  const source = { inbox: { of: () => null }, chat: { showing: () => false, toggle: () => undefined, show: () => undefined } } as never;
  /** A terminal that would be opened is counted, and never drawn. */
  const createSurface = (): Promise<never> => {
    const counted = window as unknown as { surfaces?: number };
    counted.surfaces = (counted.surfaces ?? 0) + 1;
    return new Promise<never>(() => undefined);
  };
</script>

{#snippet paneActions(actions: TerminalPaneActionContext)}
  <TerminalPaneActions {actions} {source} slim />
{/snippet}
{#snippet paneVeil()}
  <VmPaneVeil host={undefined} elsewhere unshared canManage now={0} />
{/snippet}

<div class="pdmux flex h-dvh flex-col" data-testid="unshared-pane">
  <TerminalGrid {layout} {hosts} {createSurface} {paneActions} {paneVeil} adapter={{} as never} t={uiTranslate(i18n.t)} sweepMs={0} />
</div>
