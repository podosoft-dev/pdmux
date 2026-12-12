// Design rules a component can be checked against without a browser (see
// docs/DESIGN.md "Design-rules check"). Colour comes from tokens and type from
// the six-size scale, so the source must not name a Tailwind palette colour,
// write a raw colour into its styling, use a type size outside the scale, a
// weight above 600, or `text-destructive` (the destructive colour is a delete
// button's background, not text). design-rules.test.ts applies these to the
// paths listed in the app-owned `apps/web/design-rules.json`.

export type DesignRule = "palette-colour" | "raw-colour" | "type-size" | "font-weight" | "destructive-text";

/** What to use instead, by rule: printed with every violation. */
export const DESIGN_RULE_ADVICE: Record<DesignRule, string> = {
  "palette-colour": "use a design token (text-muted-foreground, bg-surface, text-status-*)",
  "raw-colour": "use a design token instead of a raw colour",
  "type-size": "use the type scale (text-2xs, text-xs, text-ui, text-sm, text-base, text-xl)",
  "font-weight": "use font-normal, font-medium or font-semibold (titles only)",
  "destructive-text":
    'use text-status-danger for a failed, blocked or invalid state, or the component\'s variant="destructive" for a delete action',
};

export interface DesignViolation {
  rule: DesignRule;
  /** The offending text, e.g. `text-red-600`; the baseline counts these per file. */
  match: string;
  line: number;
}

const PALETTE =
  "red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose|slate|gray|zinc|neutral|stone|white|black";
const COLOUR_UTILITIES = "text|bg|border|ring|fill|stroke|outline|divide|decoration|shadow|accent|caret|placeholder|from|via|to";

const PATTERNS: { rule: DesignRule; pattern: RegExp }[] = [
  {
    rule: "palette-colour",
    pattern: new RegExp(`(?<![\\w-])(?:${COLOUR_UTILITIES})(?:-[xytrblse])?-(?:${PALETTE})(?:-\\d{2,3})?(?:/\\d+)?(?![\\w-])`, "g"),
  },
  // Arbitrary colour values in a utility: bg-[#123456], text-[rgb(0_0_0)].
  { rule: "raw-colour", pattern: /(?<![\w-])[a-z-]+-\[(?:#|rgba?\(|hsla?\(|oklch\()[^\]]*\]/g },
  { rule: "type-size", pattern: /(?<![\w-])text-(?:lg|[2-9]xl)(?![\w-])/g },
  { rule: "type-size", pattern: /(?<![\w-])text-\[\d+(?:\.\d+)?(?:px|rem|em)\]/g },
  { rule: "font-weight", pattern: /(?<![\w-])font-(?:bold|extrabold|black|\[[7-9]00\])(?![\w-])/g },
  // With a state prefix (hover:) or an opacity (/80). bg-destructive stays allowed.
  { rule: "destructive-text", pattern: /(?<![\w-])(?:[\w-]+:)*text-destructive(?:\/\d+)?(?![\w-])/g },
];

// A raw colour written into styling: a `style` attribute or a <style> block.
const STYLE_ATTRIBUTE = /style=(?:"[^"]*"|'[^']*'|\{[^}]*\})/g;
const STYLE_BLOCK = /<style[^>]*>[\s\S]*?<\/style>/g;
const RAW_COLOUR = /#[0-9a-fA-F]{3,8}(?![\w-])|(?:rgba?|hsla?)\([^)]*\)/g;

/** Blank out comments, keeping line breaks so reported lines stay right. */
function withoutComments(source: string): string {
  const blank = (text: string): string => text.replace(/[^\n]/g, " ");
  return source
    .replace(/<!--[\s\S]*?-->/g, blank)
    .replace(/\/\*[\s\S]*?\*\//g, blank)
    .replace(/(^|[\s;{}(),])\/\/[^\n]*/g, (all, lead: string) => lead + blank(all.slice(lead.length)));
}

function lineAt(source: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index; i++) if (source.charCodeAt(i) === 10) line++;
  return line;
}

/** Every design-rule violation in one component's source. */
export function findDesignViolations(source: string): DesignViolation[] {
  const text = withoutComments(source);
  const found: DesignViolation[] = [];
  for (const { rule, pattern } of PATTERNS) {
    for (const m of text.matchAll(pattern)) found.push({ rule, match: m[0], line: lineAt(text, m.index) });
  }
  for (const region of [...text.matchAll(STYLE_ATTRIBUTE), ...text.matchAll(STYLE_BLOCK)]) {
    for (const m of region[0].matchAll(RAW_COLOUR)) {
      found.push({ rule: "raw-colour", match: m[0], line: lineAt(text, region.index + m.index) });
    }
  }
  return found.sort((a, b) => a.line - b.line);
}

/** Count violations by their matched text, the unit a baseline records. */
export function countByMatch(violations: DesignViolation[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const v of violations) counts[v.match] = (counts[v.match] ?? 0) + 1;
  return counts;
}

/** Turn a glob (`**`, `*`, `?`) into an anchored regular expression. */
export function globToRegExp(glob: string): RegExp {
  let out = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i] as string;
    if (c === "*" && glob[i + 1] === "*") {
      out += glob[i + 2] === "/" ? "(?:.*/)?" : ".*";
      i += glob[i + 2] === "/" ? 2 : 1;
    } else if (c === "*") out += "[^/]*";
    else if (c === "?") out += "[^/]";
    else out += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${out}$`);
}
