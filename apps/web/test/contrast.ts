import type { Locator } from "@playwright/test";

/**
 * The contrast of a text against what lies under it, as WCAG computes it: every colour painted and read back, since the
 * tokens are `oklch()`, with the opacity of everything the text stands in.
 */
export async function contrast(text: Locator): Promise<number> {
  return text.evaluate((element) => {
    type Colour = [number, number, number];
    const context = Object.assign(document.createElement("canvas"), { width: 1, height: 1 }).getContext("2d", { willReadFrequently: true })!;
    const rgba = (colour: string): [...Colour, number] => {
      context.clearRect(0, 0, 1, 1);
      context.fillStyle = colour;
      context.fillRect(0, 0, 1, 1);
      const [r = 0, g = 0, b = 0, a = 0] = context.getImageData(0, 0, 1, 1).data;
      return [r, g, b, a / 255];
    };
    const over = ([r, g, b, a]: [...Colour, number], under: Colour): Colour => [r * a + under[0] * (1 - a), g * a + under[1] * (1 - a), b * a + under[2] * (1 - a)];
    const around: HTMLElement[] = [];
    for (let one: HTMLElement | null = element as HTMLElement; one; one = one.parentElement) around.unshift(one);
    let under: Colour = [255, 255, 255];
    let opacity = 1;
    for (const one of around) {
      const style = getComputedStyle(one);
      opacity *= Number(style.opacity);
      const [r, g, b, a] = rgba(style.backgroundColor);
      under = over([r, g, b, a * opacity], under);
    }
    const [r, g, b, a] = rgba(getComputedStyle(element).color);
    const light = (colour: Colour): number => {
      const [red = 0, green = 0, blue = 0] = colour.map((part) => (part / 255 <= 0.04045 ? part / 255 / 12.92 : ((part / 255 + 0.055) / 1.055) ** 2.4));
      return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
    };
    const [one, two] = [light(over([r, g, b, a * opacity], under)), light(under)];
    return (Math.max(one, two) + 0.05) / (Math.min(one, two) + 0.05);
  });
}
