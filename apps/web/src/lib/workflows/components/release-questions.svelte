<script lang="ts">
  /**
   * What the template that releases asks (`TemplateQuestions.release`): the host and the checkout its commands run in, the
   * four commands, and whether a person is asked before production. The gallery draws the text fields and their errors.
   */
  import type { Snippet } from "svelte";
  import { Label } from "#lib/components/ui/label/index.js";
  import { getI18n } from "#lib/i18n/index.js";
  import { runsWindows, type ScopedHost } from "../node-form";
  import { RELEASE_COMMAND_FIELDS, type ReleaseAnswers, type TemplateAnswerField } from "../templates";
  import ChoiceCards from "./choice-cards.svelte";
  import StepSelect from "./step-select.svelte";

  let {
    value,
    hosts,
    hostMissing,
    field,
  }: {
    /** Written in place: it is the gallery's state. */
    value: ReleaseAnswers;
    hosts: readonly ScopedHost[];
    hostMissing: boolean;
    field: Snippet<[TemplateAnswerField, string, string, (next: string) => void, string?, string?]>;
  } = $props();

  const gallery = $derived(getI18n().t.workflows.gallery);
  const words = $derived(gallery.release);
  const options = $derived(hosts.map((host) => ({ id: host.id, name: host.label, refused: runsWindows(host) ? words.hostWindows : null })));
</script>

<div class="grid min-w-0 gap-1.5">
  <Label for="template-host">{words.host}</Label>
  <StepSelect
    id="template-host"
    describedBy={hostMissing ? "template-host-problem" : "template-host-help"}
    value={value.hostId}
    shown={options.find((one) => one.id === value.hostId)?.name ?? words.hostChoose}
    {options}
    none={{ name: gallery.hostChoice.hostNone, refused: gallery.hostChoice.hostNoneWhy }}
    editable
    invalid={hostMissing}
    onChange={(next) => (value.hostId = next ?? "")}
    testid="template-host"
  />
  {#if hostMissing}<p id="template-host-problem" class="text-status-danger text-xs" data-testid="template-problem" data-field="host">{gallery.problems.hostRequired}</p>
  {:else}<p id="template-host-help" class="text-muted-foreground text-xs">{words.hostHelp}</p>{/if}
</div>
{@render field("folder", words.folder, value.folder, (next) => (value.folder = next), words.folderHelp, words.folderAbout)}
<div class="grid gap-3" role="group" aria-labelledby="template-commands-title" aria-describedby="template-commands-help">
  <span class="grid gap-0.5">
    <span id="template-commands-title" class="text-sm font-medium">{words.commands}</span>
    <span id="template-commands-help" class="text-muted-foreground text-xs break-words">{words.commandsHelp}</span>
  </span>
  <div class="grid items-start gap-3 sm:grid-cols-2">
    {#each RELEASE_COMMAND_FIELDS as name (name)}
      {@render field(name, words[name], value[name], (next) => (value[name] = next))}
    {/each}
  </div>
</div>
<ChoiceCards
  id="template-approval-title"
  title={words.approval}
  bind:value={value.approval}
  choices={[
    { value: "person", title: words.approvalPerson, what: words.approvalPersonWhat },
    { value: "none", title: words.approvalNone, what: words.approvalNoneWhat },
  ]}
  testid="template-approval"
/>
