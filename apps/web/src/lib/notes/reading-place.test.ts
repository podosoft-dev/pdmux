import { describe, expect, it } from "vitest";
import { ReadingPlace } from "./reading-place";

/** A box as a browser has it: it never scrolls further than its end. */
function boxOf(size: { width: number; height: number; all: number }) {
  let top = 0;
  return {
    clientWidth: size.width,
    clientHeight: size.height,
    scrollHeight: size.all,
    get scrollTop() {
      return top;
    },
    set scrollTop(to: number) {
      top = Math.max(0, Math.min(to, this.scrollHeight - this.clientHeight));
    },
    querySelectorAll: () => [],
    querySelector: () => null,
    getBoundingClientRect: () => ({ top: 0 }),
  };
}

function atEnd() {
  const box = boxOf({ width: 402, height: 404, all: 639 });
  const told: boolean[] = [];
  const place = new ReadingPlace("data-pdmux-item", (follows) => told.push(follows));
  place.box = box as unknown as HTMLElement;
  place.toEnd();
  return { box, place, told };
}

// The numbers are those of an iPhone that was turned, iOS 27.
describe("the place of a person in a thread", () => {
  it("[TC-PDCOORD-429] a browser that moves a resized box before it tells the size does not end the following", () => {
    const { box, place, told } = atEnd();
    expect(box.scrollTop).toBe(235);
    Object.assign(box, { clientWidth: 750, clientHeight: 84, scrollHeight: 571 });
    box.scrollTop = 111;
    expect(place.scrolled()).toBe(false);
    expect(place.follows).toBe(true);
    expect(box.scrollTop).toBe(571 - 84);
    expect(told.at(-1)).toBe(true);
  });

  it("[TC-PDCOORD-429] nor does it where the thread is drawn again in between", () => {
    const { box, place } = atEnd();
    Object.assign(box, { clientWidth: 750, clientHeight: 84, scrollHeight: 571 });
    box.scrollTop = 111;
    place.hold()();
    expect(box.scrollTop).toBe(571 - 84);
  });

  it("[TC-PDCOORD-429] a person who went up stays there when the size changes", () => {
    const { box, place } = atEnd();
    box.scrollTop = 60;
    expect(place.scrolled()).toBe(true);
    expect(place.follows).toBe(false);
    Object.assign(box, { clientHeight: 300 });
    box.scrollTop = 50;
    place.scrolled();
    expect(place.follows).toBe(false);
    expect(box.scrollTop).toBe(50);
  });
});
