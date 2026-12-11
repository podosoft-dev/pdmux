/**
 * Text to and from what Jira stores.
 *
 * A Jira Cloud comment or description is an Atlassian Document (REST v3), not a string: a
 * string in its place is refused with 400. Data Center (REST v2) takes wiki markup. A
 * workflow's comment is written once, as plain text with ``` blocks (what a coding CLI
 * and a person both write), and becomes either here.
 *
 * Only what reads the same everywhere is converted: paragraphs, line breaks and code
 * blocks. Markdown emphasis and links stay as the characters they are.
 */

export interface AdfNode {
  type: string;
  text?: string;
  attrs?: Record<string, unknown>;
  content?: AdfNode[];
}

export interface AdfDocument {
  type: "doc";
  version: 1;
  content: AdfNode[];
}

type Block = { kind: "paragraph"; lines: string[] } | { kind: "code"; language: string; lines: string[] };

const FENCE = /^\s{0,3}```\s*([A-Za-z0-9_+-]*)\s*$/;

/** Paragraphs (split at blank lines) and fenced code blocks, in order. An unclosed fence runs to the end. */
function blocks(text: string): Block[] {
  const out: Block[] = [];
  let paragraph: string[] = [];
  let code: { language: string; lines: string[] } | null = null;
  const flush = (): void => {
    if (paragraph.length > 0) out.push({ kind: "paragraph", lines: paragraph });
    paragraph = [];
  };
  for (const line of text.replace(/\r\n?/g, "\n").split("\n")) {
    const fence = FENCE.exec(line);
    if (code) {
      if (fence && fence[1] === "") {
        out.push({ kind: "code", language: code.language, lines: code.lines });
        code = null;
      } else {
        code.lines.push(line);
      }
    } else if (fence) {
      flush();
      code = { language: fence[1] ?? "", lines: [] };
    } else if (line.trim() === "") {
      flush();
    } else {
      paragraph.push(line);
    }
  }
  if (code) out.push({ kind: "code", language: code.language, lines: code.lines });
  flush();
  return out;
}

/** An Atlassian Document holding `text`. A text node is never empty: Jira refuses one. */
export function adfFromText(text: string): AdfDocument {
  const content = blocks(text).map((block): AdfNode => {
    if (block.kind === "code") {
      const body = block.lines.join("\n");
      return { type: "codeBlock", ...(block.language ? { attrs: { language: block.language } } : {}), content: body ? [{ type: "text", text: body }] : [] };
    }
    const inline: AdfNode[] = [];
    block.lines.forEach((line, index) => {
      if (index > 0) inline.push({ type: "hardBreak" });
      inline.push({ type: "text", text: line });
    });
    return { type: "paragraph", content: inline };
  });
  return { type: "doc", version: 1, content };
}

/** Wiki markup for Data Center: code blocks as `{noformat}`, the rest as written. */
export function wikiFromText(text: string): string {
  return blocks(text)
    .map((block) => (block.kind === "code" ? `{noformat}\n${block.lines.join("\n")}\n{noformat}` : block.lines.join("\n")))
    .join("\n\n");
}

const BLOCK_TYPES = new Set(["paragraph", "heading", "codeBlock", "blockquote", "listItem", "panel", "rule", "mediaSingle", "table", "tableRow"]);

/** The words of an Atlassian Document, one block to a line, for a prompt or a log. */
export function textFromAdf(value: unknown): string {
  const parts: string[] = [];
  const walk = (node: unknown): void => {
    if (typeof node !== "object" || node === null || Array.isArray(node)) return;
    const { type, text, attrs, content } = node as AdfNode;
    if (type === "text" && typeof text === "string") parts.push(text);
    else if (type === "hardBreak") parts.push("\n");
    else if (type === "mention" || type === "emoji" || type === "status") parts.push(String(attrs?.text ?? attrs?.shortName ?? ""));
    else if (type === "inlineCard" || type === "blockCard") parts.push(String(attrs?.url ?? ""));
    if (Array.isArray(content)) content.forEach(walk);
    if (typeof type === "string" && BLOCK_TYPES.has(type)) parts.push("\n");
  };
  walk(value);
  return parts.join("").replace(/\n{3,}/g, "\n\n").trim();
}
