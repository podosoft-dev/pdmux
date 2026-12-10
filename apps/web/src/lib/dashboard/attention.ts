/**
 * The attention hue: what asks the person to act — an approval waiting, a session that
 * needs an answer. One hue for the count, the status word and the KPI that point at it, so
 * "needs you" reads the same wherever it appears (TC-PDWEB-068).
 *
 * amber-700 under white and amber-400 under black keep the words at least 4.5:1 in both
 * themes; the spec measures the rendered colours. The earlier amber-600 under white was
 * 3.2:1, and the primary colour read as a plain label: black in light, white in dark.
 */
export const ATTENTION_FILL = "bg-amber-700 text-white dark:bg-amber-400 dark:text-black";

/** The same hue as text or an icon on a card: amber-700 on a light one, amber-400 on a dark one. */
export const ATTENTION_TEXT = "text-amber-700 dark:text-amber-400";
