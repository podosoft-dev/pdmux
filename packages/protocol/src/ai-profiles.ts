import { z } from 'zod';
import { DISPATCH_KEYS } from './dispatch-keys.js';

/**
 * AI profiles: how the agent recognises an AI CLI's process, reads its screen and starts it.
 *
 * ⚠ THIS IS THE ONE COPY. The agent embeds `schema/ai-profiles.json`, which the schema build
 * writes from `AI_PROFILES` below, and `go generate ./internal/protocol` copies into the agent
 * with its sha256 pinned. A Go test compares the two hashes, so editing a rule here without
 * regenerating fails the agent's suite instead of shipping an agent that reads screens by
 * yesterday's rules.
 *
 * ⚠ THE PATTERNS ARE RE2, NOT JAVASCRIPT. The agent compiles them with Go's `regexp`
 * (`(?P<name>…)` groups, `\x{00A0}`); nothing on this side runs them. A pattern the agent
 * cannot compile disables that one profile and is reported as an agent diagnostic
 * (`AI_PROFILE_INVALID`) — the rest of the agent's configuration still applies.
 */

/** A state word: the contract keeps it open, so a newer agent's word is not a schema error. */
const stateWordSchema = z.string().regex(/^[a-z][a-z-]{0,15}$/);
const patternSchema = z.string().min(1).max(512);
const argSchema = z.string().min(1).max(256);

/** A line of the screen that means a state; the first rule that matches wins. */
export const aiProfileRuleSchema = z.object({
	state: stateWordSchema,
	pattern: patternSchema,
});
export type AiProfileRule = z.infer<typeof aiProfileRuleSchema>;

/** The arguments one permission mode adds to a start. */
export const aiProfilePermissionSchema = z.object({
	mode: z.string().regex(/^[A-Za-z][A-Za-z0-9-]{0,31}$/),
	args: z.array(argSchema).max(8),
});
export type AiProfilePermission = z.infer<typeof aiProfilePermissionSchema>;

/** How the agent starts the CLI in an empty shell. `{}` in an argument is the chosen value. */
export const aiProfileLaunchSchema = z.object({
	command: z.string().min(1).max(64),
	model: z.array(argSchema).max(4).default([]),
	effort: z.array(argSchema).max(4).default([]),
	permission: z.array(aiProfilePermissionSchema).max(8).default([]),
	/** How long to wait between pasting a prompt and pressing Enter. */
	enterDelayMs: z.number().int().min(0).max(5_000).default(0),
	/** The prompt goes in as a bracketed paste rather than typed keys. */
	paste: z.boolean().default(false),
});
export type AiProfileLaunch = z.infer<typeof aiProfileLaunchSchema>;

export const aiProfileSchema = z.object({
	/** Stable, and it travels in the heartbeat (`claude`, `codex`, …). */
	id: z.string().regex(/^[a-z][a-z0-9-]{0,31}$/),
	/** Process names: a kernel `comm`, or the base name of argv[0] (argv[1] under an interpreter). */
	names: z.array(z.string().min(1).max(64)).max(8).default([]),
	/** Executables looked for on a terminal's PATH, in this order; none means it is not looked for. */
	commands: z.array(z.string().min(1).max(64)).max(4).default([]),
	/** The arguments that make the CLI print its models, one per line; none means no such list. */
	listModels: z.array(argSchema).max(4).default([]),
	rules: z.array(aiProfileRuleSchema).max(32).default([]),
	/** The prefix of the input row: text left of the cursor on it is a prompt not sent. */
	prompt: patternSchema.optional(),
	/** Finds the model and effort on the screen, in groups named `model` and `effort`. */
	model: patternSchema.optional(),
	launch: aiProfileLaunchSchema.optional(),
	/**
	 * The key that stops a turn (`dispatch` action `interrupt`); absent means `escape`,
	 * which is what every built-in profile's CLI reads as "interrupt".
	 */
	interrupt: z.enum(DISPATCH_KEYS).optional(),
});
export type AiProfile = z.infer<typeof aiProfileSchema>;
export type AiProfileInput = z.input<typeof aiProfileSchema>;

/**
 * The profiles every agent ships. The screen rules were read off real screens
 * (`agent/internal/activity/testdata/screens`, recorded 2026-12-09 from Claude Code 2.1.340,
 * Codex 0.175.0 and opencode 1.19.6); a CLI update that changes its wording is caught there.
 */
