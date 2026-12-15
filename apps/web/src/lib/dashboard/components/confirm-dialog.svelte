<script lang="ts">
  /**
   * Confirmation before something the user cannot undo with the same click.
   *
   * Two strengths, one component. With a `label` the user has to retype the thing's
   * own name: deleting a host takes its services, its tokens and its collected history
   * with it, and the dashboard is a grid of rows that look alike, so retyping proves
   * they are looking at the row they think they are — which a second button never does.
   * Without a `label` it is a plain two-button confirm, which is right when the action
   * is reversible and the cost of the gate would exceed the cost of the mistake
   * (closing a pane: the session keeps running and reopening reattaches).
   *
   * `details` is for when the thing being destroyed is a SET rather than a row. The
   * typing gate proves you are looking at what you think you are, and for a batch the
   * thing you can be wrong about is which hosts are in it — so the caller passes the
   * list and retypes the count. A warning sentence cannot carry eleven labels.
   *
   * `tone` is what the confirm button says about the action. Most callers guard something
   * destructive, so that is the default; a confirmation that only asks first — adding a
   * session to the dashboard changes a layout every screen of the account shows — is
   * `"default"`, because a red button there reads as a warning the action does not carry.
   *
   * `failure` is why the action was refused, said above the buttons while the dialog stays open.
   * A toast there sits over the confirm button on a tablet's sheet: the person who pressed it
   * would read the answer on top of the thing they pressed.
   */
  import type { Snippet } from "svelte";
  import { Input } from "#lib/components/ui/input/index.js";
  import { getI18n } from "#lib/i18n/index.js";
  import ConfirmFrame from "#lib/popups/confirm-frame.svelte";
  import ConfirmActions from "#lib/popups/confirm-actions.svelte";

  let {
    open = $bindable(false),
    title,
    warning,
    label = "",
    confirmLabel,
    tone = "destructive",
    testId = "confirm-dialog",
    details,
    failure,
    onConfirm,
  }: {
    open?: boolean;
    title: string;
    warning: string;
    /** Exact text the user has to type — the row's own label. Empty = no typing gate. */
    label?: string;
    confirmLabel?: string;
    /** The confirm button's variant: destructive unless the action is not. */
    tone?: "destructive" | "default";
    testId?: string;
    /** What is about to go, when it is more than the title can name. */
    details?: Snippet;
    /** Why the last confirm was refused; the caller clears it when the dialog closes. */
    failure?: Snippet;
    onConfirm: () => void | boolean | Promise<void | boolean>;
  } = $props();

  const i18n = getI18n();
  let typed = $state("");
  let busy = $state(false);
  const armed = $derived(label === "" || typed.trim() === label);

  // A reopened dialog must not still hold the previous confirmation.
  $effect(() => {
    if (!open) typed = "";
  });

  async function confirm(): Promise<void> {
    if (!armed || busy) return;
    busy = true;
    try {
      if (await onConfirm() !== false) open = false;
    } finally {
      busy = false;
    }
  }
</script>

<!-- The one confirm (design contract §6 rule 4): its frame and its button order are shared. -->
<ConfirmFrame bind:open {title} {testId} {busy}>
  <p class="text-muted-foreground text-sm">{warning}</p>
  {#if details}
    <!-- Bounded and scrollable: the caller decides how many rows this is, and a
         dialog that grows past the viewport puts its own confirm button off screen. -->
    <div class="max-h-52 overflow-y-auto text-sm" data-testid={`${testId}-details`}>{@render details()}</div>
  {/if}
  {#if label}
    <Input bind:value={typed} placeholder={label} data-testid={`${testId}-input`} aria-label={label} />
  {/if}
  {#if failure}
    <div class="text-status-danger min-w-0 text-sm break-keep wrap-anywhere" role="alert" data-testid={`${testId}-failure`}>{@render failure()}</div>
  {/if}
  <ConfirmActions
    label={confirmLabel ?? i18n.t.dash.form.confirm}
    {tone}
    disabled={!armed}
    {busy}
    testId={`${testId}-confirm`}
    cancelLabel={i18n.t.dash.form.cancel}
    onCancel={() => (open = false)}
    onConfirm={() => void confirm()}
  />
</ConfirmFrame>
