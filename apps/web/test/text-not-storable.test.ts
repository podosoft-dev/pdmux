import { readFileSync } from "node:fs";
import { ApiError } from "@podosoft/podokit-api-client";
import { describe, expect, it } from "vitest";
import en from "../src/lib/i18n/catalogs/app/en.json";
import ko from "../src/lib/i18n/catalogs/app/ko.json";
import { cloudflareFailure } from "../src/lib/dashboard/cloudflare-error-words";
import { layoutFailure } from "../src/lib/dashboard/layout-error-words";
import { codeMessage } from "../src/lib/dashboard/wording";
import { hostErrorMessage } from "../src/lib/hosts/host-error-words";
import { explainVmError } from "../src/lib/vm/error-words";
import { workflowError, workflowErrorWords } from "../src/lib/workflows/wording";

/** The longest run of characters two sentences share: the words a screen's own sentence has in common with the catalogue's. */
function shared(a: string, b: string): string {
  let best = "";
  for (let i = 0; i < a.length; i += 1) {
    for (let j = i + best.length + 1; j <= a.length; j += 1) {
      if (b.includes(a.slice(i, j))) best = a.slice(i, j);
      else break;
    }
  }
  return best.trim();
}

/**
 * The words a refusal sentence must hold, read from the catalogue by key, never written here (the public repository takes
 * no prose of another language in a test): what the character sentence and the step sentence share, and the whole
 * too-big sentence. A key that resolves to another sentence (the generic one) holds neither.
 */
const wordsOf = (catalog: typeof en): readonly [typeof en, string, string] =>
  [catalog, shared(catalog.dash.error.textNotStorable, catalog.workflows.errors.TEXT_NOT_STORABLE_STEP), catalog.dash.error.textTooComplex];
const CATALOGS = [wordsOf(en), wordsOf(ko as typeof en)] as const;

describe("[TC-PDWEB-304] a refused text that cannot be stored is said in a sentence, in both languages", () => {
  it("answers the API's TEXT_NOT_STORABLE with its own sentence, not the generic one and not the code", () => {
    for (const [catalog, word] of CATALOGS) {
      const t = { dash: { error: catalog.dash.error } } as never;
      const said = codeMessage("TEXT_NOT_STORABLE", t);
      expect(said).toContain(word);
      expect(said).not.toBe(catalog.dash.error.generic);
      expect(said).not.toContain("TEXT_NOT_STORABLE");
    }
    expect(codeMessage("SOMETHING_ELSE", { dash: { error: en.dash.error } } as never)).toBe(en.dash.error.generic);
  });
});

describe("[TC-PDWEB-318] every screen that saves typed text says the refusal in words, in both languages", () => {
  it("says a value too big to check in its own sentence, which is not the character sentence", () => {
    for (const [catalog, , big] of CATALOGS) {
      const said = codeMessage("TEXT_TOO_COMPLEX", { dash: { error: catalog.dash.error } } as never);
      expect(said).toContain(big);
      expect(said).not.toBe(codeMessage("TEXT_NOT_STORABLE", { dash: { error: catalog.dash.error } } as never));
    }
  });

  it("names the workflow field that holds the character, and says it without one when none is named", () => {
    for (const [catalog, word] of CATALOGS) {
      const copy = catalog.workflows as never;
      const named = workflowError(new ApiError("TEXT_NOT_STORABLE", "x", 400, { fields: ["definition.nodes[1].config.options[0].label"] }), copy);
      expect(named).toContain("nodes[1].config.options[0].label");
      expect(named).toContain(word);
      expect(named).not.toContain("definition.");
      expect(named).not.toContain("{field}");
      const bare = workflowError(new ApiError("TEXT_NOT_STORABLE", "x", 400), copy);
      expect(bare).toContain(word);
      expect(bare).not.toContain("{");
      expect(workflowError(new ApiError("TEXT_TOO_COMPLEX", "x", 400), copy)).not.toBe(catalog.workflows.errors.generic);
    }
  });

  it("says it in the AI program dialog, the VM provider card and no screen falls back to a code", () => {
    for (const [catalog, word] of CATALOGS) {
      expect((catalog.aiPrograms.errors as Record<string, string>).TEXT_NOT_STORABLE).toContain(word);
      expect((catalog.aiPrograms.errors as Record<string, string>).TEXT_TOO_COMPLEX).toBeTruthy();
      const words = explainVmError({ vm: catalog.vm, } as never, "TEXT_NOT_STORABLE");
      expect(words.text).toContain(word);
      expect(words.detail).toBeNull();
    }
  });
});

