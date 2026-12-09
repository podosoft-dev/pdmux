<script lang="ts">
  /**
   * Which AI CLIs this host has, and which account each one bills to.
   *
   * The versions are the agent's report (`aiPrograms`, looked up on a terminal's
   * PATH at connect and hourly); the account labels are typed here. A label is the
   * only way the dashboard learns which subscription a CLI uses unless its usage
   * source names one: the account id sits beside the CLI's token, and nothing reads
   * that file.
   *
   * ⚠ "NOT REPORTED" IS NOT "NOT FOUND". `aiPrograms: null` is an agent that has not
   * said — older than the field, or its first look still on the way — and the rows
   * must not claim the CLIs are missing.
   *
   * Inside the settings dialog the labels are one more draft of it: its Save and OK
   * write them, Cancel and Escape drop them, like every other field there. The card's
   * own button is only for a page with no dialog around it.
   */
  import InfoHint from "./info-hint.svelte";
  import { Badge } from "#lib/components/ui/badge/index.js";
  import { Button } from "#lib/components/ui/button/index.js";
  import { Input } from "#lib/components/ui/input/index.js";
  import { Label } from "#lib/components/ui/label/index.js";
  import * as Card from "#lib/components/ui/card/index.js";
  import { toast } from "svelte-sonner";
  import { onMount, untrack } from "svelte";
  import { useSettings } from "#lib/settings/settings-state.svelte.js";
  import { ACCOUNT_LABEL_MAX, AI_PROGRAM_IDS, aiProgramName, normalizeAccountLabels } from "@pdmux/core";
  import type { AiProgram, AiPrograms } from "@pdmux/protocol";
  import { fmt, formatDateTime, getI18n } from "#lib/i18n/index.js";
  import { hostsApi } from "../api";
  import { causeMessage } from "../wording";
  import type { HostView } from "../types";

  let {
    hostId,
    aiPrograms = null,
    accountLabels = {},
    canManage = false,
    onSaved,
  }: {
    hostId: string;
    aiPrograms?: AiPrograms | null;
    accountLabels?: Record<string, string>;
    canManage?: boolean;
    onSaved?: (host: HostView) => void;
  } = $props();

  const i18n = getI18n();
  const settings = useSettings();

  interface ProgramRow {
    id: string;
    name: string;
    found: AiProgram | null;
  }

  /** The built-in profiles first, then anything else the agent or a label names. */
  const rows = $derived.by((): ProgramRow[] => {
    const ids: string[] = [...AI_PROGRAM_IDS];
    for (const program of aiPrograms?.programs ?? []) if (!ids.includes(program.id)) ids.push(program.id);
    for (const id of Object.keys(accountLabels)) if (!ids.includes(id)) ids.push(id);
    return ids.map((id) => ({
      id,
      name: aiProgramName(id),
      found: aiPrograms?.programs.find((program) => program.id === id) ?? null,
    }));
  });

  /**
   * The draft follows the server until somebody types: the feed re-reads the host
   * every few seconds, and overwriting a half-typed label with the stored one would
   * eat keystrokes.
   */
  let draft = $state<Record<string, string>>(untrack(() => ({ ...accountLabels })));
  let dirty = $state(false);
  let saving = $state(false);
  let draftHost = untrack(() => hostId);
  $effect(() => {
    const stored = accountLabels;
    // Another host's labels are never this host's half-typed edit.
    if (hostId !== draftHost) {
      draftHost = hostId;
      dirty = false;
    }
    if (!untrack(() => dirty)) draft = { ...stored };
  });

  function status(row: ProgramRow): string {
    if (!aiPrograms) return i18n.t.dash.aiPrograms.unknown;
    if (!row.found) return i18n.t.dash.aiPrograms.notFound;
    return row.found.version ?? i18n.t.dash.aiPrograms.noVersion;
  }

  async function save(): Promise<boolean> {
    saving = true;
    try {
      const labels: Record<string, string> = {};
      for (const row of rows) labels[row.id] = (draft[row.id] ?? "").trim();
      const saved = await hostsApi.update(hostId, { accountLabels: labels });
      dirty = false;
      draft = { ...normalizeAccountLabels(saved.accountLabels ?? labels) };
      // The dialog says "saved" itself; a second voice would repeat it.
      if (!settings) toast.success(i18n.t.dash.aiPrograms.saved);
      onSaved?.(saved);
      return true;
    } catch (error) {
      toast.error(causeMessage(error, i18n.t));
      return false;
    } finally {
      saving = false;
    }
  }

  onMount(() =>
    settings?.register(`host-ai-accounts:${hostId}`, {
      get dirty() { return dirty; },
      get valid() { return true; },
      get busy() { return saving; },
      reset() {
        dirty = false;
        draft = { ...accountLabels };
      },
      save,
    }),
  );
</script>

<Card.Root class="shrink-0" data-testid="host-ai-programs">
  <Card.Header>
    <Card.Title class="flex items-center gap-1">{i18n.t.dash.aiPrograms.title}<InfoHint label={i18n.t.dash.aiPrograms.title} text={i18n.t.dash.aiPrograms.hint} /></Card.Title>
    <Card.Description data-testid="host-ai-programs-checked">
      {aiPrograms ? fmt(i18n.t.dash.aiPrograms.checked, { time: formatDateTime(new Date(aiPrograms.checkedAt * 1000)) }) : i18n.t.dash.aiPrograms.notReported}
    </Card.Description>
  </Card.Header>
  <Card.Content>
    <form
      class="space-y-3"
      onsubmit={(event) => {
        event.preventDefault();
        // Enter in a field means what the dialog's Save means, where there is one.
        void (settings ? settings.save() : save());
      }}
    >
      <ul class="divide-y">
        {#each rows as row (row.id)}
          <li class="grid gap-2 py-2 first:pt-0 sm:grid-cols-[minmax(0,14rem)_minmax(0,1fr)] sm:items-center" data-testid="host-ai-program" data-program={row.id}>
            <div class="min-w-0">
              <Label for={`ai-account-${row.id}`} class="text-sm font-medium">{row.name}</Label>
              <div class="text-muted-foreground flex flex-wrap items-center gap-x-2 text-xs">
                <span class="truncate" data-testid="host-ai-program-version">{status(row)}</span>
                {#if row.found?.models?.length}
                  <Badge variant="secondary" class="text-[0.6875rem]">{fmt(i18n.t.dash.aiPrograms.models, { count: row.found.models.length })}</Badge>
                {/if}
              </div>
            </div>
            <Input
              id={`ai-account-${row.id}`}
              class="min-w-0"
              value={draft[row.id] ?? ""}
              maxlength={ACCOUNT_LABEL_MAX}
              placeholder={i18n.t.dash.aiPrograms.accountPlaceholder}
              aria-label={fmt(i18n.t.dash.aiPrograms.accountFor, { program: row.name })}
              disabled={!canManage || saving}
              autocomplete="off"
              data-testid="host-ai-account"
              oninput={(event) => {
                draft = { ...draft, [row.id]: event.currentTarget.value };
                dirty = true;
              }}
            />
          </li>
        {/each}
      </ul>
      {#if canManage && !settings}
        <div class="flex justify-end">
          <Button type="submit" size="sm" disabled={!dirty || saving} data-testid="host-ai-accounts-save">{i18n.t.dash.aiPrograms.save}</Button>
        </div>
      {/if}
    </form>
  </Card.Content>
</Card.Root>