export const AI_PROFILES: readonly AiProfileInput[] = [
	{
		id: 'claude',
		names: ['claude'],
		commands: ['claude'],
		rules: [
			// A permission question, the folder-trust question, and any other numbered choice
			// end with this line.
			{ state: 'waiting', pattern: '(?i)\\besc to cancel$' },
			{ state: 'waiting', pattern: '^\\s*Do you want to proceed\\?' },
			// The status line while a turn runs, wide or narrow.
			{ state: 'busy', pattern: '\\besc to interrupt\\b' },
			// ⚠ A NARROW PANE CUTS THAT HINT. Claude Code 2.1.346 at 50 columns with a background
			// shell (2026-12-14): `⏵⏵ bypass permissions on · 1 shell · esc to i…` and
			// `· 2 shells · esc to …`. The cut hint is a prefix of `esc to interrupt` and the
			// ellipsis at the end of the line; the idle line cut the same way reads
			// `· 1 shell · ↓ to man…`, which this does not match.
			{
				state: 'busy',
				pattern: '(?:^\\s*|\\s·\\s)e(?:s(?:c(?:\\s+(?:t(?:o(?:\\s+(?:i(?:n(?:t(?:e(?:r(?:r(?:u(?:pt?)?)?)?)?)?)?)?)?)?)?)?)?)?)?…$',
			},
			// The spinner row while the model works, at any width: a glyph at column 0, a verb
			// and an ellipsis (`✶ Pollinating… (2s · ↓ 198 tokens)`, `✢ Perusing…`,
			// `✻ Compacting conversation…`). The row a finished turn leaves has no ellipsis
			// (`✻ Baked for 4s · done 4:25 AM`), and the answer's own rows are indented.
			{ state: 'busy', pattern: '^[·✢✳✶✻✽*] \\p{Lu}[^…]{0,48}…(?:\\s|$)' },
			// The prompt is `❯` and a space, which is a no-break space while the placeholder shows.
			{ state: 'idle', pattern: '^❯[ \\x{00A0}]' },
		],
		prompt: '^❯[ \\x{00A0}]',
		model: '\\s(?P<model>[A-Z][\\w.\\- ]*?) with (?P<effort>\\w+) effort\\b',
		// Flags as `claude --help` lists them (2.1.340).
		launch: {
			command: 'claude',
			model: ['--model', '{}'],
			effort: ['--effort', '{}'],
			permission: [
				{ mode: 'acceptEdits', args: ['--permission-mode', 'acceptEdits'] },
				// Claude Code documents `plan` as a `--permission-mode` value (docs read 2026-12-13).
				{ mode: 'plan', args: ['--permission-mode', 'plan'] },
				{ mode: 'bypass', args: ['--dangerously-skip-permissions'] },
				// Plan first, and let the plan's approval switch the session to bypass: with this
				// flag, choice 1 of the plan dialog reads `Yes, and switch to BYPASS PERMISSIONS (no
				// further prompts) for this session` (2.1.346, 2026-12-14). A host that never
				// accepted bypass shows the bypass warning at start, as `bypass` does.
				{ mode: 'planBypass', args: ['--permission-mode', 'plan', '--allow-dangerously-skip-permissions'] },
			],
			enterDelayMs: 250,
			paste: true,
		},
	},
	{
		id: 'codex',
		names: ['codex', 'codex.js'],
		commands: ['codex'],
		rules: [
			{ state: 'waiting', pattern: '(?i)press enter to confirm or esc to cancel' },
			// Every choice Codex asks for ends in such a footer: `enter continue · esc back`,
			// `enter confirm · esc skip` (hooks to trust).
			{ state: 'waiting', pattern: '(?i)^\\s*enter \\w+ · esc \\w+\\b' },
			{ state: 'busy', pattern: '\\besc to interrupt\\b' },
			{ state: 'idle', pattern: '^› ' },
		],
		prompt: '^› ',
		// Flags as `codex --help` lists them (0.175.0, which has no --full-auto).
		launch: {
			command: 'codex',
			model: ['-m', '{}'],
			effort: ['-c', 'model_reasoning_effort={}'],
			permission: [
				{ mode: 'acceptEdits', args: ['--sandbox', 'workspace-write', '--ask-for-approval', 'on-request'] },
				{ mode: 'bypass', args: ['--dangerously-bypass-approvals-and-sandbox'] },
			],
			enterDelayMs: 250,
			paste: true,
		},
		model: '^\\s+(?P<model>\\S+) (?:(?P<effort>minimal|none|low|medium|high|xhigh|max)|default) · ',
	},
	{
		id: 'opencode',
		names: ['opencode', 'opencode.exe', '.opencode'],
		// The npm package installs its binary as `opencode.exe` on every platform and links
		// `opencode` to it (1.19.6).
		commands: ['opencode', 'opencode.exe'],
		listModels: ['models'],
		rules: [
			{ state: 'waiting', pattern: '△ Permission required' },
			{ state: 'busy', pattern: '\\besc interrupt\\b' },
			{ state: 'idle', pattern: 'ctrl\\+p commands' },
		],
		prompt: '^\\s*┃  ',
		// The TUI takes a model and --auto (1.19.6); effort (--variant) is a `run` option only,
		// and there is no edits-only mode.
		launch: {
			command: 'opencode',
			model: ['-m', '{}'],
			permission: [{ mode: 'bypass', args: ['--auto'] }],
			enterDelayMs: 150,
			paste: true,
		},
		model: '^\\s*┃  \\w+ · (?P<model>\\S+)',
	},
	{
		// No screen recorded yet: known by its process and its hooks only.
		id: 'gemini',
		names: ['gemini'],
		commands: ['gemini'],
	},
];
