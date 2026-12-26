import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Covered, COVERING } from "./covered.svelte";

/** The package's own word for an open output window; `chat-ui` shows it with the real one. */
const output = vi.hoisted(() => ({ open: false, watchers: new Set<() => void>() }));
vi.mock("@pdmux/ui", () => ({
  paneOutputOpen: () => output.open,
  watchPaneOutput: (watcher: () => void) => {
    output.watchers.add(watcher);
    return () => output.watchers.delete(watcher);
  },
}));

/** The opening tag that begins at `from`: a `>` inside braces, quotes or a comment does not end it. */
function openingTag(source: string, from: number): string {
  let depth = 0;
  let quote = "";
  for (let at = from; at < source.length; at += 1) {
    const char = source[at]!;
    if (quote) {
      if (char === quote) quote = "";
    } else if (depth > 0 && /^\/[/*]/.test(source.slice(at, at + 2))) {
      const close = source[at + 1] === "/" ? "\n" : "*/";
      const end = source.indexOf(close, at + 2);
      if (end < 0) break;
      at = end + close.length - 1;
    } else if (char === '"' || char === "'" || char === "`") quote = char;
    else if (char === "{") depth += 1;
    else if (char === "}") depth -= 1;
    else if (char === ">" && depth === 0) return source.slice(from, at + 1);
  }
  throw new Error("A tag without an end.");
}

/** Every tag of a component that puts a modal popup on the page itself: bits-ui's own content, or one written by hand. */
function drawn(source: string): string[] {
  const tags: string[] = [];
  const names = [...source.matchAll(/import\s*\{([^}]*)\}\s*from\s*["'](?:bits-ui|vaul-svelte)["']/g)].flatMap((found) =>
    found[1]!.split(",").flatMap((one) => {
      const [name, alias] = one.trim().split(/\s+as\s+/);
      return name && /^(Dialog|AlertDialog|Drawer)$/.test(name) ? [alias ?? name] : [];
    }),
  );
  for (const name of names) for (const found of source.matchAll(new RegExp(`<${name}\\.Content(?![\\w-])`, "g"))) tags.push(openingTag(source, found.index));
  for (const found of source.matchAll(/<[a-z][\w-]*(?=[\s>])/g)) {
    const tag = openingTag(source.slice(found.index), 0);
    if (/^<dialog[\s>]/.test(tag) || /\s(role=["']?(alert)?dialog\b|aria-modal\b)/.test(tag)) tags.push(tag);
  }
  return tags;
}

/** Whether a tag carries one part of the selector: `[name]`, or `[name='value']`. */
function carries(tag: string, part: string): boolean {
  const [, name, value] = /^\[([\w-]+)(?:='([^']+)')?\]$/.exec(part) ?? [];
  if (!name) throw new Error(`Not an attribute: ${part}`);
  return new RegExp(`\\s${name}${value ? `=["']${value}["']` : "(?=[\\s=>])"}`).test(tag);
}

const root = join(process.cwd(), "src");
const popups = readdirSync(root, { recursive: true, encoding: "utf8" })
  .filter((file) => file.endsWith(".svelte"))
  .flatMap((file) => {
    const source = readFileSync(join(root, file), "utf8").replace(/<script[\s\S]*?<\/script>|<!--[\s\S]*?-->/g, (part) =>
      // The imports are read, and nothing else of a script or a comment is a tag.
      (part.match(/import\s*\{[^}]*\}\s*from\s*["'](?:bits-ui|vaul-svelte)["']/g) ?? []).join("\n"),
    );
    return drawn(source).map((tag) => ({ file, tag }));
  });

describe("what lies over the chat", () => {
  it("[TC-PDCOORD-291] every popup of the app carries a mark the chat looks for, so nothing under it counts as seen", () => {
    expect(popups.filter(({ tag }) => !COVERING.some((part) => carries(tag, part))).map(({ file }) => file)).toEqual([]);
  });

  it("[TC-PDCOORD-291] finds the popups there are, and every mark is one of theirs", () => {
    expect(popups.map(({ file }) => file)).toEqual(expect.arrayContaining(["lib/settings/settings-dialog.svelte", "lib/popups/edit-panel.svelte", "lib/components/ui/dialog/dialog-content.svelte"]));
    for (const part of COVERING) expect(popups.some(({ tag }) => carries(tag, part)), part).toBe(true);
  });

  it("[TC-PDCOORD-291] a popup without a mark is found, also one written by hand", () => {
    const bare = 'import { Dialog as Box } from "bits-ui";\n<Box.Content class={a > b ? "x" : "y"} onclick={() => go()}>text</Box.Content>';
    expect(drawn(bare)).toEqual(['<Box.Content class={a > b ? "x" : "y"} onclick={() => go()}>']);
    expect(drawn('<div class="over" role="dialog">').length).toBe(1);
    expect(drawn('<div class={[\n// a finger\'s row\n"x"]} role="dialog">text</div>').length).toBe(1);
    expect(drawn('import { DropdownMenu } from "bits-ui";\n<DropdownMenu.Content>')).toEqual([]);
    expect(COVERING.some((part) => carries('<Box.Content data-pdmux-popup-scrim="x">', part))).toBe(false);
  });

  describe("a pane's output window, which is drawn inside its pane", () => {
    afterEach(() => vi.unstubAllGlobals());

    it("[TC-PDCOORD-291] covers while it is open, also when it was open first, and the page under the body is not watched", () => {
      const observed: unknown[][] = [];
      vi.stubGlobal("document", { body: "body", querySelector: () => null });
      vi.stubGlobal("MutationObserver", class { observe(...how: unknown[]): void { observed.push(how); } disconnect(): void {} });
      const say = (open: boolean): void => {
        output.open = open;
        for (const watcher of output.watchers) watcher();
      };
      output.open = true;
      const covered = new Covered();
      const stop = covered.watch();
      expect(covered.now).toBe(true);
      say(false);
      expect(covered.now).toBe(false);
      say(true);
      expect(covered.now).toBe(true);
      expect(observed).toEqual([["body", { childList: true }]]);
      stop();
      expect(output.watchers.size).toBe(0);
      output.open = false;
    });
  });
});
