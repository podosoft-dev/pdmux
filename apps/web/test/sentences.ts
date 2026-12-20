/** Sentences of a text: an address, a path, a version, "e.g." or an ellipsis ends none. */
export const sentences = (text: string): number => text.trim().split(/(?<=[^\s.][.!?][)”"’']?)(?<!\b(?:e\.g|i\.e)\.)\s+(?=[^\s.a-z])/).length;

/** Sentences of the paragraphs of one hint together. A heading or a row of a list, short and without a full stop, is none. */
export const stacked = (paragraphs: readonly string[]): number =>
  paragraphs.reduce((sum, text) => sum + (text.trim().split(/\s+/).length <= 8 && !/[.!?][)”"’']?$/.test(text.trim()) ? 0 : sentences(text)), 0);

/** The most a hint may say (`docs/COMPONENTS.md` §5). */
export const MOST_SENTENCES = 3;
