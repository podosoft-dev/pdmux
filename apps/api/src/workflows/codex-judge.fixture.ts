/**
 * What codex-cli 0.179.0 printed on 2026-12-23 with `codexJudgeArgs`, with ids and the address replaced. ⚠ The model behind it was a
 * stand-in on the same machine: the events are the CLI's own, the messages in them are not a real model's.
 */
const line = (event: unknown): string => JSON.stringify(event);
const BEGUN = [
  line({ type: "thread.started", thread_id: "00000000-0000-7000-8000-000000000001" }),
  line({ type: "item.completed", item: { id: "item_0", type: "error", message: "Model metadata for `gpt-x` not found. Defaulting to fallback metadata; this can degrade performance and cause issues.", severity: "warning" } }),
  line({ type: "turn.started" }),
];
const failed = (message: string, tries: string[] = []): string => `${[...BEGUN, ...tries.map((message) => line({ type: "error", message })), line({ type: "error", message }), line({ type: "turn.failed", error: { message } })].join("\n")}\n`;

/** A turn that ended with these messages, the last one last. */
export const codexTurn = (...messages: string[]): string => `${[
  ...BEGUN,
  ...messages.map((text, n) => line({ type: "item.completed", item: { id: `item_${n + 1}`, type: "agent_message", text } })),
  line({ type: "turn.completed", usage: { input_tokens: 200, cached_input_tokens: 20, cache_write_input_tokens: 0, output_tokens: 40, reasoning_output_tokens: 10 } }),
].join("\n")}\n`;

const REFUSED = "unexpected status 401 Unauthorized: bad key, url: http://127.0.0.1/v1/responses";
export const FAILED_401 = failed(REFUSED, [1, 2, 3, 4, 5].map((n) => `Reconnecting... ${n}/5 (${REFUSED})`));
export const FAILED_429 = failed("You’ve hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro), visit https://chatgpt.com/settings/usage to purchase more credits or try again later.");

/** The agent's own line where it cut an output that is too long. */
export const CODEX_AGENT_CUT = "\n… 4096 bytes cut …\n";
