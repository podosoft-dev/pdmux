/**
 * The attention hue: what asks the person to act — an approval waiting, a session that
 * needs an answer. One hue for the count, the status word and the KPI that point at it, so
 * "needs you" reads the same wherever it appears (TC-PDWEB-068).
 *
 * The colours are the design tokens `--attention`/`--attention-foreground` (the one solid
 * badge that calls a person) and `--status-warning` (the same meaning as text); both clear
 * 4.5:1 in both themes, and the spec measures the rendered colours. The earlier amber-600
 * under white was 3.2:1, and the primary colour read as a plain label: black in light,
 * white in dark.
 */
export const ATTENTION_FILL = "bg-attention text-attention-foreground";

/** The same meaning as text or an icon on a card: the warning status colour. */
export const ATTENTION_TEXT = "text-status-warning";