describe("[TC-PDWEB-327] a refusal inside a step names the step by its title and keeps the raw path as a detail", () => {
  const draft = { nodes: [{ id: "start", config: {} }, { id: "ask", name: "Deploy?\u0000", config: { title: "x" } }, { id: "n3", config: { title: "Pick one\ud800" } }] };
  const refusal = (path: string): ApiError => new ApiError("TEXT_NOT_STORABLE", "x", 400, { fields: [`definition.${path}`] });

  it("says the step's title, cleaned and cut, and puts the path in the detail", () => {
    for (const [catalog, word] of CATALOGS) {
      const words = workflowErrorWords(refusal("nodes[1].config.options[0].label"), catalog.workflows as never, "", draft);
      expect(words.text).toContain("Deploy?");
      expect(words.text).toContain(word);
      expect(words.text).not.toContain("\u0000");
      expect(words.text).not.toContain("nodes[1]");
      expect(words.detail).toBe("nodes[1].config.options[0].label");
      expect(workflowErrorWords(refusal("nodes[2].config.title"), catalog.workflows as never, "", draft).text).toContain("Pick one");
    }
  });

  it("falls back to the field when the path is not inside a step, or the step is not in the draft", () => {
    for (const [catalog] of CATALOGS) {
      const copy = catalog.workflows as never;
      expect(workflowErrorWords(refusal("name"), copy, "", draft)).toMatchObject({ detail: null });
      expect(workflowErrorWords(refusal("nodes[9].config.x"), copy, "", draft).detail).toBeNull();
      expect(workflowErrorWords(refusal("nodes[1].name"), copy).detail).toBeNull();
    }
  });

  it("cuts a long title", () => {
    const long = { nodes: [{ id: "a", name: "w".repeat(500), config: {} }] };
    const words = workflowErrorWords(refusal("nodes[0].config.x"), en.workflows as never, "", long);
    expect(words.text.length).toBeLessThan(200);
  });
});

describe("[TC-PDWEB-328] the host page, the Cloudflare card and the layout menu say a refusal in words", () => {
  const refused = (code: string): ApiError => new ApiError(code, "x", 400);

  it("says it on the host page, in both languages, and keeps the host page's own words", () => {
    for (const [catalog, word, big] of CATALOGS) {
      const t = catalog as never;
      expect(hostErrorMessage(refused("TEXT_NOT_STORABLE"), t)).toContain(word);
      expect(hostErrorMessage(refused("TEXT_TOO_COMPLEX"), t)).toContain(big);
      expect(hostErrorMessage(refused("HOST_SERVICE_NOT_FOUND"), t)).toBe(catalog.dash.error.notFound);
      expect(hostErrorMessage(refused("FORBIDDEN"), t)).toBe(catalog.dash.error.forbidden);
      expect(hostErrorMessage(refused("SOMETHING_ELSE"), t)).toBe(catalog.dash.error.generic);
    }
  });

  it("says it on the Cloudflare card, in both languages, and not as its token-permission advice", () => {
    for (const [catalog, word, big] of CATALOGS) {
      const t = catalog as never;
      expect(cloudflareFailure(refused("TEXT_NOT_STORABLE"), t)).toContain(word);
      expect(cloudflareFailure(refused("TEXT_TOO_COMPLEX"), t)).toContain(big);
      expect(cloudflareFailure(refused("TEXT_NOT_STORABLE"), t)).not.toBe(catalog.dash.cloudflare.error.generic);
      expect(cloudflareFailure(refused("CLOUDFLARE_IN_USE"), t)).toBe(catalog.dash.cloudflare.error.inUse);
      expect(cloudflareFailure(refused("SOMETHING_ELSE"), t)).toBe(catalog.dash.cloudflare.error.generic);
    }
  });

  it("gives the layout menu its own sentence in both languages, and keeps its other words", () => {
    for (const [catalog, word] of CATALOGS) {
      const t = catalog as never;
      expect(layoutFailure(refused("TEXT_NOT_STORABLE"), t)).toContain(word);
      expect(layoutFailure(refused("TEXT_NOT_STORABLE"), t)).not.toBe(catalog.dash.layouts.failed);
      expect(layoutFailure(refused("LAYOUT_LABEL_TAKEN"), t)).toBe(catalog.dash.layouts.nameTaken);
      expect(layoutFailure(refused("SOMETHING_ELSE"), t)).toBe(catalog.dash.layouts.failed);
    }
  });
});

