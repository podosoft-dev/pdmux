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

/**
 * The frame of the CLI's empty input box: the row right above the row `prompt` matches, and the
 * row right below it. The agent types a text only while the cursor stands at the start of the
 * prompt's row and both rows match (the screen may cut off one of them); a menu a person opened
 * in the CLI takes the box's place and reads `idle` by the prompts echoed above it. Absent means
 * the agent types on `idle` alone, as an agent before 0.1.54 does with every profile.
 */
export const aiProfileBoxSchema = z.object({ top: patternSchema, bottom: patternSchema });
export type AiProfileBox = z.infer<typeof aiProfileBoxSchema>;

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
	box: aiProfileBoxSchema.optional(),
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
	 * named. A question that never says what it loads names the folder in `pathOnly` instead,
	 * which only an agent from 0.1.54 reads: an older one leaves it to a person.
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
 * Codex 0.175.0 and opencode 1.19.6, and 2026-12-16 from Gemini CLI 0.74.0); a CLI update that
 * changes its wording is caught there.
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
			// ⚠ A NARROW PANE WRAPS THAT LINE, in the middle of its last hint: a plan at 50 columns
			// and a question with several answers at 30 end in `· esc to` and `cancel` (2.1.353,
			// 2026-12-19). A pattern sees one row and not where it is, and an answer has rows that
			// end in `esc` too, so no rule here says it: an agent from 0.1.54 reads the last two
			// rows of the screen together (ReadScreen).
			// Text typed while a question is open keeps the input box below it, and this row takes
			// the place of the question's last one (2.1.347 and 2.1.353).
			{ state: 'waiting', pattern: '^\\s*Send or clear your message\\b' },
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
		// Read off Claude Code 2.1.340 to 2.1.353 at 12 to 160 columns. A session with a name has it in
		// the rule above (`──── build the thing ─`), and in a narrow pane only the rule's end is left
		// (` build th… ─`), so a row is known by how it ends.
		box: { top: '─$', bottom: '─$' },
		// The second row of its header: `Opus 5.5 with xhigh effort · Claude Max`, and without an
		// effort `Opus 5.5 · Claude Max` (2.1.353, which shows the effort beside the input box).
		model: '\\s(?P<model>[A-Z][\\w.\\- ]*?)(?: with (?P<effort>\\w+) effort\\b| · (?:Claude [A-Z]\\w+|API Usage Billing)$)',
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
				// `default` names the mode that asks: without a flag, 2.1.351 started in auto mode in a fresh
				// home (2026-12-17). 2.1.351 lists the value as `manual` and still takes `default`, which
				// older versions list. Its row is the manual mode's footer, `⏸ manual mode on · ? for
				// shortcuts`, so a start asked for `auto` can tell the CLI came up asking (2.1.347, 2026-12-15).
				{ mode: 'default', args: ['--permission-mode', 'default'], shown: '^\\s*⏸ manual mode on\\b' },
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
		//
		// ⚠ 2.1.353 ASKS WITHOUT SAYING WHAT TRUSTING THE FOLDER LOADS. Read off it at 40 to 120
		// columns (2026-12-19, testdata/screens/cl353-folder-trust*), it asks `Trust this folder?`
		// in the same words about an empty folder and about one with hooks, permissions, MCP
		// servers or agents, so only the agent's own look at the folder tells them apart. It
		// names the folder in `pathOnly`, which an agent before 0.1.54 does not read: that agent
		// looks for less above the folder than the older question named, and finds no folder
		// here, so a person answers. A path of several rows stands behind a gutter (`│ `), and the
		// address follows `Learn more` in a terminal the CLI draws no links in. A folder inside a
		// repository, or a worktree, is asked about as `Trust this repository?`: a person's.
		// `pathOnly` never ends with a full stop, so a sentence drawn after the folder (the home
		// folder's `so Yes lasts for this session only.`) is not read as part of its name; a
		// folder whose own name ends with one is a person's too.
		folderTrust: {
			top: '^─{8,}$',
			text:
				'^(?:Accessing workspace: (?<path>/.+?) ' +
				'Quick safety check: Is this a project you created or one you trust\\? ' +
				'\\(Like your own code, a well-known open source project, or work from your team\\)\\. ' +
				"If not, take a moment to review what's in this folder first\\. " +
				"Claude Code'll be able to read, edit, and execute files here\\. " +
				'(?:Files here can run code and change settings without asking\\. )?' +
				'Security guide|' +
				'Trust this folder\\? (?:│ )?(?<pathOnly>/(?:.*?[^. ])?) ' +
				'Files here can run code without asking\\. ' +
				'Learn more(?:: https://code\\.claude\\.com/docs/en/permissions)?)$',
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
		// Read on Claude Code 2.1.347 (2026-12-15) and again on 2.1.353 (2026-12-19), which has the
		// same words. A Bash permission's rows are `Yes` / `Yes, and
		// don’t ask again for: …` (an edit field: a digit there is typed into the rule) / `Yes, and
		// switch to auto mode …` / `No`; a question's last row opens a field; a plan in `plan` mode
		// shows the three plan rows below. The rows a `planBypass` start shows were not read, so
		// `planBypass` and `planAcceptEdits` are empty and such an approval goes to a person.
		answers: {
			readOn: '2.1.353',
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
			// Shell mode: a person typed `!`, also with nothing after it, and what stands in the box
			// would run as a command (0.180.0 at 24 to 100 columns, 2026-12-26). The box's own row
			// starts with `!` at column 0, and no row of the transcript does (`• You ran …`, output is
			// indented). The footer's `Shell mode` is not read: ordinary output may hold the words,
			// and delivery would wait for as long as they were on the screen.
			{ state: 'draft', pattern: '^!(?: |$)' },
			{ state: 'idle', pattern: '^› ' },
		],
		// ⚠ NOT `!` TOO: the shell box is not the input box, and a prompt typed there runs.
		prompt: '^› ',
		// Read off Codex 0.174.0, 0.175.0 and 0.179.0 at 20 to 140 columns. Without colours (`NO_COLOR`)
		// it draws no frame and leaves both rows blank; in its menus the cursor stands elsewhere.
		box: { top: '(?:─|^)$', bottom: '(?:─|^)$' },
		// Flags as `codex --help` lists them (0.175.0, which has no --full-auto).
		launch: {
			command: 'codex',
			model: ['-m', '{}'],
			effort: ['-c', 'model_reasoning_effort={}'],
			permission: [
				// The mode that asks: commands run in a read-only sandbox, so an edit or any command that
				// writes is a request for approval. Without flags the CLI takes its config and the folder's
				// trust, which can be workspace-write or never ask. 0.178.0 lists `on-request` and `never`.
				{ mode: 'default', args: ['--sandbox', 'read-only', '--ask-for-approval', 'on-request'] },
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
			// The keys under a question of the AI, behind the question's gutter: one row from 60
			// columns, and at 40 the longer ones wrap into two, of which this reads the second
			// (1.19.6, 2026-12-26). Without hooks the dialog otherwise reads as a draft or as nothing.
			{
				state: 'waiting',
				pattern: '^\\s*┃  (?:⇆ +tab +)?(?:↑↓ +select +)?enter +(?:submit|confirm|toggle) +esc +dismiss *$',
			},
			{ state: 'waiting', pattern: '^\\s*┃  (?:tab +)?select +(?:submit|confirm|toggle) +dismiss *$' },
			{ state: 'busy', pattern: '\\besc interrupt\\b' },
			{ state: 'idle', pattern: 'ctrl\\+p commands' },
		],
		prompt: '^\\s*┃  ',
		// The TUI takes a model and --auto (1.19.6); effort (--variant) is a `run` option only,
		// and there is no edits-only mode. Nor is there a flag for a mode that asks, so `default`
		// starts it on its own permission rules, which allow edits and commands unless the person's
		// config says `ask` (opencode.ai/docs/permissions, read 2026-12-17).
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
		// Everything below was read off Gemini CLI 0.74.0 in tmux at 120, 80 and 40 columns
		// (2026-12-16, testdata/screens/gm-*), with a model server of our own behind it.
		//
		// ⚠ ITS OWN ROWS ARE KNOWN BY THEIR FIRST COLUMNS. The status row and the input row start
		// at column 0 or 1, what the AI writes after `✦ ` or at column 2, a person's prompt at
		// column 3 after ` > `, and what a program printed stands behind a box's `│`. So the rules
		// are anchored, and a conversation that quotes these rows does not look like them. Two
		// rows could be imitated: an answer that is only the `Queued` line reads busy, and a
		// program that prints a question's last row bare reads waiting, below 80 columns.
		id: 'gemini',
		names: ['gemini'],
		commands: ['gemini'],
		rules: [
			// The status row while a turn runs; it starts at column 0 in the short view (Tab twice).
			// ⚠ `(esc to cancel, 5s)` IS NOT ON EVERY ONE: a long thought cuts it off.
			{ state: 'busy', pattern: '^ ?[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏] \\S' },
			// ⚠ NEITHER IS THE SPINNER. Where the thought leaves no room for the hint at the right
			// edge (from about 34 characters at 80 columns), the CLI draws the hint over the start
			// of the row, sometimes with no space after it, and the empty input box below it would
			// read idle.
			{ state: 'busy', pattern: '^(?:\\? for shortcuts|press tab twice for more) *\\S' },
			// ⚠ THE THREE SCREENS OF A RUNNING TURN WITHOUT THAT ROW, each with the empty input box:
			// a command that has printed nothing for 5 s (a quiet build shows it too, so it is
			// not a question), a command the keys go to (Tab), and a prompt kept while its MCP
			// servers start.
			{ state: 'busy', pattern: '^ ! Shell awaiting input \\(Tab to focus\\)' },
			{ state: 'busy', pattern: '^│ .*\\(Shift\\+Tab to unfocus\\) │$' },
			{ state: 'busy', pattern: '^  Queued \\(press ↑ to edit\\):$' },
			// Shell mode: a person typed `!`, and a prompt would run as a command.
			{ state: 'draft', pattern: '^ !   Type your shell command' },
			// This hint stands alone only beside an empty input box with nothing asked (80 columns
			// and wider). It comes before the questions: the output of a command may quote one.
			{ state: 'idle', pattern: '^ {20,}(?:\\? for shortcuts|press tab twice for more)$' },
			// The last row of every question about a tool, and the keys of a question with
			// choices or a plan. They come before the input row, which stays on screen under the
			// question with `ui.collapseDrawerDuringApproval` off.
			{ state: 'waiting', pattern: '^│ [● ] \\d+\\. No, suggest ch' },
			{ state: 'waiting', pattern: '^│ Enter to (?:select|submit) · ' },
			// The empty input box, `*` in YOLO mode; the last two are vim mode, where a paste goes in too.
			{ state: 'idle', pattern: "^ [>*]   (?:Type your message or|Press '(?:Esc' for NORMAL|i' for INSERT) mode\\.)" },
			// The mode row, which is drawn with the input box and never with a dialog in its place. A
			// folder just trusted leaves the answered dialog on screen, above the CLI it restarts:
			// with text in the box, and so no placeholder, that dialog would read as a question.
			{ state: 'idle', pattern: '^ (?:Shift\\+Tab to accept edits|auto-accept edits|plan Shift\\+Tab to |YOLO Ctrl\\+Y)' },
			// The dialogs that take the input box's place: the folder's trust, the sign-in, a used-up
			// quota, /model.
			{ state: 'waiting', pattern: '^ ?│ +● +\\d+\\. ' },
			{ state: 'waiting', pattern: '^ ?│ +\\((?:Use|Press) Enter to ' },
		],
		// `!` is shell mode: a command half typed there is a person's text too.
		prompt: '^ [>*!] ',
		// Flags as `gemini --help` lists them (0.74.0). It has no effort flag, and `--list-models`
		// prints a description of each model, not one name on a line. A folder that is not trusted
		// takes no mode: the CLI comes up asking, which its mode row shows.
		launch: {
			command: 'gemini',
			model: ['--model', '{}'],
			permission: [
				{ mode: 'acceptEdits', args: ['--approval-mode', 'auto_edit'], shown: '^ auto-accept edits\\b' },
				{ mode: 'plan', args: ['--approval-mode', 'plan'], shown: '^ plan Shift\\+Tab to ' },
				{ mode: 'bypass', args: ['--approval-mode', 'yolo'], shown: '^ YOLO Ctrl\\+Y' },
				// Named so a settings default of another mode does not apply (`--approval-mode` choices
				// `default`, `auto_edit`, `yolo`, `plan`: docs/cli/cli-reference.md, read 2026-12-17).
				{ mode: 'default', args: ['--approval-mode', 'default'], shown: '^ Shift\\+Tab to accept edits' },
			],
			enterDelayMs: 150,
			paste: true,
		},
	},
];
