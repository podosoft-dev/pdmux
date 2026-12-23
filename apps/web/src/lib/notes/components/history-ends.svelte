<script lang="ts">
  import ServerIcon from "@lucide/svelte/icons/server";
  import SquareTerminalIcon from "@lucide/svelte/icons/square-terminal";
  import PopupIcon from "#lib/components/popup-icon.svelte";
  import { Label } from "#lib/components/ui/label/index.js";
  import * as Select from "#lib/components/ui/select/index.js";
  import { getI18n } from "#lib/i18n/index.js";
  import { changeEnd, endChoices } from "../history-ends";
  import { noteTimes } from "../note-times";
  import type { HistoryFilters, HistorySession } from "../types";

  let { fromSessions, toSessions, filters, onchange }: {
    fromSessions: HistorySession[];
    toSessions: HistorySession[];
    filters: HistoryFilters;
    onchange: (filters: HistoryFilters) => void;
  } = $props();

  const i18n = getI18n();
  const copy = $derived(i18n.t.notes.ends);
  const times = $derived(noteTimes(i18n.locale));
  const sides = $derived([
    { host: "fromHost", session: "fromSession", ends: fromSessions },
    { host: "toHost", session: "toSession", ends: toSessions },
  ] as const);
  const all = "*";
</script>

<div class="@container min-w-0">
  <div class="grid grid-cols-2 gap-2 @xl:grid-cols-4">
    {#each sides as side (side.host)}
      {@const options = endChoices(side.ends, filters[side.host], i18n.t.notes.endedSession, times.full)}
      {#each [side.host, side.session] as field (field)}
        {@const isHost = field === side.host}
        {@const items = isHost ? options.hosts : options.sessions}
        {@const value = filters[field] ?? all}
        {@const shown = value === all ? copy.all : items.find((item) => item.value === value)?.label ?? copy.unavailable}
        {@const id = `history-${field}`}
        <div class="grid min-w-0 gap-1">
          <Label for={id} class="text-muted-foreground text-xs">{copy[field]}</Label>
          <Select.Root
            type="single"
            {value}
            onValueChange={(next) => onchange(changeEnd(filters, field, next === all ? undefined : next, side.ends))}
          >
            <Select.Trigger {id} size="sm" class="tap-target w-full min-w-0" data-testid={id} title={shown}>
              <bdi class="truncate">{shown}</bdi>
            </Select.Trigger>
            <Select.Content class="max-w-[min(24rem,90vw)]">
              {#each [{ value: all, label: copy.all }, ...items] as option (option.value)}
                <Select.Item value={option.value} label={option.label} class="pointer-coarse:min-h-11">
                  <PopupIcon icon={isHost ? ServerIcon : SquareTerminalIcon} />
                  <bdi class="wrap-anywhere whitespace-normal">{option.label}</bdi>
                </Select.Item>
              {/each}
            </Select.Content>
          </Select.Root>
        </div>
      {/each}
    {/each}
  </div>
</div>