describe("[TC-PDWEB-332] each component imports its words function in its script block and calls it", () => {
  const script = (path: string): string => {
    const source = readFileSync(new URL(`../src/${path}`, import.meta.url), "utf8");
    const block = /<script\b[^>]*>([\s\S]*?)<\/script>/.exec(source);
    if (!block) throw new Error(`${path} has no script block`);
    return block[1]!;
  };
  const cases: [string, string, string][] = [
    ["lib/hosts/host-detail.svelte", "hostErrorMessage", "host-error-words"],
    ["lib/dashboard/components/cloudflare-integration-card.svelte", "cloudflareFailure", "cloudflare-error-words"],
    ["lib/dashboard/components/layout-preset-menu.svelte", "layoutFailure", "layout-error-words"],
  ];
  for (const [path, name, module] of cases) {
    it(`${path} imports ${name} and calls it`, () => {
      const code = script(path);
      const imports = [...code.matchAll(/import\s*\{([^}]*)\}\s*from\s*"([^"]+)"/g)];
      expect(imports.some(([, names, from]) => names!.split(",").map((n) => n.trim()).includes(name) && from!.includes(module))).toBe(true);
      const withoutImports = code.replace(/import[^;]*;/g, "").replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
      expect(withoutImports).toMatch(new RegExp(`\\b${name}\\(`));
    });
  }
});

describe("[TC-PDWEB-330] a refused step typed into a run is named by its title, with the path as the muted detail", () => {
  it("resolves the step from the definition the run page sent, for a run edit", () => {
    const sent = { nodes: [{ name: "Check the build", config: { ms: 5000 } }] };
    for (const [catalog, word] of CATALOGS) {
      const words = workflowErrorWords(new ApiError("TEXT_NOT_STORABLE", "x", 400, { fields: ["definition.nodes[0].config.title"] }), catalog.workflows as never, "", sent);
      expect(words.text).toContain("Check the build");
      expect(words.text).toContain(word);
      expect(words.text).not.toContain("nodes[0]");
      expect(words.detail).toBe("nodes[0].config.title");
      // Without the definition the raw path would sit inside the sentence: that is what the run page used to do.
      expect(workflowErrorWords(new ApiError("TEXT_NOT_STORABLE", "x", 400, { fields: ["definition.nodes[0].config.title"] }), catalog.workflows as never).detail).toBeNull();
    }
  });
});

describe("[TC-PDWEB-331] a step title drawn into a sentence has no control or direction-changing character", () => {
  it("takes out controls, line separators and direction overrides, and keeps ordinary text", () => {
    const sent = { nodes: [{ name: "Ship\u202E drow\u2066 it\u0007\u2028 now \u{1F600}", config: {} }] };
    for (const [catalog] of CATALOGS) {
      const text = workflowErrorWords(new ApiError("TEXT_NOT_STORABLE", "x", 400, { fields: ["definition.nodes[0].config.x"] }), catalog.workflows as never, "", sent).text;
      expect(text).toMatch(/Ship drow it now \u{1F600}/u);
      expect(text).not.toMatch(/[\u0000-\u001f\u2028\u2029\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/u);
    }
  });

  it("takes out lone surrogates and each of the three direction marks, and keeps a whole pair", () => {
    const shown = (name: string): string =>
      workflowErrorWords(new ApiError("TEXT_NOT_STORABLE", "x", 400, { fields: ["definition.nodes[0].config.x"] }), en.workflows as never, "", { nodes: [{ name, config: {} }] }).text;
    expect(shown("A\ud800B")).toContain('"AB"');
    expect(shown("A\udc00B")).toContain('"AB"');
    expect(shown("A\u{1F600}B")).toContain('"A\u{1F600}B"');
    for (const mark of ["\u061c", "\u200e", "\u200f"]) expect(shown(`A${mark}B`)).toContain('"AB"');
  });
});
