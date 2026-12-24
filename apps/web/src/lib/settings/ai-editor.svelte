<script lang="ts">
  /**
   * One AI (a program with its model, its effort level and how many runs may use it at once), or one list of AIs in the
   * order they are tried. Drawn in place of the settings tab, with its own Cancel and Save.
   *
   * The checks are the server's (`readAiSpec`, `readAiListSpec`), shown under each field once Save was pressed.
   */
  import { AI_KEY_PATTERN, AI_LIMITS, AI_LIST_DEFAULTS, AI_WHEN_BUSY, AI_WHEN_NONE, readAiListSpec, readAiSpec, type ProgramCaps } from "@pdmux/core";
  import ArrowDownIcon from "@lucide/svelte/icons/arrow-down";
  import ArrowUpIcon from "@lucide/svelte/icons/arrow-up";
  import ChevronLeftIcon from "@lucide/svelte/icons/chevron-left";
  import GripVerticalIcon from "@lucide/svelte/icons/grip-vertical";
  import Trash2Icon from "@lucide/svelte/icons/trash-2";
  import XIcon from "@lucide/svelte/icons/x";
  import { tick, untrack } from "svelte";
  import { toast } from "svelte-sonner";
  import SelectName from "#lib/components/select-name.svelte";
  import { Button } from "#lib/components/ui/button/index.js";
  import { Input } from "#lib/components/ui/input/index.js";
  import { Label } from "#lib/components/ui/label/index.js";
  import * as Select from "#lib/components/ui/select/index.js";
  import InfoHint from "#lib/dashboard/components/info-hint.svelte";
  import { errorCode } from "#lib/dashboard/api.js";
  import { fmt, getI18n } from "#lib/i18n/index.js";
  import { aisApi, keyFrom, refusedFields, restLine, type AiRow } from "#lib/ais/ais.js";
  import ModelPicker from "#lib/workflows/components/model-picker.svelte";
  import type { ScopedHost } from "#lib/workflows/node-form.js";
  import { modelChoices } from "#lib/workflows/programs.js";

  let {
    kind,
    row,
    rows,
    programs,
    hosts,
    now,
    onClose,
    onSaved,
    onStale,
    onDelete,
    onWake,
  }: {
    kind: "ai" | "list";
    /** Null adds a new one. */
    row: AiRow | null;
    rows: readonly AiRow[];
    programs: readonly ProgramCaps[];
    hosts: readonly ScopedHost[];
    now: number;
    onClose: () => void;
    onSaved: () => void;
    /** Somebody else changed it since it was read: the list behind the form is read again, and what is typed stays. */
    onStale: () => void;
    onDelete: (row: AiRow) => void;
    onWake: (row: AiRow) => void;
  } = $props();

  const i18n = getI18n();
  const copy = $derived(i18n.t.ais);
  const form = $derived(copy.form);
  // ⚠ READ ONCE: the list is read again while this is open, and an answer that comes in must not undo what is typed.
  const first = untrack(() => row);
  const one = first?.kind === "ai" ? first.spec : null;
  const many = first?.kind === "list" ? first.spec : { members: [], ...AI_LIST_DEFAULTS };
  let label = $state(first?.label ?? "");
  let key = $state(first?.key ?? "");
  /** A new one's name for steps follows its name for people until somebody types their own. */
  let keyTyped = $state(false);
  let program = $state(one?.program ?? "");
  let model = $state(one?.model ?? "");
  let effort = $state(one?.effort ?? "");
  let max = $state(one?.maxConcurrent === undefined ? "" : String(one.maxConcurrent));
  let members = $state<string[]>([...many.members]);
  let minLeft = $state(String(many.minLeftPct));
  let whenBusy = $state(many.whenBusy);
  let whenNone = $state(many.whenNone);
  let tried = $state(false);
  let saving = $state(false);
  let refused = $state<Record<string, string>>({});
  let failure = $state<string | null>(null);
  let moved = $state("");
  let dragged = $state<string | null>(null);
  let formElement = $state<HTMLFormElement | null>(null);
  let head = $state<HTMLElement | null>(null);

  // The row that was pressed is gone with its focus. ⚠ NOT A FIELD: on a phone that opens the keyboard over the form.
  $effect(() => untrack(() => head)?.focus({ preventScroll: true }));

  const caps = $derived(programs.find(({ id }) => id === program));
  const offered = $derived(programs.filter(({ startable, detects }) => startable && detects));
  const models = $derived(modelChoices(caps, hosts));
  /** Only where a host lists this program's models: with none listed, nothing is known to be missing. */
  const unlisted = $derived(model !== "" && caps !== undefined && models.length > caps.models.length && !models.includes(model));
  const number = (text: string): unknown => (text.trim() === "" ? undefined : /^\d+$/.test(text.trim()) ? Number(text.trim()) : text);
  const spec = $derived(
    kind === "ai"
      ? { program, ...(model === "" ? {} : { model }), ...(effort === "" ? {} : { effort }), ...(number(max) === undefined ? {} : { maxConcurrent: number(max) }) }
      : { members, minLeftPct: number(minLeft) ?? "", whenBusy, whenNone },
  );
  const aiKeys = $derived(new Set(rows.filter((other) => other.kind === "ai").map((other) => other.key)));
  const read = $derived(kind === "ai" ? readAiSpec(spec, programs) : readAiListSpec(spec, aiKeys));
  /** What stands under a field: the code of its first problem, in the words of that field. */
  const problems = $derived.by((): Record<string, string> => {
    const found: Record<string, string> = {};
    if (label.trim() === "" || [...label.trim()].length > AI_LIMITS.label) found.label = "AI_LABEL_INVALID";
    if (!AI_KEY_PATTERN.test(key)) found.key = "AI_KEY_INVALID";
    else if (!first && rows.some((other) => other.key === key)) found.key = "AI_KEY_TAKEN";
    if (kind === "list" && members.length === 0) found.members = "AI_MEMBERS_EMPTY";
    for (const { field, code } of read.problems) found[field.replace(/\[\d+\]$/, "")] ??= code;
    return found;
  });
  const OWN_WORDS: Readonly<Record<string, string>> = { model: "AI_MODEL_INVALID", effort: "AI_MODEL_INVALID", maxConcurrent: "AI_MAX_INVALID", minLeftPct: "AI_MIN_LEFT_INVALID" };
  function problemOf(field: string): string | null {
    const code = (tried ? problems[field] : undefined) ?? refused[field];
    if (!code) return null;
    const words = copy.errors as Record<string, string>;
    return words[code === "AI_VALUE_INVALID" ? (OWN_WORDS[field] ?? code) : code] ?? copy.errors.other;
  }

  const nameOf = (member: string): string => rows.find((other) => other.key === member)?.label ?? member;
  const left = $derived(rows.filter((other) => other.kind === "ai" && !members.includes(other.key)));

  function place(member: string, to: number): void {
    const from = members.indexOf(member);
    if (from < 0 || to < 0 || to >= members.length || from === to) return;
    const next = members.filter((other) => other !== member);
    next.splice(to, 0, member);
    members = next;
    moved = fmt(form.memberMoved, { name: nameOf(member), place: to + 1 });
  }

  async function save(event: SubmitEvent): Promise<void> {
    event.preventDefault();
    tried = true;
    refused = {};
    failure = null;
    if (saving) return;
    if (Object.keys(problems).length > 0 || !read.spec) {
      await tick();
      formElement?.querySelector<HTMLElement>("[aria-invalid='true']")?.focus();
      return;
    }
    saving = true;
    const name = label.trim();
    try {
      if (first) {
        await aisApi.update(first.key, { revision: first.revision, label: name, spec: read.spec });
        toast.success(fmt(form.saved, { name }));
      } else {
        const made = await aisApi.create({ key, kind, label: name, spec: read.spec } as Parameters<typeof aisApi.create>[0]);
        const count = made.uses.workflows.length;
        toast.success(count > 0 ? fmt(form.savedUsed, { name, count }) : fmt(form.saved, { name }));
      }
      onSaved();
    } catch (cause) {
      const code = errorCode(cause);
      if (code === "AI_CHANGED") onStale();
      refused = code === "AI_KEY_TAKEN" ? { key: code } : refusedFields(cause);
      if (Object.keys(refused).length === 0) failure = (copy.errors as Record<string, string>)[code] ?? copy.errors.other;
    } finally {
      saving = false;
    }
  }

  const heading = $derived(kind === "ai" ? form.newAi : form.newList);
  const rest = $derived(row ? restLine(row, now, i18n.t) : null);
  const levels = $derived(i18n.t.workflows.values.effort as Record<string, string>);
  const levelName = (level: string): string => (Object.hasOwn(levels, level) ? (levels[level] ?? level) : level);
  const UNSET = "__unset__";
  const ICON = "size-8 shrink-0 pointer-coarse:size-11";
