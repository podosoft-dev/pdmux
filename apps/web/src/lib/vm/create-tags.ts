/** The API's limits (`CreateVmDto` in `apps/api/src/vm/dto/vm.dto.ts`), said beside the field before the request. */
export const VM_TAG_LIMITS = { count: 32, length: 32 } as const;

export interface VmTags {
  tags: string[];
  /** Why the text cannot be sent, with the tag at fault (empty for a count). */
  problem: { kind: "space" | "long" | "many"; tag: string } | null;
}

/** The tags of a comma-separated line, each once. A tag with a space is refused: no workflow could pick a host by it. */
export function readTags(text: string): VmTags {
  const tags = [...new Set(text.split(",").map((tag) => tag.trim()).filter(Boolean))];
  const spaced = tags.find((tag) => /\s/.test(tag));
  if (spaced !== undefined) return { tags, problem: { kind: "space", tag: spaced } };
  const long = tags.find((tag) => tag.length > VM_TAG_LIMITS.length);
  if (long !== undefined) return { tags, problem: { kind: "long", tag: long } };
  return { tags, problem: tags.length > VM_TAG_LIMITS.count ? { kind: "many", tag: "" } : null };
}
