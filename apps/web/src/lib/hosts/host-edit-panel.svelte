<script lang="ts">
  /**
   * Register a host — or edit one — and hand over the install command the instant one
   * is created.
   *
   * ⚠ THE EDIT PANEL, AND ONE OF IT (2026-12 redesign, contract §6 rule 4). It was a dialog, and
   * "create" closed it and opened the install dialog — a second popup for the same task. Now it is
   * the shared right-hand panel, mounted once by the shell and driven by `HostEditor`: Add starts
   * at the details step and moves to the install step on create; Edit shows the details with
   * Delete at the far left; the install command opens the panel straight at that step.
   *
   * ONE COMPONENT, SO THERE IS ONE ADD PATH. Two screens need "add a host" (the
   * dashboard's own card column and the host list), and the valuable half of that is
   * not the form: it is what happens when `create` answers. A row is not a machine,
   * `POST /hosts` returns the enrollment code WITH the host, and the operator has to
   * see the one-line installer before they look away. Written twice, one of the two
   * would have been the poorer flow — so both mount this and neither owns a form of
   * its own.
   *
   * ⚠ IT READS THE SHELL'S FEED rather than taking a host list. Two reasons: the
   * install dialog's status line ("waiting for the agent…" → "the agent is connected")
   * moves with the shell's existing poll, and refreshing that one feed after a
   * mutation updates the cards and the table at once. Both call sites live inside
   * `(shell)`, which is what makes `useShellState()` available here.
   */
  import { untrack } from "svelte";
  import { Input } from "#lib/components/ui/input/index.js";
  import { Label } from "#lib/components/ui/label/index.js";
  import * as Tabs from "#lib/components/ui/tabs/index.js";
  import { toast } from "svelte-sonner";
  import { fmt, getI18n } from "#lib/i18n/index.js";
  import { hostsApi } from "#lib/dashboard/api.js";
  import { useShellState } from "#lib/dashboard/shell-state.svelte.ts";
  import { causeMessage, codeMessage } from "#lib/dashboard/wording.js";
  import InfoHint from "#lib/dashboard/components/info-hint.svelte";
  import ConfirmDialog from "#lib/dashboard/components/confirm-dialog.svelte";
  import type { CreatedHostEnrollment, HostIconInput } from "#lib/dashboard/types.js";
  import EditPanel from "#lib/popups/edit-panel.svelte";
  import { vmApi } from "#lib/vm/api.js";
  import type { VmProviderView } from "#lib/vm/types.js";
  import VmCreateForm from "#lib/vm/vm-create-form.svelte";
  import TagGrantNote from "#lib/host-credentials/tag-grant-note.svelte";
  import HostDeleteNote from "#lib/host-credentials/host-delete-note.svelte";
  import { sayLeftBehind } from "#lib/host-credentials/left-behind.js";
  import { credentialFailure } from "#lib/host-credentials/words.js";
  import { errorCode } from "#lib/dashboard/api.js";
  import HostIconPicker from "./host-icon-picker.svelte";
  import { iconChange } from "./host-icon";
  import HostInstallStep from "./host-install-step.svelte";
  import type { HostEditor } from "./host-editor.svelte.js";

  let { editor, onDeleted }: { editor: HostEditor; onDeleted?: (hostId: string) => void } = $props();

  const i18n = getI18n();
  const shell = useShellState();
  const FORM_ID = "host-edit-form";

  /** The host the panel is about: the LIVE row, so the install step's status moves with the poll. */
  let hostId = $state<string | null>(null);
  let step = $state<"info" | "install">("info");
  /** Add is the only flow with two steps, so it is the only one that shows them. */
  let adding = $state(false);
  let fallbackLabel = $state("");
  let seed = $state<CreatedHostEnrollment | null>(null);
  const host = $derived(shell.feed.hosts.find((row) => row.id === hostId) ?? null);
  const open = $derived(editor.mode !== null);
  const editing = $derived(!adding && step === "info" && hostId !== null);

  let form = $state({ label: "", address: "", description: "", tags: "" });
  let icon = $state<HostIconInput>({});
  let readingIcon = $state(false);
  let saving = $state(false);
  const tagsOf = (text: string): string[] => text.split(",").map((tag) => tag.trim()).filter(Boolean);
  /** The tags the host had when the panel opened: what is added to them may carry credentials. */
  let tagsBefore = $state<string[]>([]);
  let checkingTags = $state(false);
  /** Why the server refused these tags, until they are changed. */
  let tagsRefused = $state<string | null>(null);
  /** A new host is installed by hand, or — when the fleet has a VM provider — created as a VM. */
  let mode = $state<"install" | "vm">("install");
  let providers = $state<VmProviderView[]>([]);
  let deleteOpen = $state(false);

  async function loadProviders(): Promise<void> {
    try {
      providers = await vmApi.providers();
    } catch {
      // A server without VM providers (or the desktop app) offers the install path only.
      providers = [];
    }
  }

  /**
   * Seed the panel when the editor's mode CHANGES, and at no other time.
   *
   * The host row is read untracked on purpose: the fleet poll replaces every row object every few
   * seconds, and tracking it would re-seed the form — wiping whatever the operator had typed — on
   * the next tick of a poll that changed nothing they care about.
   */
  $effect(() => {
    const next = editor.mode;
    untrack(() => {
      if (!next) return;
      seed = null;
      icon = {};
      mode = "install";
      [tagsBefore, tagsRefused] = [[], null];
      if (next.kind === "add") {
        adding = true;
        hostId = null;
        step = "info";
        fallbackLabel = "";
        form = { label: "", address: "", description: "", tags: "" };
        void loadProviders();
        return;
      }
      adding = false;
      hostId = next.hostId;
      step = next.kind === "install" ? "install" : "info";
      const row = shell.feed.hosts.find((item) => item.id === next.hostId);
      fallbackLabel = row?.label ?? "";
      tagsBefore = [...(row?.tags ?? [])];
      form = {
        label: row?.label ?? "",
        address: row?.address ?? "",
        description: row?.description ?? "",
        tags: (row?.tags ?? []).join(", "),
      };
    });
  });

  /** Pull the fleet again, so the column AND any table on screen show the change. */
  async function refresh(): Promise<void> {
    await shell.feed.refresh();
    // The feed keeps the last good list on screen and records the code instead of
    // throwing, so a failure has to be read back rather than caught.
    if (shell.feed.error) toast.error(codeMessage(shell.feed.error, i18n.t));
  }

  async function submit(event: SubmitEvent): Promise<void> {
    event.preventDefault();
    if (!form.label.trim()) {
      toast.error(i18n.t.dash.error.hostLabel);
      return;
    }
    if (checkingTags || readingIcon || saving) return;
    saving = true;
    const input = {
      label: form.label.trim(),
      address: form.address.trim() || null,
      description: form.description.trim() || null,
      tags: tagsOf(form.tags),
      ...iconChange(icon, host),
    };
    try {
      if (hostId && !adding) {
        await hostsApi.update(hostId, input);
        editor.close();
        await refresh();
      } else {
        // A row is not a machine. The step that makes it one is a command on the box, so the
        // panel moves to it straight from `create`. ONE REQUEST: the code comes back with the
        // host, so there is nothing to mint here — the step is handed what this call returned.
        const created = await hostsApi.create(input);
        await refresh();
        hostId = created.id;
        fallbackLabel = input.label;
        seed = created.enrollment;
        step = "install";
      }
    } catch (cause: unknown) {
      const code = errorCode(cause);
      if (code === "TAG_GRANTS_CREDENTIALS" || code === "CREDENTIAL_LIMIT") tagsRefused = credentialFailure(cause, i18n.t);
      else toast.error(causeMessage(cause, i18n.t));
    } finally {
      saving = false;
    }
  }

  async function remove(): Promise<boolean> {
    const id = hostId;
    if (!id) return false;
    try {
      // Through the shell: it refreshes the fleet AND drops any pane still pointed at the host.
      sayLeftBehind(await shell.removeHost(id), i18n.t);
      editor.close();
      onDeleted?.(id);
      return true;
    } catch (cause: unknown) {
      toast.error(causeMessage(cause, i18n.t));
      return false;
    }
  }

  const title = $derived(
    step === "install" && !adding
      ? fmt(i18n.t.dash.enroll.title, { label: host?.label ?? fallbackLabel })
      : editing
        ? i18n.t.dash.hosts.editTitle
        : i18n.t.dash.hosts.addTitle,
  );
  const VM_FORM_ID = "vm-create-form";
  let vmReady = $state(false);
  const primary = $derived.by(() => {
    if (step === "install") return undefined;
    // The VM form has no buttons of its own here: the panel's footer submits it.
    if (mode === "vm" && adding) return { label: i18n.t.vm.create.submit, form: VM_FORM_ID, disabled: !vmReady, testId: "vm-create-submit" };
    return { label: editing ? i18n.t.dash.form.save : i18n.t.dash.form.create, form: FORM_ID, disabled: saving || checkingTags || readingIcon, testId: "host-save" };
  });
