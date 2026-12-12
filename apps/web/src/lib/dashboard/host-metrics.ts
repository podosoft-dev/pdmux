/**
 * A host's four machine readings in the order every place draws them (the overview's host
 * cards, the host page, the phone's host panel), with the level each turns hot at.
 */
import { HOT_PCT, SWAP_HOT_PCT } from "@pdmux/core";
import type { ShellHostRow } from "./host-rows.svelte";

export interface HostMetric {
  key: "cpu" | "mem" | "swap" | "disk";
  label: string;
  pct: number | null | undefined;
  hint: string;
  hot: number;
}

export function hostMetrics(row: Pick<ShellHostRow, "resources">): HostMetric[] {
  const r = row.resources;
  return [
    { key: "cpu", label: "CPU", pct: r.cpuPct, hint: "", hot: HOT_PCT },
    { key: "mem", label: "MEM", pct: r.memPct, hint: r.memHint ?? "", hot: HOT_PCT },
    { key: "swap", label: "SWAP", pct: r.swapPct, hint: r.swapHint ?? "", hot: SWAP_HOT_PCT },
    { key: "disk", label: "DISK", pct: r.diskPct, hint: r.diskHint ?? "", hot: HOT_PCT },
  ];
}
