import DOMPurify from "dompurify";
import { Marked } from "marked";

// A reply may quote arbitrary files. Never fetch an embedded image, follow a relative URL,
// or turn model output into an interactive control. Link captions stay readable as text.
const markdown = new Marked({
  renderer: {
    image: ({ text }) => text,
    link: ({ text }) => text,
    html: ({ text }) => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;"),
  },
});

export function renderReply(text: string): string {
  return DOMPurify.sanitize(markdown.parse(text, { async: false }), {
    ALLOWED_TAGS: ["p", "strong", "em", "del", "ul", "ol", "li", "code", "pre", "br", "blockquote", "hr", "h1", "h2", "h3", "h4", "h5", "h6", "table", "thead", "tbody", "tr", "th", "td"],
    ALLOWED_ATTR: [],
    ALLOW_DATA_ATTR: false,
    ALLOW_ARIA_ATTR: false,
  });
}
