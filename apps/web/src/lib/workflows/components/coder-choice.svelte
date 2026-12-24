<script lang="ts" module>
  import type { ProgramCaps } from "@pdmux/core";
  import type { AiRow } from "#lib/ais/ais.js";
  import type { TemplateCoder } from "../templates";

  /** What the choice is made from: null while it loads, `ais` "unread" when the AIs could not be read. */
  export interface CoderChoices {
    ais: readonly AiRow[] | "unread";
    programs: readonly ProgramCaps[];
  }
  export type { TemplateCoder };
</script>

<script lang="ts">
  /**
   * What a new workflow's coding steps run: one of the scope's enabled AIs or lists. A template names no program of its own,
   * so where no AI is on, this says so and lets the person name a program for this one workflow.
   */
  import SettingsIcon from "@lucide/svelte/icons/settings";
  import SelectName from "#lib/components/select-name.svelte";
  import { Button } from "#lib/components/ui/button/index.js";
  import { Label } from "#lib/components/ui/label/index.js";
  import * as Select from "#lib/components/ui/select/index.js";
  import { canChoose } from "#lib/ais/ais.js";
  import InfoHint from "#lib/dashboard/components/info-hint.svelte";
  import { fmt, getI18n } from "#lib/i18n/index.js";

  let {
    choices,
    value,
    missing = false,
    disabled = false,
    hint = true,
    onChange,
    onSettings,
  }: {
    choices: CoderChoices | null;
    value: TemplateCoder | null;
    /** A template was asked for before anything was chosen. */
    missing?: boolean;
    disabled?: boolean;
    /** Whether what it is for stands behind a circled i: among a template's questions, which have three already, it does not again. */
    hint?: boolean;
    onChange: (coder: TemplateCoder) => void;
    /** Opens the AI settings; left out where there are none to open. */
    onSettings?: () => void;
  } = $props();

  const i18n = getI18n();
  const words = $derived(i18n.t.workflows.gallery);
  const sheet = $derived(i18n.t.workflows.sheet);
  const rows = $derived(choices && choices.ais !== "unread" ? choices.ais : []);
  const usable = $derived(rows.filter((row) => canChoose(row, rows)));
  const groups = $derived([
    { label: sheet.aiGroup, rows: usable.filter(({ kind }) => kind === "ai") },
    { label: sheet.aiListGroup, rows: usable.filter(({ kind }) => kind === "list") },
  ].filter((group) => group.rows.length > 0));
  const programs = $derived((choices?.programs ?? []).filter(({ startable, detects }) => startable && detects));
  const programText = (id: string): string => fmt(words.aiProgram, { program: programs.find((one) => one.id === id)?.label ?? id });
  const shown = $derived(value === null ? sheet.programPlaceholder : "ai" in value ? (rows.find(({ key }) => key === value.ai)?.label ?? value.ai) : programText(value.program));
</script>

<div class="grid min-w-0 grid-cols-1 gap-1.5" data-testid="template-coder">
  <div class="flex min-w-0 items-center gap-1">
    <Label for="template-coder">{words.ai}</Label>
    {#if hint}<span class="-my-3 inline-flex pointer-coarse:my-0"><InfoHint label={words.ai} text={words.aiAbout} descriptionId="template-coder-about" /></span>{/if}
  </div>
  {#if choices === null}
    <div class="bg-track h-9 animate-pulse rounded-md" data-testid="template-coder-loading"></div>
  {:else}
    {#if usable.length === 0}
      <div class="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1" id="template-coder-none">
        <p class="text-status-warning min-w-0 flex-1 basis-60 text-ui" data-testid="template-coder-none" data-why={choices.ais === "unread" ? "unread" : "none"}>{choices.ais === "unread" ? words.aiUnread : words.aiNone}</p>
        {#if onSettings}<Button variant="outline" size="sm" class="tap-target" {disabled} onclick={onSettings} data-testid="template-coder-settings"><SettingsIcon class="size-4" aria-hidden="true" />{sheet.aiSettings}</Button>{/if}
      </div>
    {/if}
    <Select.Root type="single" value={value === null ? "" : "ai" in value ? value.ai : value.program} {disabled} onValueChange={(next) => onChange(usable.length > 0 ? { ai: next } : { program: next })}>
      <Select.Trigger id="template-coder" class="tap-target w-full min-w-0" title={shown} aria-invalid={(missing && value === null) || undefined} aria-describedby={[hint ? "template-coder-about" : "", usable.length === 0 ? "template-coder-none" : ""].filter(Boolean).join(" ") || undefined} data-testid="template-coder-select"><SelectName text={shown} /></Select.Trigger>
      <Select.Content>
        {#each groups as group (group.label)}
          <Select.Group>
            <Select.GroupHeading>{group.label}</Select.GroupHeading>
            {#each group.rows as row (row.key)}<Select.Item class="pointer-coarse:min-h-11" value={row.key} label={row.label} data-ai={row.key}><SelectName text={row.label} wrap /></Select.Item>{/each}
          </Select.Group>
        {:else}
          {#each programs as program (program.id)}<Select.Item class="pointer-coarse:min-h-11" value={program.id} label={program.label} data-program={program.id}><SelectName text={program.label} wrap /></Select.Item>{/each}
        {/each}
      </Select.Content>
    </Select.Root>
    {#if missing && value === null}<p class="text-status-danger text-xs" role="alert" data-testid="template-problem" data-field="coder">{words.problems.coderRequired}</p>{/if}
  {/if}
</div>
