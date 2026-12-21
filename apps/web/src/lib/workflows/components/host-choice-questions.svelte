<script lang="ts">
  /**
   * What the template that chooses its host asks before it is made: whether a script or an AI decides where a look at the hosts
   * does not, and the host that step runs on. No session is held at that point, so the step has to name one, and a workflow
   * without it would be refused the moment it is saved.
   */
  import { onMount } from "svelte";
  import { RadioGroup } from "bits-ui";
  import { Button } from "#lib/components/ui/button/index.js";
  import { Label } from "#lib/components/ui/label/index.js";
  import InfoHint from "#lib/dashboard/components/info-hint.svelte";
  import { MORE_BELOW, watchMoreBelow } from "#lib/dashboard/more-below.js";
  import { getI18n } from "#lib/i18n/index.js";
  import type { ScopedHost } from "../node-form";
  import { HOST_DECIDERS, type HostChoiceAnswers, type HostDecider } from "../templates";
  import StepSelect from "./step-select.svelte";

  let { hosts, busy, low, onBack, onCreate }: { hosts: readonly ScopedHost[]; busy: boolean; low: boolean; onBack: () => void; onCreate: (answers: HostChoiceAnswers) => void } = $props();

  const i18n = getI18n();
  const gallery = $derived(i18n.t.workflows.gallery);
  const words = $derived(gallery.hostChoice);
  let form = $state<HTMLFormElement | null>(null);
  let body = $state<HTMLDivElement | null>(null);
  let decides = $state<HostDecider>("script");
  let picked = $state<string | null>(null);
  /** The error stands at the host once Create was pressed. */
  let tried = $state(false);

  const windows = (host: ScopedHost): boolean => (host.os ?? "").toLowerCase().startsWith("windows");
  const options = $derived(hosts.map((host) => ({ id: host.id, name: host.label, refused: decides === "script" && windows(host) ? words.hostWindows : null })));
  const usable = $derived(options.filter((one) => one.refused === null));
  /** The one chosen while it can still be used; with one host there is nothing to choose. */
  const chosen = $derived(usable.find((one) => one.id === picked) ?? (usable.length === 1 ? usable[0] : undefined));
  const problem = $derived(tried && !chosen);

  // The card that was pressed is gone with its focus: the first question has it, so the window's own hint does not open over it.
  onMount(() => form?.querySelector<HTMLElement>("[role='radio'][aria-checked='true']")?.focus());
  $effect(() => {
    if (body) return watchMoreBelow(body);
  });

  function submit(event: SubmitEvent): void {
    event.preventDefault();
    tried = true;
    if (chosen) onCreate({ decides, hostId: chosen.id });
    else form?.querySelector<HTMLElement>("#template-decider-host")?.focus();
  }
</script>

<form bind:this={form} class={["flex min-h-0 flex-1 flex-col", low ? "gap-2" : "gap-4"]} novalidate onsubmit={submit} data-testid="workflow-template-questions" data-template="chooseHost">
  <!-- Only this part scrolls; px-1 keeps the fields' focus rings inside it. -->
  <div bind:this={body} class="-mx-1 grid min-h-0 flex-1 content-start gap-4 overflow-y-auto px-1 pb-1 {MORE_BELOW}" data-testid="template-questions-body">
    <div class="grid gap-1.5">
      <div class="flex items-center gap-1">
        <span id="template-decides-title" class="text-sm font-medium">{words.by}</span>
        <span class="-my-3 inline-flex pointer-coarse:my-0"><InfoHint label={words.by} text={words.byAbout} /></span>
      </div>
      <RadioGroup.Root value={decides} onValueChange={(next) => (decides = next === "ai" ? "ai" : "script")} aria-labelledby="template-decides-title" class="grid gap-2 sm:grid-cols-2" data-testid="template-decides">
        {#each HOST_DECIDERS as decider (decider)}
          <RadioGroup.Item
            value={decider}
            class="border-input hover:bg-accent/50 focus-visible:border-ring focus-visible:ring-ring/50 data-[state=checked]:border-foreground/50 flex min-h-11 items-start gap-3 rounded-md border p-3 text-left outline-none focus-visible:ring-3"
            data-testid="template-decides-choice"
            data-decides={decider}
          >
            {#snippet children({ checked })}
              <span class="border-input mt-0.5 flex size-4 shrink-0 items-center justify-center rounded-full border" aria-hidden="true">
                {#if checked}<span class="bg-foreground size-2 rounded-full"></span>{/if}
              </span>
              <span class="grid min-w-0 gap-1">
                <span class="text-sm font-medium">{decider === "ai" ? words.ai : words.script}</span>
                <span class="text-muted-foreground text-xs break-words">{decider === "ai" ? words.aiWhat : words.scriptWhat}</span>
              </span>
            {/snippet}
          </RadioGroup.Item>
        {/each}
      </RadioGroup.Root>
    </div>
    <div class="grid min-w-0 gap-1.5">
      <Label for="template-decider-host">{words.host}</Label>
      <StepSelect
        id="template-decider-host"
        describedBy={problem ? "template-decider-host-problem" : "template-decider-host-help"}
        value={chosen?.id ?? ""}
        shown={chosen?.name ?? words.hostChoose}
        {options}
        none={{ name: words.hostNone, refused: words.hostNoneWhy }}
        editable
        onChange={(next) => (picked = next)}
        testid="template-decider-host"
      />
      {#if problem}<p id="template-decider-host-problem" class="text-status-danger text-xs" data-testid="template-problem" data-field="host">{words.hostRequired}</p>
      {:else}<p id="template-decider-host-help" class="text-muted-foreground text-xs break-words">{words.hostHelp}</p>{/if}
    </div>
  </div>
  <div class="flex shrink-0 flex-row justify-end gap-2">
    <Button type="button" variant="outline" class="tap-target flex-1 sm:flex-none" onclick={onBack} data-testid="template-back">{gallery.back}</Button>
    <Button type="submit" class="tap-target flex-1 sm:flex-none" disabled={busy} data-testid="template-create">{gallery.create}</Button>
  </div>
</form>
