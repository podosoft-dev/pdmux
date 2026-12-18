/**
 * How often open connections are asked again whether their person may still use them. A change of
 * membership is announced at once, but that announcement is best effort, so this bounds how long a
 * lost one leaves a connection open: one interval and one check, inside five seconds.
 */
export const ACCESS_RECHECK_MS = 3_000;

/** Runs one check of every open connection: now, and every interval. */
export interface AccessWatch {
  start(): void;
  stop(): void;
  /** Checks now. A check already running is not started twice; the next interval follows it. */
  now(): Promise<void>;
}

export function accessWatch(check: () => Promise<void>, intervalMs = ACCESS_RECHECK_MS): AccessWatch {
  let timer: ReturnType<typeof setInterval> | null = null;
  let running: Promise<void> | null = null;
  const now = (): Promise<void> => {
    running ??= check().finally(() => { running = null; });
    return running;
  };
  return {
    start(): void {
      timer ??= setInterval(() => { now().catch(() => undefined); }, intervalMs);
    },
    stop(): void {
      if (timer) clearInterval(timer);
      timer = null;
    },
    now,
  };
}
