/**
 * How long the card of a step that ended stays while the run goes on with no step under way. The next step was there 0.3
 * to 1.8 seconds after the last one ended (measured on a test stack, 2026-12-18).
 */
export const STEP_GAP_MS = 3_000;

/**
 * Keeps the card above a run's timeline through the gap between two steps.
 *
 * ⚠ THE API SAYS THAT A STEP ENDED BEFORE IT HAS MADE THE NEXT ONE, and an open page reads the run in between. Without this
 * the card goes and comes back at every step, and every line under it moves up and down with it. The card kept says the
 * step as it ended; it goes when no step follows, and at once when the run ends or is paused.
 */
export class BetweenSteps {
  /** The step whose card stays, or null. */
  kept = $state<string | null>(null);
  #last: string | null = null;
  #timer: ReturnType<typeof setTimeout> | undefined;

  /** `change`: takes the card away later, with what a person reads held in its place. */
  constructor(private readonly change: (apply: () => void) => void) {}

  /** After each read of the run: the step its card is of, or null, and whether the run goes on with no step under way. */
  saw(on: string | null, between: boolean): void {
    this.stop();
    if (on !== null) this.#last = on;
    else if (!between) this.#last = null;
    this.kept = on === null ? this.#last : null;
    if (this.kept === null) return;
    this.#timer = setTimeout(() => {
      this.#last = null;
      this.change(() => (this.kept = null));
    }, STEP_GAP_MS);
  }

  stop(): void {
    clearTimeout(this.#timer);
  }
}
