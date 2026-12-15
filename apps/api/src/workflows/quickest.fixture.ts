/**
 * The worst inputs of a masking rule are this long, and the quickest of three runs must stay under
 * `LINEAR_LIMIT_MS`. Measured 2026-12-15: a linear rule takes at most 5 ms for 64 KiB alone (67 ms as
 * the first test of a suite, 293 ms with builds beside it), and a quadratic one 0.45 s to 9 s. At four
 * times the length that is 20 ms against 7 s and more, so a busy machine fails no linear rule and a
 * quadratic one cannot pass.
 */
export const WORST_BYTES = 256 * 1024;
export const LINEAR_LIMIT_MS = 1_000;

export function quickest(run: () => void): number {
  let best = Number.POSITIVE_INFINITY;
  for (let time = 0; time < 3; time++) {
    const started = performance.now();
    run();
    best = Math.min(best, performance.now() - started);
  }
  return best;
}
