<script lang="ts">
  /**
   * The version of one AI CLI and where it goes, in place of the list of programs.
   *
   * ⚠ WHAT WAS SHOWN IS WHAT IS SAVED. The server checks the version with the vendor and says what saving would do;
   * `held` keeps that answer with the very request it answers. Saving sends the held request, not the fields, and there is
   * none to send once a field differs from it.
   *
   * The vendor is asked when the button is pressed and never while somebody types.
   */
  import { untrack } from "svelte";
  import { AI_CLI_OLDEST, aiCliProblems, type AiCliField, type AiCliId, type AiCliInput, type AiCliInstallView, type AiCliPreview } from "@pdmux/core";
  import ChevronLeftIcon from "@lucide/svelte/icons/chevron-left";
  import { toast } from "svelte-sonner";
  import { aiCliApi } from "#lib/ai-cli-installs/api.js";
  import { bytesText, freeNeeded, sizeRange } from "#lib/ai-cli-installs/sizes.js";
  import { aiCliFailure, aiCliWords, refusedFields } from "#lib/ai-cli-installs/words.js";
  import { Button } from "#lib/components/ui/button/index.js";
  import { Input } from "#lib/components/ui/input/index.js";
  import { Label } from "#lib/components/ui/label/index.js";
  import InfoHint from "#lib/dashboard/components/info-hint.svelte";
  import { useShellState } from "#lib/dashboard/shell-state.svelte.ts";
  import { NAMES_SHOWN, namesLine } from "./host-names.js";
  import { scopeHosts } from "#lib/host-credentials/scope-hosts.svelte.js";
  import { fmt, getI18n } from "#lib/i18n/index.js";
  import { FOOTER_BUTTON } from "#lib/popups/popup-classes.js";
  import CliFact from "./ai-cli-fact.svelte";
  import CliFacts from "./ai-cli-facts.svelte";
  import HostTargetPicker from "./host-target-picker.svelte";

  let { programId, program, install, onClose }: {
    programId: AiCliId;
    /** Its name. */
    program: string;
    /** What is set now; null for a program without a version. */
    install: AiCliInstallView | null;
    /** With what was saved, when something was. */
    onClose: (saved?: AiCliInstallView) => void;
  } = $props();

  const i18n = getI18n();
  const copy = $derived(i18n.t.aiCliInstalls);
  const form = $derived(copy.form);
  const scope = scopeHosts(useShellState());

  const stored = untrack(() => install);
  let version = $state(stored?.version ?? "");
  let targets = $state(stored ? [...stored.targets] : []);
  let touched = $state(false);
  let failure = $state<string | null>(null);
  let refused = $state<Partial<Record<AiCliField, string>>>({});
  let working = $state<"checking" | "saving" | null>(null);
  let allNames = $state(false);

  const input = $derived<AiCliInput>({ version: version.trim(), targets });
  const key = $derived(JSON.stringify(input));
  let answered = $state.raw<{ key: string; answer: AiCliPreview } | null>(null);
  const held = $derived(answered?.key === key ? answered : null);

  const problems = $derived(aiCliProblems(programId, input));
  function problemOf(field: AiCliField): string | null {
    const code = (touched ? problems.find((entry) => entry.field === field)?.code : undefined) ?? refused[field];
    return code ? aiCliWords(code, i18n.t) : null;
  }
  // A judgement is of what was sent, and not of what is typed since.
  $effect(() => { void key; untrack(() => { [failure, refused] = [null, {}]; }); });

  async function ask<T>(kind: "checking" | "saving", work: () => Promise<T>): Promise<T | null> {
    [working, failure, refused] = [kind, null, {}];
    const asked = key;
    try {
      return await work();
    } catch (cause) {
      answered = null;
      if (asked === key) [failure, refused] = [aiCliFailure(cause, i18n.t), refusedFields(cause)];
      return null;
    } finally {
      working = null;
    }
  }

  async function check(): Promise<void> {
    touched = true;
    if (problems.length > 0 || working) return;
    const asked = key;
    const answer = await ask("checking", () => aiCliApi.preview(programId, JSON.parse(asked) as AiCliInput));
    if (answer) [answered, allNames] = [{ key: asked, answer }, false];
  }

  async function save(): Promise<void> {
    if (!held || working) return;
    const request = JSON.parse(held.key) as AiCliInput;
    const saved = await ask("saving", () => aiCliApi.set(programId, request));
    if (!saved) return;
    toast.success(fmt(form.saved, { program, version: saved.version }));
    onClose(saved);
  }

  function submit(event: SubmitEvent): void {
    event.preventDefault();
    void (held ? save() : check());
  }

  const reached = $derived(held?.answer.hosts.map(({ label }) => label) ?? []);
  /** Hosts that have it assigned now and would not any more. */
  const dropped = $derived(held && stored ? stored.hosts.filter((host) => host.by !== null && !held?.answer.hosts.some(({ hostId }) => hostId === host.hostId)).map(({ label }) => label) : []);
  const folded = $derived(!allNames && [reached, dropped].some((names) => names.length > NAMES_SHOWN));
  const names = (all: readonly string[]): string => namesLine(all, allNames, (hosts, count) => fmt(i18n.t.hostCredentials.form.reachMore, { hosts, count }));
