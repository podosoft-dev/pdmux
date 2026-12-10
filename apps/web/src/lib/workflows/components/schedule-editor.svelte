<script lang="ts">
  /**
   * A schedule trigger's settings as a person thinks of them: how often, and when, in
   * this browser's time zone. The definition still stores a cron and its zone; this
   * writes both, in UTC whenever that is exact (`storeSchedule`).
   *
   * ⚠ THE SHAPE IS READ BACK FROM THE STORED CRON ON EVERY CHANGE. Nothing here keeps a
   * second copy of the schedule, so the graph, the sheet and Save cannot disagree; the
   * only local state is "show the cron field" for a schedule the builder could draw.
   */
  import {
    nextScheduleRuns,
    SCHEDULE_HOUR_STEPS,
    SCHEDULE_MINUTE_STEPS,
    storeSchedule,
    viewSchedule,
    zoneObservesDst,
    type ScheduleKind,
    type ScheduleShape,
  } from "@pdmux/core";
  import { Input } from "#lib/components/ui/input/index.js";
  import { Label } from "#lib/components/ui/label/index.js";
  import * as Select from "#lib/components/ui/select/index.js";
  import * as ToggleGroup from "#lib/components/ui/toggle-group/index.js";
  import { fmt, getI18n } from "#lib/i18n/index.js";
  import { clockText, describeShape, describeView, weekdayText } from "../schedule-text";
  import { browserTimeZone, formatFlowWhen } from "../time";

  let {
    id,
    cron,
    timezone,
    disabled = false,
    onChange,
  }: {
    id: string;
    cron: string;
    timezone: string | undefined;
    disabled?: boolean;
    onChange: (next: { cron: string; timezone: string }) => void;
  } = $props();

  const i18n = getI18n();
  const copy = $derived(i18n.t.workflows.schedule);
  const zone = browserTimeZone();
  const view = $derived(viewSchedule(cron, timezone, zone));
  let advanced = $state(false);
  const kind = $derived<ScheduleKind | "cron">(advanced || !view.shape ? "cron" : view.shape.kind);
  const shape = $derived(view.shape);
  const next = $derived(cron.trim() === "" ? [] : nextScheduleRuns(cron, timezone, Date.now(), 3));
  const stored = $derived(view.zone);
  const KINDS: readonly (ScheduleKind | "cron")[] = ["minutes", "hours", "daily", "weekdays", "weekly", "monthly", "cron"];
  // Sunday last, as a week reads in both languages this app speaks.
  const WEEK = [1, 2, 3, 4, 5, 6, 0];

  function write(nextShape: ScheduleShape): void {
    const result = storeSchedule(nextShape, zone);
    onChange({ cron: result.cron, timezone: result.timezone });
  }

  /** The time a shape had, kept when the kind changes so a person does not lose it. */
  function timeOf(current: ScheduleShape | null): { hour: number; minute: number } {
    if (current && "hour" in current) return { hour: current.hour, minute: current.minute };
    if (current?.kind === "hours") return { hour: 9, minute: current.minute };
    return { hour: 9, minute: 0 };
  }

  function setKind(value: string): void {
    if (value === "cron") {
      advanced = true;
      return;
    }
    advanced = false;
    const at = timeOf(shape);
    switch (value as ScheduleKind) {
      case "minutes":
        return write({ kind: "minutes", every: 15, start: 0 });
      case "hours":
        return write({ kind: "hours", every: 1, start: 0, minute: at.minute });
      case "daily":
        return write({ kind: "daily", ...at });
      case "weekdays":
        return write({ kind: "weekdays", ...at });
      case "weekly":
        return write({ kind: "weekly", days: shape?.kind === "weekly" ? shape.days : [1], ...at });
      case "monthly":
        return write({ kind: "monthly", day: shape?.kind === "monthly" ? shape.day : 1, ...at });
    }
  }

  function setTime(raw: string): void {
    const match = /^(\d{1,2}):(\d{2})/.exec(raw);
    if (!match || !shape || !("hour" in shape)) return;
    write({ ...shape, hour: Number(match[1]), minute: Number(match[2]) });
  }

  function setCron(raw: string): void {
    const result = storeSchedule(raw.trim().replace(/\s+/g, " "), zone);
    onChange({ cron: result.cron, timezone: result.timezone });
  }

  const pad = (value: number): string => String(value).padStart(2, "0");
  const timeValue = $derived(shape && "hour" in shape ? `${pad(shape.hour)}:${pad(shape.minute)}` : "09:00");
  const sentence = $derived(cron.trim() === "" ? "" : kind !== "cron" && shape ? describeShape(shape, copy, i18n.locale) : describeView(view, copy, i18n.locale));
