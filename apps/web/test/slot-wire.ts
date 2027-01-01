type Frame = Record<string, unknown>;

/**
 * Lets a stand-in for the server's socket speak of slots. The relay opens every terminal under an id of its own;
 * what a test says of slot "s1" is meant for the terminal opened there last.
 */
export class SlotWire {
  private readonly ids = new Map<string, string>();

  /** A frame the relay sent, under its slot's id. */
  fromPage(data: string): Frame {
    const frame = JSON.parse(data) as Frame;
    const termId = String(frame.termId);
    const slotId = termId.replace(/-\d+$/, "");
    if (frame.type === "open") this.ids.set(slotId, termId);
    return { ...frame, termId: slotId };
  }

  /** A frame for the terminal of a slot, as the server sends it. */
  toPage(frame: unknown): { data: string } {
    const { termId, ...rest } = frame as Frame;
    return { data: JSON.stringify({ ...rest, termId: this.ids.get(String(termId)) ?? termId }) };
  }
}