</script>

{#snippet problem(field: AiCliField)}
  {@const text = problemOf(field)}
  {#if text}<p id={`ai-cli-${field}-problem`} class="text-status-danger text-xs" data-testid={`ai-cli-problem-${field}`}>{text}</p>{/if}
{/snippet}

<div class="flex h-full min-h-0 flex-col" data-testid="ai-cli-form" data-pdmux-inline-editor>
  <div class="border-line-soft flex min-h-11 shrink-0 items-center gap-1 border-b ps-1 pe-4 text-ui">
    <Button variant="ghost" size="icon" class="pointer-coarse:size-11" onclick={() => onClose()} disabled={working === "saving"} aria-label={i18n.t.aiPrograms.title} data-testid="ai-cli-form-back"><ChevronLeftIcon class="size-4" aria-hidden="true" /></Button>
    <h3 class="min-w-0 truncate font-medium">{fmt(form.title, { program })}</h3>
    <InfoHint label={fmt(form.title, { program })} text={form.about} />
  </div>

  <form id="ai-cli-fields" class="grid min-h-0 flex-1 content-start gap-5 overflow-y-auto p-4 sm:p-6" onsubmit={submit} autocomplete="off">
    <div class="grid gap-1.5">
      <Label for="ai-cli-version">{copy.version}</Label>
      <Input id="ai-cli-version" class="tap-target font-mono text-sm sm:max-w-60" bind:value={version} autocomplete="off" autocapitalize="none" spellcheck={false} aria-invalid={problemOf("version") !== null} aria-describedby="ai-cli-version-format ai-cli-version-problem" />
      {@render problem("version")}
      <p id="ai-cli-version-format" class="text-muted-foreground text-xs">{form.versionFormat} {fmt(form.oldest, { oldest: AI_CLI_OLDEST[programId] })}</p>
    </div>

    <div class="grid gap-2">
      <Label for="ai-cli-target">{copy.targets}</Label>
      <HostTargetPicker name="ai-cli" bind:targets hosts={scope.hosts} known={stored?.hosts ?? []} />
      {@render problem("targets")}
    </div>

    <div class="grid gap-3">
      <Button variant="outline" size="sm" class="tap-target w-fit" onclick={() => void check()} disabled={working !== null} data-testid="ai-cli-check">{working === "checking" ? form.checking : form.check}</Button>
      <div class="text-ui grid gap-3" aria-live="polite" aria-busy={working === "checking"} data-testid="ai-cli-preview">
        {#if failure}<p class="text-status-danger" role="alert" data-testid="ai-cli-failure">{failure}</p>{/if}
        {#if held}
          <dl class="grid gap-2">
            <CliFact name={copy.version} value={stored && stored.version !== held.answer.version ? fmt(form.replaces, { version: held.answer.version, before: stored.version }) : held.answer.version} />
            <CliFact name={copy.checked} value={copy.checks[held.answer.checkedBy]} />
            <CliFact name={copy.download} value={sizeRange(held.answer.files.map(({ size }) => size), i18n.locale)} />
            <CliFact name={form.disk} value={bytesText(Math.max(...held.answer.files.map(({ unpackedSize }) => unpackedSize)), i18n.locale)} />
            <CliFact name={form.free} value={bytesText(freeNeeded(held.answer.files), i18n.locale)} />
          </dl>
          <div class="grid gap-1" data-testid="ai-cli-reach">
            {#if reached.length > 0}<p class="wrap-anywhere">{fmt(form.reach, { count: reached.length, hosts: names(reached) })}</p>{:else}<p>{form.reachNone}</p>{/if}
            {#if targets.some((target) => "tag" in target)}<p>{form.reachLater}</p>{/if}
            {#if dropped.length > 0}<p class="text-status-warning wrap-anywhere" data-testid="ai-cli-dropped">{fmt(form.dropped, { count: dropped.length, hosts: names(dropped) })}</p>{/if}
            {#if folded}<Button variant="outline" size="sm" class="tap-target w-fit" onclick={() => (allNames = true)} data-testid="ai-cli-all-names">{i18n.t.hostCredentials.form.showAll}</Button>{/if}
          </div>
        {/if}
      </div>
    </div>

    <CliFacts />
  </form>

  <div class="border-line-soft flex shrink-0 flex-wrap items-center justify-end gap-2 border-t px-5 py-3 max-[899px]:pb-[calc(0.75rem+env(safe-area-inset-bottom))]" data-pdmux-popup-footer>
    {#if !held}<p id="ai-cli-save-needs" class="text-muted-foreground me-auto min-w-0 text-xs max-[899px]:w-full">{form.needsCheck}</p>{/if}
    <Button variant="outline" class={FOOTER_BUTTON} onclick={() => onClose()} disabled={working === "saving"}>{form.cancel}</Button>
    <Button class={FOOTER_BUTTON} onclick={() => void save()} disabled={!held || working !== null} aria-describedby={held ? undefined : "ai-cli-save-needs"} data-testid="ai-cli-save">{working === "saving" ? form.saving : form.save}</Button>
  </div>
</div>