</script>

<div class="grid gap-3" data-testid="workflow-schedule">
  <div class="grid gap-1.5">
    <Label for={`${id}-kind`}>{copy.repeat}</Label>
    <Select.Root type="single" value={kind} {disabled} onValueChange={setKind}>
      <Select.Trigger id={`${id}-kind`} class="w-full" data-testid="workflow-schedule-kind">{copy.kinds[kind]}</Select.Trigger>
      <Select.Content>
        {#each KINDS as option (option)}<Select.Item value={option}>{copy.kinds[option]}</Select.Item>{/each}
      </Select.Content>
    </Select.Root>
  </div>

  {#if kind === "minutes" && shape?.kind === "minutes"}
    <div class="grid gap-1.5">
      <Label for={`${id}-every`}>{copy.every}</Label>
      <Select.Root type="single" value={String(shape.every)} {disabled} onValueChange={(value) => write({ kind: "minutes", every: Number(value), start: 0 })}>
        <Select.Trigger id={`${id}-every`} class="w-full" data-testid="workflow-schedule-every">{fmt(copy.minutesOption, { count: shape.every })}</Select.Trigger>
        <Select.Content>
          {#each SCHEDULE_MINUTE_STEPS as step (step)}<Select.Item value={String(step)}>{fmt(copy.minutesOption, { count: step })}</Select.Item>{/each}
        </Select.Content>
      </Select.Root>
    </div>
  {:else if kind === "hours" && shape?.kind === "hours"}
    <div class="grid grid-cols-2 gap-2">
      <div class="grid gap-1.5">
        <Label for={`${id}-every`}>{copy.every}</Label>
        <Select.Root type="single" value={String(shape.every)} {disabled} onValueChange={(value) => write({ ...shape, every: Number(value), start: 0 })}>
          <Select.Trigger id={`${id}-every`} class="w-full" data-testid="workflow-schedule-every">{fmt(copy.hoursOption, { count: shape.every })}</Select.Trigger>
          <Select.Content>
            {#each SCHEDULE_HOUR_STEPS as step (step)}<Select.Item value={String(step)}>{fmt(copy.hoursOption, { count: step })}</Select.Item>{/each}
          </Select.Content>
        </Select.Root>
      </div>
      <div class="grid gap-1.5">
        <Label for={`${id}-minute`}>{copy.minuteOfHour}</Label>
        <Input id={`${id}-minute`} type="number" inputmode="numeric" min={0} max={59} value={String(shape.minute)} {disabled}
          onchange={(event) => { const minute = Math.min(59, Math.max(0, Math.trunc(Number(event.currentTarget.value) || 0))); write({ ...shape, minute }); }} data-testid="workflow-schedule-minute" />
      </div>
    </div>
    {#if shape.every > 1}
      <div class="grid gap-1.5">
        <Label for={`${id}-start`}>{copy.startAt}</Label>
        <Select.Root type="single" value={String(shape.start)} {disabled} onValueChange={(value) => write({ ...shape, start: Number(value) })}>
          <Select.Trigger id={`${id}-start`} class="w-full">{clockText(shape.start, shape.minute, i18n.locale)}</Select.Trigger>
          <Select.Content>
            {#each Array.from({ length: shape.every }, (_, hour) => hour) as hour (hour)}<Select.Item value={String(hour)}>{clockText(hour, shape.minute, i18n.locale)}</Select.Item>{/each}
          </Select.Content>
        </Select.Root>
      </div>
    {/if}
  {:else if kind !== "cron" && shape && "hour" in shape}
    {#if shape.kind === "weekly"}
      <div class="grid gap-1.5">
        <Label>{copy.days}</Label>
        <ToggleGroup.Root type="multiple" variant="outline" size="sm" class="flex w-full flex-wrap" value={shape.days.map(String)} {disabled}
          onValueChange={(values: string[]) => { if (values.length > 0) write({ ...shape, days: values.map(Number) }); }} data-testid="workflow-schedule-days">
          {#each WEEK as day (day)}
            <ToggleGroup.Item value={String(day)} class="min-w-10 flex-1 pointer-coarse:h-11" aria-label={weekdayText(day, i18n.locale)}>{weekdayText(day, i18n.locale)}</ToggleGroup.Item>
          {/each}
        </ToggleGroup.Root>
      </div>
    {/if}
    <div class="grid gap-2 {shape.kind === 'monthly' ? 'grid-cols-2' : ''}">
      {#if shape.kind === "monthly"}
        <div class="grid gap-1.5">
          <Label for={`${id}-day`}>{copy.dayOfMonth}</Label>
          <Select.Root type="single" value={String(shape.day)} {disabled} onValueChange={(value) => write({ ...shape, day: Number(value) })}>
            <Select.Trigger id={`${id}-day`} class="w-full" data-testid="workflow-schedule-day">{fmt(copy.dayOption, { day: shape.day })}</Select.Trigger>
            <Select.Content class="max-h-72">
              {#each Array.from({ length: 31 }, (_, index) => index + 1) as day (day)}<Select.Item value={String(day)}>{fmt(copy.dayOption, { day })}</Select.Item>{/each}
            </Select.Content>
          </Select.Root>
        </div>
      {/if}
      <div class="grid gap-1.5">
        <Label for={`${id}-time`}>{copy.time}</Label>
        <Input id={`${id}-time`} type="time" step={60} value={timeValue} {disabled} onchange={(event) => setTime(event.currentTarget.value)} data-testid="workflow-schedule-time" />
      </div>
    </div>
  {:else}
    <div class="grid gap-1.5">
      <Label for={`${id}-cron`}>{copy.cron}</Label>
      <Input id={`${id}-cron`} class="font-mono" value={view.cron} placeholder="0 9 * * 1-5" {disabled} onchange={(event) => setCron(event.currentTarget.value)} data-testid="workflow-schedule-cron" />
      <p class="text-muted-foreground text-xs">{copy.cronHint}</p>
    </div>
  {/if}

  {#if sentence}
    <div class="bg-muted/50 grid gap-1 rounded-md border p-3 text-sm" data-testid="workflow-schedule-summary">
      <p class="font-medium" data-testid="workflow-schedule-sentence">{sentence}</p>
      {#if next === null}
        <p class="text-muted-foreground text-xs">{copy.nextUnknown}</p>
      {:else if next.length === 0}
        <p class="text-muted-foreground text-xs">{copy.noNext}</p>
      {:else}
        <p class="text-muted-foreground text-xs">{copy.next}</p>
        <ul class="grid gap-0.5 text-xs tabular-nums" data-testid="workflow-schedule-next">
          {#each next as at (at.getTime())}<li>{formatFlowWhen(at, i18n.locale)}</li>{/each}
        </ul>
      {/if}
    </div>
  {/if}
  <p class="text-muted-foreground text-xs" data-testid="workflow-schedule-zone">
    {#if !view.inViewZone}{fmt(copy.otherZone, { zone: stored })}
    {:else if timezone && timezone !== "UTC" && timezone === zone}{fmt(copy.keptZone, { zone })}
    {:else}{fmt(copy.zoneNote, { zone })}{/if}
    {#if zoneObservesDst(zone)} {copy.dstNote}{/if}
  </p>
</div>
