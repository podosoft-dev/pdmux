/**
 * Where a person is in a thread that fills its own box from the bottom.
 *
 * ⚠ WHAT ARRIVES NEVER MOVES WHAT A PERSON IS READING. At the end the box follows; anywhere else the
 * item they see stays where it is, whatever came under it, went above it or was read before it. The
 * box must switch the browser's own scroll anchoring off: Safari has none, and two of them would move
 * it twice.
 */

/** Close enough to the end to count as there: less than a note. */
const NEAR = 40;

export class ReadingPlace {
  box: HTMLElement | null = null;
  /** The end is on screen, so the box follows it. */
  follows = true;
  /** Where the box was when it was last moved or looked at. */
  private placed = -1;
  /** How large the box was then. */
  private size = "";

  constructor(
    /** The attribute that names one item of the thread. */
    private readonly attribute: string,
    /** The box was moved or looked at. */
    private readonly moved: (follows: boolean) => void = () => {},
  ) {}

  private put(box: HTMLElement): void {
    this.placed = box.scrollTop;
    this.size = `${box.clientWidth}x${box.clientHeight}`;
  }

  /**
   * The box followed its end, and has another size than when it was put there. ⚠ THE BROWSER MOVES IT THEN,
   * AND SAYS SO FIRST: turn a phone, and the scroll event of Safari on iOS comes before the new size is observed.
   */
  private reshaped(box: HTMLElement): boolean {
    return this.follows && this.placed >= 0 && this.size !== `${box.clientWidth}x${box.clientHeight}`;
  }

  /** Takes where the box is for where the person wants to be. */
  private judge(): void {
    const box = this.box;
    if (!box) return;
    this.put(box);
    this.follows = box.scrollHeight - box.scrollTop - box.clientHeight < NEAR;
  }

  /** Goes to the newest item. */
  toEnd(): void {
    const box = this.box;
    if (!box) return;
    box.scrollTop = box.scrollHeight;
    this.put(box);
    this.follows = true;
    this.moved(true);
  }

  /** A press on "older" is about the start, not the end. */
  release(): void {
    this.follows = false;
    this.moved(false);
  }

  /** Where an item's own words start: the lines over them, such as the day, go to an older item when one comes above. */
  private topOf(item: Element): number {
    return (item.querySelector(":scope > :not([data-pdmux-over])") ?? item).getBoundingClientRect().top;
  }

  /** The first item in view and where it is, so it can be put back there. */
  private first(): { id: string; top: number } | null {
    if (!this.box) return null;
    const edge = this.box.getBoundingClientRect().top;
    for (const element of this.box.querySelectorAll<HTMLElement>(`[${this.attribute}]`)) {
      if (element.getBoundingClientRect().bottom > edge) return { id: element.getAttribute(this.attribute) ?? "", top: this.topOf(element) };
    }
    return null;
  }

  /** Call before the list is drawn again; what it returns, after, puts the end or the same item back in its place. */
  hold(): () => void {
    // A scroll event comes a frame late, and an item can be first.
    const box = this.box;
    if (box?.clientHeight && this.placed >= 0 && box.scrollTop !== this.placed && !this.reshaped(box)) this.judge();
    const place = this.follows ? null : this.first();
    return () => {
      const box = this.box;
      if (!box) return;
      if (this.follows) return this.toEnd();
      const same = place && box.querySelector(`[${this.attribute}="${CSS.escape(place.id)}"]`);
      if (same) box.scrollTop += this.topOf(same) - place.top;
      this.judge();
      this.moved(this.follows);
    };
  }

  /** Call on the box's scroll event. Whether the person went up, away from the end: where the box was put is no such thing. */
  scrolled(): boolean {
    const was = this.placed;
    // The event of `toEnd` comes a frame late. What grew under the items since is not a person who scrolled away.
    if (this.follows && this.box?.scrollTop === was) return false;
    if (this.box?.clientHeight && this.reshaped(this.box)) {
      this.toEnd();
      return false;
    }
    this.judge();
    this.moved(this.follows);
    return !this.follows && this.placed < was;
  }

  /** The box shrinks when what is under it grows or a keyboard opens, and what is in it grows; its end stays in view. */
  observe(...grown: (Element | null | undefined)[]): () => void {
    if (!this.box) return () => {};
    const observer = new ResizeObserver(() => {
      if (this.follows) this.toEnd();
      else this.moved(false);
    });
    for (const element of [this.box, ...grown]) if (element) observer.observe(element);
    return () => observer.disconnect();
  }
}