</script>

<EditPanel
  {open}
  {title}
  description={i18n.t.dash.hosts.subtitle}
  testId="host-form"
  busy={saving}
  {primary}
  remove={editing && host ? { label: i18n.t.dash.hosts.delete, onSelect: () => (deleteOpen = true), testId: "host-form-delete" } : undefined}
  onClose={() => editor.close()}
>
  {#snippet head()}
    {#if adding}
      <!-- Where the add flow is: the details, then the command that makes the row a machine. -->
      <ol class="flex items-center gap-2 text-ui" aria-label={i18n.t.hostsPage.steps} data-testid="host-form-steps">
        {#each [{ id: "info", label: i18n.t.hostsPage.stepInfo }, { id: "install", label: i18n.t.hostsPage.stepInstall }] as item, index (item.id)}
          {#if index > 0}<li class="bg-line-soft h-px w-10 shrink-0" aria-hidden="true"></li>{/if}
          <li class="flex items-center gap-1.5" aria-current={step === item.id ? "step" : undefined} data-pdmux-step={item.id}>
            <span class={["flex size-5 items-center justify-center rounded-full text-2xs tabular-nums", step === item.id ? "bg-foreground text-background" : "bg-surface-recess text-muted-foreground"]}>{index + 1}</span>
            <span class={step === item.id ? "font-medium" : "text-muted-foreground"}>{item.label}</span>
          </li>
        {/each}
      </ol>
    {/if}
  {/snippet}

  {#if step === "install"}
    <HostInstallStep active={open && step === "install"} {host} {fallbackLabel} seed={seed ?? (hostId ? (editor.codes.get(hostId) ?? null) : null)} onCode={(id, code) => editor.codes.set(id, code)} />
  {:else}
    {#if adding && providers.length > 0}
      <Tabs.Root class="mb-4" bind:value={() => mode, (value) => (mode = value === "vm" ? "vm" : "install")}>
        <Tabs.List data-testid="host-add-mode">
          <Tabs.Trigger value="install" data-testid="host-add-install">{i18n.t.vm.create.tabInstall}</Tabs.Trigger>
          <Tabs.Trigger value="vm" data-testid="host-add-vm">{i18n.t.vm.create.tabVm}</Tabs.Trigger>
        </Tabs.List>
      </Tabs.Root>
    {/if}
    {#if mode === "vm" && adding}
      <VmCreateForm
        {providers}
        formId={VM_FORM_ID}
        bind:ready={vmReady}
        onCreated={async () => {
          editor.close();
          await refresh();
        }}
        onCancel={() => editor.close()}
      />
    {:else}
      <form id={FORM_ID} onsubmit={submit} class="flex flex-col gap-4">
        <div class="flex flex-col gap-1.5">
          <Label for="host-label">{i18n.t.dash.hosts.label}</Label>
          <Input class="tap-target" id="host-label" bind:value={form.label} required data-testid="host-label" />
        </div>
        <div class="flex flex-col gap-1.5">
          <div class="flex items-center gap-1">
            <Label for="host-address">{i18n.t.dash.hosts.address}</Label>
            <span class="-my-3 inline-flex pointer-coarse:my-0"><InfoHint label={i18n.t.dash.hosts.address} text={i18n.t.dash.hosts.addressHint} descriptionId="host-address-help" /></span>
          </div>
          <Input class="tap-target" id="host-address" aria-describedby="host-address-help host-address-format" bind:value={form.address} data-testid="host-address" />
          <p id="host-address-format" class="text-muted-foreground text-xs">{i18n.t.dash.hosts.addressFormat}</p>
        </div>
        <div class="flex flex-col gap-1.5">
          <Label for="host-description">{i18n.t.dash.hosts.description}</Label>
          <Input class="tap-target" id="host-description" bind:value={form.description} />
        </div>
        <div class="flex flex-col gap-1.5">
          <Label for="host-tags">{i18n.t.dash.hosts.tags}</Label>
          <Input class="tap-target" id="host-tags" bind:value={form.tags} oninput={() => (tagsRefused = null)} aria-invalid={tagsRefused !== null} />
          <p class="text-muted-foreground text-xs">{i18n.t.dash.hosts.tagsHint}</p>
          {#key editor.mode}<TagGrantNote hostId={adding ? null : hostId} before={tagsBefore} after={tagsOf(form.tags)} refused={tagsRefused} bind:checking={checkingTags} />{/key}
        </div>
        {#key editor.mode}
          <HostIconPicker {host} bind:value={icon} bind:busy={readingIcon} disabled={saving} />
        {/key}
      </form>
    {/if}
  {/if}
</EditPanel>

{#snippet credentialsLeft()}{#if host}<HostDeleteNote hostId={host.id} />{/if}{/snippet}

<!-- The one popup that may open over the panel: deleting is irreversible and takes the tokens
     with it, so the label is typed again. -->
<ConfirmDialog
  bind:open={deleteOpen}
  title={i18n.t.dash.hosts.deleteTitle}
  warning={fmt(i18n.t.dash.hosts.deleteWarning, { label: host?.label ?? "" })}
  label={host?.label ?? ""}
  confirmLabel={i18n.t.dash.hosts.delete}
  testId="host-delete"
  details={credentialsLeft}
  onConfirm={remove}
/>
