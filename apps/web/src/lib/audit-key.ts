/** The API key an audit row says did it, or null. The entry's `metadata` is read here: the list's type leaves it out. */
export function auditKeyName(entry: object): string | null {
  const metadata = (entry as { metadata?: unknown }).metadata;
  if (typeof metadata !== "object" || metadata === null) return null;
  const { apiKey, keyName, credential } = metadata as { apiKey?: unknown; keyName?: unknown; credential?: unknown };
  // What a tool did names the key as `keyName`, everything else as `apiKey.name`. ⚠ A TOOL'S ROW OF AN MCP TOKEN HAS A
  // `keyName` TOO: `credential` tells the two apart, and rows from before it was recorded are all tokens'.
  const tool = credential === "api-key" ? keyName : undefined;
  const name = typeof apiKey === "object" && apiKey !== null ? (apiKey as { name?: unknown }).name : tool;
  return typeof name === "string" && name !== "" ? name : null;
}