</script>

{#snippet field(id: string, name: string, words: string, control: import("svelte").Snippet<[string, string | undefined, boolean]>, rule: string | null = null, help: string | null = null)}
  {@const problem = problemOf(id)}
  <div class="grid min-w-0 grid-cols-1 content-start gap-1.5" data-testid={`ai-field-${id}`}>
    <div class="flex min-w-0 items-center gap-1">
      <Label for={`ai-${id}`}>{words}</Label>
      {#if help}<span class="-my-3 inline-flex pointer-coarse:my-0"><InfoHint label={words} text={help} descriptionId={`ai-${id}-help`} /></span>{/if}
    </div>
    {@render control(name, [problem ? `ai-${id}-problem` : "", rule ? `ai-${id}-rule` : "", help ? `ai-${id}-help` : ""].filter(Boolean).join(" ") || undefined, problem !== null)}
    {#if problem}<p id={`ai-${id}-problem`} class="text-status-danger text-xs" data-testid="ai-problem">{problem}</p>{/if}
    {#if rule}<p id={`ai-${id}-rule`} class="text-muted-foreground text-xs">{rule}</p>{/if}
  </div>
{/snippet}

{#snippet labelInput(id: string, described: string | undefined, bad: boolean)}
  <Input {id} class="tap-target" value={label} maxlength={AI_LIMITS.label * 2} autocomplete="off" aria-invalid={bad || undefined} aria-describedby={described}
    oninput={(event) => { label = event.currentTarget.value; if (!first && !keyTyped) key = keyFrom(label); }} />
{/snippet}
{#snippet keyInput(id: string, described: string | undefined, bad: boolean)}
  <Input {id} class="tap-target font-mono text-sm" value={key} disabled={first !== null} autocapitalize="none" autocomplete="off" spellcheck={false} aria-invalid={bad || undefined} aria-describedby={described}
    oninput={(event) => { keyTyped = event.currentTarget.value !== ""; key = event.currentTarget.value.trim(); }} />
{/snippet}
{#snippet programInput(id: string, described: string | undefined, bad: boolean)}
  <Select.Root type="single" value={program} onValueChange={(next) => { if (next !== program) { program = next; model = ""; effort = ""; } }}>
    <Select.Trigger {id} class="tap-target w-full min-w-0" aria-invalid={bad || undefined} aria-describedby={described} title={caps?.label ?? program} data-testid="ai-program"><SelectName text={caps?.label ?? (program || form.programChoose)} /></Select.Trigger>
    <Select.Content>
      {#each offered as option (option.id)}<Select.Item class="pointer-coarse:min-h-11" value={option.id} label={option.label}><SelectName text={option.label} wrap /></Select.Item>{/each}
    </Select.Content>
  </Select.Root>
{/snippet}
{#snippet modelInput(id: string)}
  <ModelPicker {id} value={model} program={caps?.label ?? (program || null)} supported={caps?.model ?? true} suggestions={models} onChange={(next) => (model = next ?? "")} />
  {#if unlisted}<p class="text-status-warning text-xs" data-testid="ai-model-unlisted">{form.modelUnlisted}</p>{/if}
{/snippet}
{#snippet effortInput(id: string, described: string | undefined, bad: boolean)}
  {#if caps?.effort && caps.efforts.length === 0}
    <Input {id} class="tap-target" value={effort} placeholder={i18n.t.workflows.sheet.effortDefault} aria-invalid={bad || undefined} aria-describedby={described} oninput={(event) => (effort = event.currentTarget.value.trim())} />
  {:else}
    <Select.Root type="single" value={effort || UNSET} disabled={!caps?.effort && effort === ""} onValueChange={(next) => (effort = next === UNSET ? "" : next)}>
      <Select.Trigger {id} class="tap-target w-full" aria-invalid={bad || undefined} aria-describedby={described} data-testid="ai-effort">{effort ? levelName(effort) : i18n.t.workflows.sheet.effortDefault}</Select.Trigger>
      <Select.Content>
        <Select.Item class="pointer-coarse:min-h-11" value={UNSET}>{i18n.t.workflows.sheet.effortDefault}</Select.Item>
        {#each caps?.efforts ?? [] as level (level)}<Select.Item class="pointer-coarse:min-h-11" value={level}>{levelName(level)}</Select.Item>{/each}
        {#if effort && !caps?.efforts.includes(effort)}<Select.Item class="pointer-coarse:min-h-11" value={effort}>{effort}</Select.Item>{/if}
      </Select.Content>
    </Select.Root>
  {/if}
  {#if caps && !caps.effort}<p class="text-muted-foreground text-xs">{fmt(form.effortUnsupported, { program: caps.label })}</p>{/if}
{/snippet}
{#snippet maxInput(id: string, described: string | undefined, bad: boolean)}
  <Input {id} class="tap-target" value={max} inputmode="numeric" autocomplete="off" aria-invalid={bad || undefined} aria-describedby={described} oninput={(event) => (max = event.currentTarget.value)} />
{/snippet}
{#snippet minLeftInput(id: string, described: string | undefined, bad: boolean)}
  <Input {id} class="tap-target" value={minLeft} inputmode="numeric" autocomplete="off" aria-invalid={bad || undefined} aria-describedby={described} oninput={(event) => (minLeft = event.currentTarget.value)} />
{/snippet}
{#snippet busyInput(id: string)}
  <Select.Root type="single" value={whenBusy} onValueChange={(next) => (whenBusy = next as typeof whenBusy)}>
    <Select.Trigger {id} class="tap-target w-full">{form.busy[whenBusy]}</Select.Trigger>
    <Select.Content>{#each AI_WHEN_BUSY as way (way)}<Select.Item class="pointer-coarse:min-h-11" value={way}>{form.busy[way]}</Select.Item>{/each}</Select.Content>
  </Select.Root>
{/snippet}
{#snippet noneInput(id: string)}
  <Select.Root type="single" value={whenNone} onValueChange={(next) => (whenNone = next as typeof whenNone)}>
    <Select.Trigger {id} class="tap-target w-full">{form.none[whenNone]}</Select.Trigger>
    <Select.Content>{#each AI_WHEN_NONE as way (way)}<Select.Item class="pointer-coarse:min-h-11" value={way}>{form.none[way]}</Select.Item>{/each}</Select.Content>
  </Select.Root>
{/snippet}
{#snippet membersInput(id: string, described: string | undefined, bad: boolean)}
  {#if members.length > 0}
    <ol class="border-line-soft divide-line-soft divide-y rounded-lg border" data-testid="ai-members">
      {#each members as member, index (member)}
        {@const own = rows.find((other) => other.key === member)}
        <li class={["flex min-w-0 items-center gap-1 py-1 ps-2 pe-1", dragged === member && "bg-state-selected"]} draggable="true" data-testid="ai-member" data-ai={member}
          ondragstart={(event) => { dragged = member; event.dataTransfer?.setData("text/plain", member); }}
          ondragover={(event) => { if (dragged === null) return; event.preventDefault(); place(dragged, index); }}
          ondrop={(event) => event.preventDefault()} ondragend={() => (dragged = null)}>
          <GripVerticalIcon class="text-muted-foreground size-4 shrink-0 cursor-grab pointer-coarse:hidden" aria-hidden="true" />
          <span class="text-muted-foreground w-4 shrink-0 text-center text-xs tabular-nums" aria-hidden="true">{index + 1}</span>
          <span class="min-w-0 flex-1 truncate" title={nameOf(member)}><bdi>{nameOf(member)}</bdi>{own?.enabled === false ? ` (${copy.off})` : ""}</span>
          <Button variant="ghost" size="icon" class={ICON} disabled={index === 0} onclick={() => place(member, index - 1)} aria-label={fmt(form.memberUp, { name: nameOf(member) })} data-testid="ai-member-up"><ArrowUpIcon class="size-4" aria-hidden="true" /></Button>
          <Button variant="ghost" size="icon" class={ICON} disabled={index === members.length - 1} onclick={() => place(member, index + 1)} aria-label={fmt(form.memberDown, { name: nameOf(member) })} data-testid="ai-member-down"><ArrowDownIcon class="size-4" aria-hidden="true" /></Button>
          <Button variant="ghost" size="icon" class={ICON} onclick={() => (members = members.filter((other) => other !== member))} aria-label={fmt(form.memberRemove, { name: nameOf(member) })} data-testid="ai-member-remove"><XIcon class="size-4" aria-hidden="true" /></Button>
        </li>
      {/each}
    </ol>
  {/if}
  <p class="sr-only" aria-live="polite">{moved}</p>
  <Select.Root type="single" value="" disabled={left.length === 0 || members.length >= AI_LIMITS.members} onValueChange={(next) => { if (next && !members.includes(next)) members = [...members, next]; }}>
    <Select.Trigger {id} class="tap-target w-full" aria-invalid={bad || undefined} aria-describedby={described} data-testid="ai-member-add">{left.length === 0 ? form.memberAll : form.memberAdd}</Select.Trigger>
    <Select.Content>
      {#each left as other (other.key)}<Select.Item class="pointer-coarse:min-h-11" value={other.key} label={other.label}><SelectName text={other.enabled ? other.label : `${other.label} (${copy.off})`} wrap /></Select.Item>{/each}
    </Select.Content>
  </Select.Root>
{/snippet}

<div class="flex h-full min-h-0 flex-col" data-testid="ai-editor" data-pdmux-inline-editor>
  <div class="border-line-soft flex h-11 shrink-0 items-center gap-1 border-b ps-1 pe-4 text-ui">
    <Button variant="ghost" size="icon" class="pointer-coarse:size-11" onclick={onClose} disabled={saving} aria-label={copy.title} data-testid="ai-editor-back"><ChevronLeftIcon class="size-4" aria-hidden="true" /></Button>
    <h3 bind:this={head} tabindex="-1" class="min-w-0 flex-1 truncate font-medium outline-none" title={first?.label}>{first ? fmt(copy.edit, { name: first.label }) : heading}</h3>
    {#if first}<Button variant="ghost" size="sm" class="tap-target text-status-danger shrink-0" disabled={saving} onclick={() => { if (row) onDelete(row); }} data-testid="ai-delete"><Trash2Icon class="size-4" aria-hidden="true" />{form.delete}</Button>{/if}
  </div>
  <form id="ai-form" bind:this={formElement} class="grid min-h-0 flex-1 grid-cols-1 content-start gap-4 overflow-y-auto p-4 sm:px-6" novalidate onsubmit={save}>
    {#if failure}<p class="border-status-danger/40 bg-status-danger/5 text-status-danger rounded-md border p-2 text-ui" role="alert" data-testid="ai-failure">{failure}</p>{/if}
    {#if row?.programMissing}<p class="text-status-danger text-ui" data-testid="ai-program-missing">{copy.programMissingWhy}</p>{/if}
    {#if row && rest}
      <div class="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1" data-testid="ai-resting">
        <p class="min-w-0 flex-1 basis-48 text-ui"><span class="text-status-warning font-medium">{rest}</span> {copy.restingWhy}</p>
        <Button variant="outline" size="sm" class="tap-target" onclick={() => { if (row) onWake(row); }} data-testid="ai-wake">{copy.wake}</Button>
      </div>
    {/if}
    <div class="grid min-w-0 gap-4 sm:grid-cols-2">
      {@render field("label", "ai-label", form.label, labelInput)}
      {@render field("key", "ai-key", form.key, keyInput, first ? null : form.keyFormat)}
    </div>
    {#if kind === "ai"}
      {@render field("program", "ai-program", form.program, programInput)}
      {@render field("model", "ai-model", form.model, modelInput, null, form.modelHelp)}
      <div class="grid min-w-0 gap-4 sm:grid-cols-2">
        {@render field("effort", "ai-effort", form.effort, effortInput)}
        {@render field("maxConcurrent", "ai-maxConcurrent", form.max, maxInput, form.maxFormat)}
      </div>
      <p class="border-line-soft bg-surface rounded-md border p-3 text-ui" data-testid="ai-vendor">{form.vendor}</p>
    {:else}
      {@render field("members", "ai-members", form.members, membersInput, form.membersFormat)}
      {@render field("minLeftPct", "ai-minLeftPct", form.minLeft, minLeftInput, form.minLeftFormat, form.minLeftHelp)}
      <div class="grid min-w-0 gap-4 sm:grid-cols-2">
        {@render field("whenBusy", "ai-whenBusy", form.whenBusy, busyInput)}
        {@render field("whenNone", "ai-whenNone", form.whenNone, noneInput)}
      </div>
    {/if}
  </form>
  <div class="border-line-soft flex shrink-0 items-center justify-end gap-2 border-t px-5 py-3 max-[899px]:pb-[calc(0.75rem+env(safe-area-inset-bottom))] max-[899px]:[&>*]:h-11 max-[899px]:[&>*]:flex-1" data-pdmux-popup-footer>
    <Button variant="outline" onclick={onClose} disabled={saving} data-testid="ai-cancel">{form.cancel}</Button>
    <Button type="submit" form="ai-form" disabled={saving} data-testid="ai-save">{saving ? form.saving : form.save}</Button>
  </div>
</div>
