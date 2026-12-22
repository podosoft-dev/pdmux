<script lang="ts">
  import { GIVE_BACK_ENDS, giveBackOn, type IssueStage } from "@pdmux/core";
  import { Input } from "#lib/components/ui/input/index.js";
  import { Label } from "#lib/components/ui/label/index.js";
  import { Switch } from "#lib/components/ui/switch/index.js";
  import { getI18n } from "#lib/i18n/index.js";
  import IssueChoice from "./issue-choice.svelte";

  let { id, name, value, stages, editable, held, cleanup, onChange }: {
    id: string;
    name: string;
    value: unknown;
    stages: readonly IssueStage[];
    editable: boolean;
    held: boolean;
    cleanup: boolean;
    onChange: (next: unknown) => void;
  } = $props();
  const i18n = getI18n();
  const copy = $derived(i18n.t.workflows.issueEditor);
  const move = $derived(name === "from" || name === "to");
  const reopen = $derived(name === "reopen");
  const back = $derived(name === "giveBack");
  let entering = $state(false);
  const template = $derived(entering || (typeof value === "string" && value.includes("{{")));
  const settings = $derived((reopen && value && typeof value === "object" ? value : {}) as { stages?: unknown; quietMinutes?: number });
  const selected = $derived(list(reopen ? settings.stages : value));
  const options = $derived([...new Map(stages.filter((item) => item.id && (!move || !item.peopleOnly)).map((item) =>
    [item.id, { value: item.id, label: item.label ? item.label + " (" + item.id + ")" : item.id }])).values()]);
  const choices = $derived(back ? GIVE_BACK_ENDS.map((end) => ({ value: end, label: copy.ends[end] })) : [
    ...options, ...selected.filter((id) => !options.some((option) => option.value === id)).map((id) => ({ value: id, label: id })),
  ]);

  function list(raw: unknown): string[] {
    if (back) return giveBackOn(raw);
    return Array.isArray(raw) ? raw.filter((v): v is string => typeof v === "string") : [];
  }

  function toggle(id: string, on: boolean): void {
    const next = on ? [...selected, id] : selected.filter((current) => current !== id);
    if (reopen && next.length) onChange({ stages: next, quietMinutes: settings.quietMinutes ?? 10 });
    else onChange(next.length ? next : undefined);
  }
</script>

<div class="grid min-w-0 gap-2" data-testid={"issue-" + name}>
  {#if back && cleanup}<p class="text-muted-foreground text-xs">{copy.noCleanup}</p>
  {:else if reopen && !held}<p class="text-muted-foreground text-xs">{copy.needHeld}</p>
  {:else if !choices.length}<p class="text-muted-foreground text-xs">{move ? copy.needMovable : copy.needStages}</p>{/if}
  {#if name === "to" && options.length}
    <IssueChoice {id} options={[...options, { value: "@template", label: copy.templateStage }]} {editable}
      value={template ? "@template" : typeof value === "string" ? value : ""} placeholder={copy.chooseStage}
      onChange={(next) => {
        entering = next === "@template";
        onChange(entering ? undefined : next);
      }} />
    {#if template}
      <Label for={id + "-template"}>{copy.stageExpression}</Label>
      <Input id={id + "-template"} class="tap-target" disabled={!editable} maxlength={300}
        value={typeof value === "string" ? value : ""} placeholder={"{{ nodes.read.output.stage }}"}
        oninput={(event) => { entering = true; onChange(event.currentTarget.value || undefined); }} />
    {/if}
  {:else if name !== "to"}
    {#each choices as option, index (option.value)}
      {@const checked = selected.includes(option.value)}
      <div class="flex min-w-0 items-center gap-3">
        <Switch id={id + "-" + index} class="tap-area" checked={checked}
          disabled={!editable || (!checked && ((back && cleanup) || (reopen && !held)))}
          onCheckedChange={(on) => toggle(option.value, on)} />
        <Label class="min-w-0 [overflow-wrap:anywhere]" for={id + "-" + index}>{option.label}</Label>
      </div>
    {/each}
    {#if reopen && selected.length}
      <Label for={id + "-minutes"}>{copy.quiet}</Label>
      <Input id={id + "-minutes"} type="number" class="tap-target" min={0} inputmode="numeric" value={settings.quietMinutes ?? ""}
        disabled={!editable} oninput={(event) => onChange({ stages: selected, quietMinutes: event.currentTarget.value === "" ? undefined : Number(event.currentTarget.value) })} />
    {/if}
  {/if}
</div>
