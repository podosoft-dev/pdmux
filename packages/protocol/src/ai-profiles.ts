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
	/**
	 * An RE2 pattern for a screen row that shows the CLI is in this mode, such as its footer. The
	 * agent reports the mode in the session's activity (`permissionMode`), so a start can tell a
	 * mode the CLI did not take: Claude Code starts in its manual mode, without an error, where
	 * `auto` is not available to the account, the model or an administrator's settings.
	 */
	shown: z.string().min(1).max(256).optional(),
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

/**
 * A dialog the CLI shows at start, before its first prompt, that the agent answers for a
 * caller only when a `start` dispatch says so (`acceptBypassWarning`, `acceptFolderTrust`). It is matched whole or
 * not at all: anything else on the screen is a question for a person.
 *
 * The agent reads the screen up from its last row with text. That row must match `footer`.
 * Above it come the option rows, one for each `options` pattern, top to bottom; the selected
 * row starts with `cursor`. Above those come the text rows, up to the nearest row `top`
 * matches. The text rows, trimmed and joined with one space (so a narrow pane's wrapping
 * reads like a wide one's), must match `text`. Every pattern must match its whole row.
 *
 * ⚠ THE OPTION IS CHOSEN BY WHAT IT SAYS. `accept` must match exactly one option row; the agent
 * moves the cursor there, reads the screen again, and presses Enter only if that row is
 * still the selected one.
 */
export const aiProfileDialogSchema = z.object({
	top: patternSchema,
	text: z.string().min(1).max(2048),
	options: z.array(patternSchema).min(2).max(8),
	accept: patternSchema,
	cursor: z.string().min(1).max(8),
	footer: patternSchema,
	/**
	 * What the dialog says its folder declares, one pattern for each word of
	 * `FOLDER_TRUST_DECLARES`, each searched for anywhere in the same joined text as `text`. It
	 * never accepts anything: a start that waits says with it what the question named. Only the
	 * folder-trust question has it, and an agent before it ignores the key.
	 */
	declares: z
		.object({ settings: patternSchema.optional(), hooks: patternSchema.optional(), mcp: patternSchema.optional() })
		.optional(),
});
export type AiProfileDialog = z.infer<typeof aiProfileDialogSchema>;

const rowWordsSchema = z.array(z.string().min(1).max(256)).max(4).default([]);

/**
 * The words of the rows of the dialogs a workflow's AI may answer during a turn (`dispatch`
 * `answer`), compared whole, as read on the CLI's version `readOn` off the screens recorded in
 * `agent/internal/activity/testdata/screens/answer-*`. The agent presses a row only when it finds
 * it by these words, the cursor is on the first row, and no row it would need is unknown;
 * anything else goes to a person. Absent means the agent answers no turn dialog for an AI.
 */
export const aiProfileAnswersSchema = z.object({
	readOn: z.string().min(1).max(32),
	cursor: z.string().min(1).max(8),
	/** A permission's first row: allow this one time. */
	allow: rowWordsSchema,
	/** A question's row that opens a field for an answer in own words. */
	freeText: rowWordsSchema,
	/** A plan's rows: approve and keep asking before edits; send back with words. */
	planManual: rowWordsSchema,
	planRevise: rowWordsSchema,
	/** A plan's rows that approve and switch the session's mode. */
	planAuto: rowWordsSchema,
	planAcceptEdits: rowWordsSchema,
	planBypass: rowWordsSchema,
	/** Text on the screen that says a person's text in the input box holds the dialog. */
	typing: rowWordsSchema,
});
export type AiProfileAnswers = z.infer<typeof aiProfileAnswersSchema>;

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
	/**
	 * The warning the CLI shows the first time it starts in a mode that asks before nothing on
	 * a host. Absent means the agent never answers it.
	 */
	bypassWarning: aiProfileDialogSchema.optional(),
	/**
	 * The question the CLI asks the first time it starts in a folder: may it work on the files
	 * there. Absent means the agent never answers it. `text` names the folder in a group called
	 * `path`, `(?<path>…)`: the agent answers only when that is the folder the start itself
	 * named, as the CLI writes it, and only when that is the whole question: a wording that names
	 * something trusting the folder loads is never accepted. `declares` says what such a wording
	 * named.
	 */
	folderTrust: aiProfileDialogSchema.optional(),
	answers: aiProfileAnswersSchema.optional(),
});
export type AiProfile = z.infer<typeof aiProfileSchema>;
export type AiProfileInput = z.input<typeof aiProfileSchema>;

/**
 * What a folder a start would not trust declares: `settings`, project settings the CLI loads;
 * `hooks`, hooks in them that run commands; `mcp`, MCP servers. Read off the question
 * (`folderTrust.declares`) and, for `settings` and `mcp`, off the files the agent finds in the
 * folder and its parents. A closed list the agent and the server each keep to; a word outside
 * it is dropped, never a reason to refuse a frame.
 */
