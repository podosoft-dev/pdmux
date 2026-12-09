export type JobState = "waiting" | "active" | "completed" | "failed" | string;

export interface JobInput {
  id: string;
  name: string;
  data: Record<string, unknown>;
}

export interface JobSnapshot {
  id: string;
  state: JobState;
  result: unknown;
}

export type JobProcessor = (job: JobInput) => unknown | Promise<unknown>;

export interface RepeatJobOptions {
  id: string;
  cron: string;
  intervalMs: number;
}

/** Runs pdmux's maintenance jobs on a schedule. */
export interface JobProvider {
  /** Runs `processor` for the named job in this process, where the provider runs jobs itself. */
  register(queue: string, name: string, processor: JobProcessor): void;
  /** Schedules the job. It returns at once and never waits for the provider's backend. */
  repeat(queue: string, name: string, data: Record<string, unknown>, options: RepeatJobOptions): void;
  close(): Promise<void>;
}

interface LocalJob extends JobSnapshot {
  data: Record<string, unknown>;
  name: string;
}

function processorKey(queue: string, name: string): string {
  return `${queue}:${name}`;
}

export interface LocalJobProviderOptions {
  /**
   * When a repeating job first runs after `repeat()`. The interval alone is not enough:
   * the desktop shell rarely stays open for a whole day, and a daily job that waited a
   * full interval after every start never ran.
   */
  firstRunDelayMs?: number;
  /** Finished jobs kept for `get()`; older ones are dropped so a long run does not grow. */
  retainFinished?: number;
}

const DEFAULT_FIRST_RUN_DELAY_MS = 60_000;
const DEFAULT_RETAIN_FINISHED = 100;

export class LocalJobProvider implements JobProvider {
  private readonly jobs = new Map<string, LocalJob>();
  private readonly finished: string[] = [];
  private readonly processors = new Map<string, JobProcessor>();
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly firstRunDelayMs: number;
  private readonly retainFinished: number;
  private closed = false;

  constructor(options: LocalJobProviderOptions = {}) {
    this.firstRunDelayMs = Math.max(0, options.firstRunDelayMs ?? DEFAULT_FIRST_RUN_DELAY_MS);
    this.retainFinished = Math.max(0, options.retainFinished ?? DEFAULT_RETAIN_FINISHED);
  }

  enqueue(queue: string, name: string, data: Record<string, unknown>): Promise<JobSnapshot> {
    if (this.closed) return Promise.reject(new Error("Local job provider is closed"));
    const id = crypto.randomUUID();
    const job: LocalJob = { id, name, data, state: "waiting", result: null };
    this.jobs.set(`${queue}:${id}`, job);
    queueMicrotask(() => { void this.process(queue, job); });
    return Promise.resolve(this.snapshot(job));
  }

  get(queue: string, id: string): Promise<JobSnapshot | null> {
    const job = this.jobs.get(`${queue}:${id}`);
    return Promise.resolve(job ? this.snapshot(job) : null);
  }

  register(queue: string, name: string, processor: JobProcessor): void {
    this.processors.set(processorKey(queue, name), processor);
  }

  /**
   * Runs the job once shortly after the start, then every `intervalMs`. The cron
   * expression is for BullMQ; this process has no schedule that outlives it, so it
   * catches up on start instead of waiting for a time of day it may never reach.
   */
  repeat(queue: string, name: string, data: Record<string, unknown>, options: RepeatJobOptions): void {
    if (this.timers.has(options.id) || this.closed) return;
    const run = (delayMs: number): void => {
      const timer = setTimeout(() => {
        if (this.closed) return;
        void this.enqueue(queue, name, data).catch(() => undefined);
        run(options.intervalMs);
      }, delayMs);
      timer.unref?.();
      this.timers.set(options.id, timer);
    };
    run(Math.min(this.firstRunDelayMs, options.intervalMs));
  }

  close(): Promise<void> {
    this.closed = true;
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    return Promise.resolve();
  }

  private async process(queue: string, job: LocalJob): Promise<void> {
    const processor = this.processors.get(processorKey(queue, job.name));
    if (!processor) {
      job.state = "failed";
      job.result = { error: `No local processor is registered for ${queue}:${job.name}` };
      this.retire(`${queue}:${job.id}`);
      return;
    }
    job.state = "active";
    try {
      job.result = await processor({ id: job.id, name: job.name, data: job.data });
      job.state = "completed";
    } catch (error) {
      job.result = { error: error instanceof Error ? error.message : String(error) };
      job.state = "failed";
    }
    this.retire(`${queue}:${job.id}`);
  }

  /** Keeps the newest `retainFinished` finished jobs, like BullMQ's removeOnComplete. */
  private retire(key: string): void {
    this.finished.push(key);
    while (this.finished.length > this.retainFinished) {
      const oldest = this.finished.shift();
      if (oldest) this.jobs.delete(oldest);
    }
  }

  private snapshot(job: LocalJob): JobSnapshot {
    return { id: job.id, state: job.state, result: job.result };
  }
}
