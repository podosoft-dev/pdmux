// Colour contrast for the design tokens (see docs/DESIGN.md).
//
// Parses the colour forms the theme uses (`#rgb`, `#rrggbb`, `oklch(L C H)`),
// mixes them the way CSS `color-mix(in oklab, …)` does, and measures the WCAG 2
// contrast ratio. The shipped tests use it to prove that every text colour
// reaches 4.5:1 on the surfaces it sits on, in light and dark and in every
// theme preset. Pure functions: no DOM, so it runs in a unit test.

/** Linear-light sRGB with alpha, each channel in 0..1. */
export interface LinearRgba {
  r: number;
  g: number;
  b: number;
  a: number;
}

interface Oklab {
  l: number;
  a: number;
  b: number;
  alpha: number;
}

/** The minimum contrast for body-size text (WCAG 2.2, 1.4.3 AA). */
export const MIN_TEXT_CONTRAST = 4.5;

function srgbToLinear(c: number): number {
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}

function linearToSrgb(c: number): number {
  const v = c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055;
  return Math.min(1, Math.max(0, v));
}

function oklabToLinear({ l, a, b, alpha }: Oklab): LinearRgba {
  const l_ = (l + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m_ = (l - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s_ = (l - 0.0894841775 * a - 1.291485548 * b) ** 3;
  return {
    r: 4.0767416621 * l_ - 3.3077115913 * m_ + 0.2309699292 * s_,
    g: -1.2684380046 * l_ + 2.6097574011 * m_ - 0.3413193965 * s_,
    b: -0.0041960863 * l_ - 0.7034186147 * m_ + 1.707614701 * s_,
    a: alpha,
  };
}

function linearToOklab({ r, g, b, a }: LinearRgba): Oklab {
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  return {
    l: 0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
    a: 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
    b: 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
    alpha: a,
  };
}

/** Parse `#rgb`, `#rrggbb`, `#rrggbbaa`, `oklch(L C H [/ A])`, `transparent`, `white`, `black`. */
export function parseColor(input: string): LinearRgba {
  const value = input.trim().toLowerCase();
  if (value === "transparent") return { r: 0, g: 0, b: 0, a: 0 };
  if (value === "white") return { r: 1, g: 1, b: 1, a: 1 };
  if (value === "black") return { r: 0, g: 0, b: 0, a: 1 };
  const hex = /^#([0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/.exec(value);
  if (hex?.[1]) {
    const digits = hex[1].length === 3 ? [...hex[1]].map((d) => d + d).join("") : hex[1];
    const channel = (i: number): number => Number.parseInt(digits.slice(i, i + 2), 16) / 255;
    return {
      r: srgbToLinear(channel(0)),
      g: srgbToLinear(channel(2)),
      b: srgbToLinear(channel(4)),
      a: digits.length === 8 ? channel(6) : 1,
    };
  }
  const oklch = /^oklch\(\s*([\d.]+)(%?)\s+([\d.]+)\s+([\d.]+)(?:deg)?\s*(?:\/\s*([\d.]+)(%?))?\s*\)$/.exec(value);
  if (oklch) {
    const l = Number(oklch[1]) / (oklch[2] ? 100 : 1);
    const c = Number(oklch[3]);
    const h = (Number(oklch[4]) * Math.PI) / 180;
    const alpha = oklch[5] === undefined ? 1 : Number(oklch[5]) / (oklch[6] ? 100 : 1);
    return oklabToLinear({ l, a: c * Math.cos(h), b: c * Math.sin(h), alpha });
  }
  throw new Error(`Unsupported colour: ${input}`);
}

/**
 * `color-mix(in oklab, <a> <percent>%, <b>)`: `percent` of `a`, the rest of `b`,
 * with premultiplied alpha as CSS specifies.
 */
export function mixOklab(a: LinearRgba, percent: number, b: LinearRgba): LinearRgba {
  const p = percent / 100;
  const la = linearToOklab(a);
  const lb = linearToOklab(b);
  const alpha = la.alpha * p + lb.alpha * (1 - p);
  if (alpha === 0) return { r: 0, g: 0, b: 0, a: 0 };
  const channel = (x: number, y: number): number => (x * la.alpha * p + y * lb.alpha * (1 - p)) / alpha;
  return oklabToLinear({ l: channel(la.l, lb.l), a: channel(la.a, lb.a), b: channel(la.b, lb.b), alpha });
}

/** Paint a possibly translucent colour over an opaque one (in gamma-encoded sRGB, as browsers composite). */
export function over(top: LinearRgba, base: LinearRgba): LinearRgba {
  const blend = (t: number, b: number): number =>
    srgbToLinear(linearToSrgb(t) * top.a + linearToSrgb(b) * (1 - top.a));
  return { r: blend(top.r, base.r), g: blend(top.g, base.g), b: blend(top.b, base.b), a: 1 };
}

/** WCAG relative luminance of an opaque colour (gamut-clipped to sRGB first). */
export function luminance(color: LinearRgba): number {
  const clip = (c: number): number => srgbToLinear(linearToSrgb(c));
  return 0.2126 * clip(color.r) + 0.7152 * clip(color.g) + 0.0722 * clip(color.b);
}

/** WCAG contrast ratio of `text` on `background`; a translucent text colour is painted over the background first. */
export function contrastRatio(text: string | LinearRgba, background: string | LinearRgba): number {
  const bg = typeof background === "string" ? parseColor(background) : background;
  const fgRaw = typeof text === "string" ? parseColor(text) : text;
  const fg = fgRaw.a < 1 ? over(fgRaw, bg) : fgRaw;
  const [hi, lo] = [luminance(fg), luminance(bg)].sort((x, y) => y - x) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
}

/**
 * Read the custom properties every rule whose selector list includes `selector`
 * (`:root`, `.dark`) declares in a stylesheet's text; a later rule wins. Values
 * are returned as written, `var()` and `color-mix()` included.
 */
export function readCustomProperties(css: string, selector: string): Record<string, string> {
  const withoutComments = css.replace(/\/\*[\s\S]*?\*\//g, "");
  const out: Record<string, string> = {};
  for (const [, head, body] of withoutComments.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    // The text before a rule can hold at-rule statements (`@import …;`).
    const selectors = head?.split(";").pop()?.split(",") ?? [];
    if (!selectors.some((part) => part.trim() === selector) || body === undefined) continue;
    for (const [, name, value] of body.matchAll(/--([\w-]+)\s*:\s*([^;]+);/g)) {
      if (name && value) out[name] = value.trim();
    }
  }
  return out;
}

/**
 * Resolve a token value to a colour: a literal, `var(--name)`, or
 * `color-mix(in oklab, <a> <p>%, <b>)` whose parts are themselves resolvable.
 */
export function resolveColor(value: string, tokens: Record<string, string>, depth = 0): LinearRgba {
  if (depth > 8) throw new Error(`Token cycle near ${value}`);
  const v = value.trim();
  const ref = /^var\(--([\w-]+)\)$/.exec(v);
  if (ref?.[1]) {
    const next = tokens[ref[1]];
    if (next === undefined) throw new Error(`Unknown token --${ref[1]}`);
    return resolveColor(next, tokens, depth + 1);
  }
  const mix = /^color-mix\(in oklab,\s*(.+?)\s+(var\(--[\w-]+\)|[\d.]+%)\s*,\s*(.+)\)$/.exec(v);
  if (mix?.[1] && mix[2] && mix[3]) {
    const amount = mix[2].startsWith("var(") ? resolveLength(mix[2], tokens) : Number.parseFloat(mix[2]);
    return mixOklab(resolveColor(mix[1], tokens, depth + 1), amount, resolveColor(mix[3], tokens, depth + 1));
  }
  return parseColor(v);
}

function resolveLength(value: string, tokens: Record<string, string>): number {
  const ref = /^var\(--([\w-]+)\)$/.exec(value);
  const raw = ref?.[1] ? tokens[ref[1]] : value;
  if (raw === undefined) throw new Error(`Unknown token ${value}`);
  return Number.parseFloat(raw);
}

/** A text colour and the surface it is read on, both as token values. */
export interface ContrastPair {
  text: string;
  on: string;
}

const STATUS = ["success", "warning", "danger", "info"] as const;

/**
 * Every text-on-surface pair the design rules promise 4.5:1 for (docs/DESIGN.md
 * "Contrast"): body and secondary text on the page and on cards, the label of a
 * filled primary button, each status colour as text and inside its soft chip,
 * the neutral idle chip, and the attention badge.
 */
export function contrastPairs(): ContrastPair[] {
  const pairs: ContrastPair[] = [];
  for (const surface of ["background", "card"]) {
    pairs.push({ text: "var(--foreground)", on: `var(--${surface})` });
    pairs.push({ text: "var(--muted-foreground)", on: `var(--${surface})` });
    for (const status of [...STATUS, "idle"]) pairs.push({ text: `var(--status-${status})`, on: `var(--${surface})` });
  }
  pairs.push({ text: "var(--primary-foreground)", on: "var(--primary)" });
  for (const status of STATUS) {
    pairs.push({
      text: `var(--status-${status})`,
      on: `color-mix(in oklab, var(--status-${status}) var(--status-soft), var(--background))`,
    });
  }
  pairs.push({ text: "var(--foreground)", on: "var(--surface-recess)" });
  pairs.push({ text: "var(--attention-foreground)", on: "var(--attention)" });
  return pairs;
}

/** The pairs below `min` for one resolved token set, as readable messages. */
export function contrastFailures(tokens: Record<string, string>, min = MIN_TEXT_CONTRAST): string[] {
  const failures: string[] = [];
  for (const { text, on } of contrastPairs()) {
    const ratio = contrastRatio(resolveColor(text, tokens), resolveColor(on, tokens));
    if (ratio < min) failures.push(`${text} on ${on}: ${ratio.toFixed(2)}:1`);
  }
  return failures;
}
