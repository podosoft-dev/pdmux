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
  /** The runtime ended, or failed to start, too often: no further attempt is made. */
  gaveUp: () => void;
  quitting: () => boolean;
  failed: (action: string, error: unknown) => void;
  delay?: (ms: number) => Promise<void>;
}

const MAX_ATTEMPTS = 3;
const FIRST_DELAY_MS = 1_000;

export class RuntimeRecovery {
  private attempts = 0;
  private restarting = false;
  /** A process of the NEW runtime ended before `restart` had answered: the address it answers is dead. */
  private endedAgain = false;
  /** Moves with every restart that succeeded: the steps of an earlier one stop, or they would load its dead address. */
  private turn = 0;
  private readonly delay: (ms: number) => Promise<void>;

  constructor(private readonly options: RuntimeRecoveryOptions) {
    this.delay = options.delay ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  }

  /** A process of the runtime ended. Both may end at once: one restart replaces them both. */
  async exited(): Promise<void> {
    if (this.restarting) { this.endedAgain = true; return; }
    this.restarting = true;
    let webUrl: string | undefined;
    try { webUrl = await this.restarted(); } finally { this.restarting = false; }
    if (this.options.quitting()) return;
    if (webUrl === undefined) { this.options.gaveUp(); return; }
    const turn = ++this.turn;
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
      } catch (error) { if (!this.options.quitting()) this.options.failed("Restart desktop runtime", error); }
    }
    return undefined;
  }
}
