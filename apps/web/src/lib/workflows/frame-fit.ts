/**
 * How far a repeat frame's head folds to stay one line: 0 shows everything, 1 folds the status word to its icon,
 * 2 also shortens the pass count. The name shortens only after that, never below its minimum.
 *
 * ⚠ TWO SETTLES CAN RUN AT ONCE: the first draw and a resize each start one. Each counts on its own and takes a
 * token; one that is no longer the latest stops at its next look. Sharing one counter let the second add its fold
 * to the first's, from a measure taken before the first's fold was drawn, and fold a level too far.
 */
export interface HeadFit {
  /** Draws the head at this level. */
  set(level: number): void;
  /** Whether the name is cut at the level drawn now. */
  overflows(): boolean;
  /** Resolves once what `set` changed is drawn. */
  flush(): Promise<void>;
}

export const HEAD_FIT_MAX = 2;

export function headFitter(fit: HeadFit, max = HEAD_FIT_MAX): () => Promise<void> {
  let latest = 0;
  return async () => {
    const mine = ++latest;
    let level = 0;
    fit.set(level);
    await fit.flush();
    while (mine === latest && level < max && fit.overflows()) {
      level += 1;
      fit.set(level);
      await fit.flush();
    }
  };
}
