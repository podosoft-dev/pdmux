import { notesApi } from "./api";
import { nudgeFailure, nudgeOutcome, UNSURE, type NudgeDispatch, type NudgeOutcome } from "./note-nudge";
import type { NoteSessionRef } from "./types";

export interface NudgeCalls {
  ask(ref: NoteSessionRef): Promise<NudgeDispatch>;
  dispatch(id: string): Promise<NudgeDispatch>;
}

/** How often and how long the page asks what became of one the server had no answer for yet. The server gives up on its agent well before. */
const EVERY_MS = 2_000;
const TRIES = 45;

/** One person's request that one session reads its notes, from the press to the sentence about what came of it. */
export class SessionNudge {
  /** `asking` until the server answers; `sent` while it went out and nobody knows yet whether it arrived. */
  phase = $state<"none" | "asking" | "sent">("none");
  outcome = $state.raw<NudgeOutcome | null>(null);

  constructor(
    readonly ref: NoteSessionRef,
    private readonly calls: NudgeCalls = { ask: notesApi.nudge, dispatch: notesApi.dispatch },
    private readonly wait: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  ) {}

  /** What came of the last one is no longer about what waits now. */
  forget(): void {
    this.outcome = null;
  }

  async ask(): Promise<void> {
    if (this.phase !== "none") return;
    this.phase = "asking";
    this.outcome = null;
    this.outcome = await this.settle();
    this.phase = "none";
  }

  private async settle(): Promise<NudgeOutcome> {
    let dispatch: NudgeDispatch;
    try {
      dispatch = await this.calls.ask(this.ref);
    } catch (cause: unknown) {
      return nudgeFailure(cause);
    }
    for (let tries = 0; ; tries += 1) {
      const outcome = nudgeOutcome(dispatch);
      if (outcome) return outcome;
      if (tries >= TRIES) return UNSURE;
      this.phase = "sent";
      await this.wait(EVERY_MS);
      // A read that failed says nothing about the session: the next one may answer.
      dispatch = await this.calls.dispatch(dispatch.id).catch(() => dispatch);
    }
  }
}