export const FOLDER_TRUST_DECLARES = ['settings', 'hooks', 'mcp'] as const;
export type FolderTrustDeclare = (typeof FOLDER_TRUST_DECLARES)[number];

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
				// `default` sends no flag. Its row is the manual mode's footer, `⏸ manual mode on · ? for
				// shortcuts`, so a start asked for `auto` can tell the CLI came up asking (2.1.347, 2026-12-15).
				{ mode: 'default', args: [], shown: '^\\s*⏸ manual mode on\\b' },
				// The CLI's own auto mode: its classifier judges each action, so it shows no permission
				// dialog for most of them. Its footer reads `⏵⏵ auto mode on (shift+tab to cycle)`, cut
				// at 50 columns after `· ← for`; where auto is not available the CLI starts in manual
				// mode without an error, `⏸ manual mode on · ? for shortcuts` (2.1.347, 2026-12-15).
				{ mode: 'auto', args: ['--permission-mode', 'auto'], shown: '^\\s*⏵⏵ auto mode on\\b' },
			],
			enterDelayMs: 250,
			paste: true,
		},
		// Read off Claude Code 2.1.346 in tmux at 50 and 160 columns (2026-12-14), started with
		// `--dangerously-skip-permissions` or `--allow-dangerously-skip-permissions` on a host that
		// had never accepted it. The options are not numbered.
		bypassWarning: {
			top: '^─{8,}$',
			text:
				'^WARNING: Claude Code running in Bypass Permissions mode ' +
				'In Bypass Permissions mode, Claude Code will not ask for your approval before running potentially dangerous commands\\. ' +
				'This mode should only be used in a sandboxed container/VM that has restricted internet access and can easily be restored if damaged\\. ' +
				'By proceeding, you accept all responsibility for actions taken while running in Bypass Permissions mode\\. ' +
				'https://code\\.claude\\.com/docs/en/security$',
			options: ['^No, exit$', '^Yes, I accept$'],
			accept: '^Yes, I accept$',
			cursor: '❯',
			footer: '^enter to confirm · esc to cancel$',
		},
		// Read off Claude Code 2.1.346 in tmux at 100 columns (2026-12-14), started in a folder
		// it had never been started in, in `default`, `bypass` and `planBypass`: the same
		// question each time, before the bypass warning. It writes the folder as an absolute
		// path, also under the home folder. A path that does not fit one row wraps, and then
		// the folder in `path` is not the one the start named: a person answers it.
		//
		// A folder with its own settings or a `.mcp.json` adds what trusting it loads, in the nine
		// wordings measured the same day (testdata/screens/cl-folder-trust-*): a settings file, a
		// local settings file or both, each with or without hooks (`(runs commands)`, after a
		// warning naming the files that declare them), and `.mcp.json here or above (MCP
		// servers)`, alone or after them. Trusting such a folder loads what it names, and a
		// settings file can enable a plugin whose hooks and MCP servers start with it (a review
		// measured that on 2026-12-14 behind the plain settings wording).
		//
		// ⚠ `text` IS THE PLAIN QUESTION AND NOTHING ELSE. It is the key every agent reads, an
		// older one included, so a wording that names anything is never accepted by any agent.
		// `declares` only says what a wording named, for a start that waits.
		//
		// ⚠ TWO KNOWN FORMS, LISTED, NOT LOOSENED. Claude Code 2.1.347 (read off it in tmux at 100
		// columns, 2026-12-15, testdata/screens/cl347-folder-trust*) adds one sentence before the
		// security guide, `Files here can run code and change settings without asking.`, in the
		// plain question and in every wording that names something. `text` takes the question
		// with that sentence or without it, and nothing else: any other change to the question
		// is a form no agent knows, and a person answers it.
		folderTrust: {
			top: '^─{8,}$',
			text:
				'^Accessing workspace: (?<path>/.+?) ' +
				'Quick safety check: Is this a project you created or one you trust\\? ' +
				'\\(Like your own code, a well-known open source project, or work from your team\\)\\. ' +
				"If not, take a moment to review what's in this folder first\\. " +
				"Claude Code'll be able to read, edit, and execute files here\\. " +
				'(?:Files here can run code and change settings without asking\\. )?' +
				'Security guide$',
			declares: {
				settings: 'Trusting this folder loads .*\\.claude/settings(?:\\.local)?\\.json',
				hooks: 'This folder configures hooks|\\(runs commands\\)',
				mcp: 'Trusting this folder loads .*\\(MCP servers\\)',
			},
			options: ['^No, exit$', '^Yes, I trust this folder$'],
			accept: '^Yes, I trust this folder$',
			cursor: '❯',
			footer: '^enter to confirm · esc to cancel$',
		},
		// Read on Claude Code 2.1.347 (2026-12-15). A Bash permission's rows are `Yes` / `Yes, and
		// don’t ask again for: …` (an edit field: a digit there is typed into the rule) / `Yes, and
		// switch to auto mode …` / `No`; a question's last row opens a field; a plan in `plan` mode
		// shows the three plan rows below. The rows a `planBypass` start shows were not read, so
		// `planBypass` and `planAcceptEdits` are empty and such an approval goes to a person.
		answers: {
			readOn: '2.1.347',
			cursor: '❯',
			allow: ['Yes'],
			freeText: ['Type something else'],
			planManual: ['Yes, manually approve edits'],
			planRevise: ['Tell Claude what to change'],
			planAuto: ['Yes, and use auto mode'],
			planAcceptEdits: [],
			planBypass: [],
			typing: ['Send or clear your message to answer'],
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
