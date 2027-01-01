/**
 * Starting the local runtime again after one of its processes ended, and moving the window to it.
 *
 * ⚠ THE NEW RUNTIME HAS ANOTHER ADDRESS (its ports are allocated at every start), so a window that is not
 * moved shows a page whose server is gone. The steps before that once waited for the PDMux server: with
 * the server away the first one failed, the rest were skipped, and the window stayed dead.
 */
export interface RecoveryStep {
  /** For the log when it fails: what was being done. */
  action: string;
  run: () => unknown;
}

/** What the app does with a restarted runtime; `recoverySteps` decides the order. */
export interface RecoveryParts {
  follow: () => unknown;
  signIn: () => unknown;
  resumeServer: () => unknown;
  openWindow: () => unknown;
  startAgent: () => unknown;
  reconcileLink: () => unknown;
}

/**
 * The address first: the navigation and permission rules and every request of the page compare with it. The
 * local sign-in before the page, which needs its cookie.
 *
 * ⚠ THE WINDOW BEFORE THE LOCAL AGENT. Starting the agent is a file check, several requests and a process;
 * while it was slow, the person looked at a page whose server was gone. Nothing of the window needs it.
 */
export function recoverySteps(parts: RecoveryParts): readonly RecoveryStep[] {
  return [
    { action: "Follow the restarted runtime", run: parts.follow },
    { action: "Sign in to the restarted runtime", run: parts.signIn },
    { action: "Resume the server connection", run: parts.resumeServer },
    { action: "Open the restarted runtime", run: parts.openWindow },
    { action: "Start the local agent again", run: parts.startAgent },
    { action: "Reconcile the server link", run: parts.reconcileLink },
  ];
}

export interface RuntimeRecoveryOptions {
  /** Starts the runtime again and answers its new address. */
  restart: () => Promise<string>;
  /** Everything that follows the new address, in order. Each runs whatever became of the one before it. */
  steps: (webUrl: string) => readonly RecoveryStep[];
  /**
   * The runtime ended, or failed to start, too often in a row; `why` is how it ended last. Answers whether the
   * person wants it tried again. Until then nothing is started and no address is opened.
   */
  gaveUp: (why: string) => boolean | Promise<boolean>;
  quitting: () => boolean;
  failed: (action: string, error: unknown) => void;
  delay?: (ms: number) => Promise<void>;
  /** Milliseconds of a clock that nobody sets. */
  now?: () => number;
}

const MAX_ATTEMPTS = 3;
/** A runtime that ran this long was well: what ends it then is a new failure, and the attempts count anew. */
export const RAN_WELL_MS = 5 * 60_000;
const FIRST_DELAY_MS = 1_000;

/** The part of a BrowserWindow a question needs. */
export interface AskingWindow { isDestroyed(): boolean; isMinimized(): boolean; restore(): void; show(): void }

/**
 * The window to ask over, on the screen. ⚠ A QUESTION OVER A WINDOW THAT IS HIDDEN IN THE TRAY IS HIDDEN WITH IT, and
 * nothing goes on until it is answered. Undefined: there is no window, and the question stands alone.
 */
export function windowToAsk<Window extends AskingWindow>(window: Window | undefined): Window | undefined {
  if (!window || window.isDestroyed()) return undefined;
  if (window.isMinimized()) window.restore();
  window.show();
  return window;
}

export class RuntimeRecovery {
  private attempts = 0;
  private restarting = false;
  /** A process of the NEW runtime ended before `restart` had answered: the address it answers is dead. */
  private endedAgain = false;
  /** Moves whenever the runtime ends: the steps of its start stop, or they would load its dead address. */
  private turn = 0;
  private startedAt = 0;
  private why = "";
  private readonly delay: (ms: number) => Promise<void>;
  private readonly now: () => number;

  constructor(private readonly options: RuntimeRecoveryOptions) {
    this.now = options.now ?? (() => performance.now());
    this.delay = options.delay ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  }

  /**
   * A process of the runtime ended, and `why` says which and how. Both may end at once: one restart replaces them both.
   *
   * ⚠ THE STEPS OF THE LAST RESTART STOP HERE, and not only when a next one succeeds: after the last attempt there
   * is none, and a step that was still to come opened the address of the runtime that had just ended.
   */
  async exited(why = ""): Promise<void> {
    this.why = why;
    if (this.restarting) { this.endedAgain = true; return; }
    this.turn += 1;
    if (this.now() - this.startedAt >= RAN_WELL_MS) this.attempts = 0;
    this.restarting = true;
    let webUrl: string | undefined;
    try {
      webUrl = await this.restarted();
      while (webUrl === undefined && !this.options.quitting() && await this.options.gaveUp(this.why)) {
        this.attempts = 0;
        webUrl = await this.restarted();
      }
    } finally { this.restarting = false; }
    if (this.options.quitting() || webUrl === undefined) return;
    this.startedAt = this.now();
    const turn = this.turn;
    for (const step of this.options.steps(webUrl)) {
      if (turn !== this.turn || this.options.quitting()) return;
      try { await step.run(); } catch (error) { this.options.failed(step.action, error); }
    }
  }

  private async restarted(): Promise<string | undefined> {
    while (!this.options.quitting() && this.attempts < MAX_ATTEMPTS) {
      const wait = FIRST_DELAY_MS * 2 ** this.attempts;
      this.attempts += 1;
      await this.delay(wait);
      if (this.options.quitting()) break;
      // What ended up to here was the old runtime, which this restart replaces.
      this.endedAgain = false;
      try {
        const webUrl = await this.options.restart();
        if (!this.endedAgain) return webUrl;
      } catch (error) {
        if (this.options.quitting()) break;
        this.why = error instanceof Error ? error.message : String(error);
        this.options.failed("Restart desktop runtime", error);
      }
    }
    return undefined;
  }
}
