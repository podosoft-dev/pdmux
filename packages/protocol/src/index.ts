/**
 * @pdmux/protocol — the contract between an agent and the server.
 *
 * WHY IT IS ITS OWN PACKAGE: three programs have to agree on these shapes (the
 * Bun API, the SvelteKit web app and the agent). Anything they disagree about
 * becomes a runtime surprise on someone else's machine, so the shapes live in one
 * place, are validated with zod at every boundary, and carry a version.
 *
 * COMPATIBILITY RULE (additive-only): add optional fields, never rename or remove
 * one, and never change a field's meaning. An agent is installed on machines you
 * may not be able to upgrade today; the server must keep understanding it. A
 * breaking change bumps PROTOCOL_VERSION and the server keeps the old reader.
 */
import { z } from 'zod';
import { SESSION_NAME_PATTERN, TERMINAL_CLIPBOARD_MAX, TERMINAL_MOUSE_MAX } from './terminal.js';
import { fsTransferRequestSchema, fsTransferResultSchema } from './file-transfer.js';
import { aiProfileSchema } from './ai-profiles.js';
import { DISPATCH_KEYS } from './dispatch-keys.js';
export * from './file-transfer.js';
export * from './ai-profiles.js';
export * from './dispatch-keys.js';

export const PROTOCOL_VERSION = 1;

/**
 * Version SEMANTICS live next to the version constant, and are re-exported here so a
 * consumer never has to know whether "is this agent old" is a frame question or a
 * string question. `PROTOCOL_VERSION` is the hard gate (the wire shape); the SemVer
 * comparison below is the soft one (which build is running).
 */
export {
	MIN_SUPPORTED_AGENT,
	agentVersionState,
	compareSemver,
	compareVersionStrings,
	parseSemver,
	type AgentVersionInput,
	type AgentVersionState,
	type Semver,
} from './semver.js';

// ---------------------------------------------------------------------------
// Primitives
// ---------------------------------------------------------------------------

/** Percentages are integers 0..100 — the UI never needs more resolution. */
export const percent = z.number().int().min(0).max(100);

/** Unix seconds. Every timestamp in this protocol is UTC seconds, never a string. */
export const epochSeconds = z.number().int().nonnegative();

/** The most characters of an asked plan, permission subject or question `muxAsk.text` carries. */
export const ASK_TEXT_MAX = 8192;

/**
 * What an AI CLI is asking, as its hooks reported it: a question with choices, a plan
 * to approve, or a permission for a tool. The agent cuts each string to these bounds
 * (on a character boundary) and sets `truncated` when any string in it was cut.
 */
export const muxAskSchema = z.object({
	/** `question`, `plan` or `permission`. An open string, like `state`. */
	kind: z.string().min(1).max(16),
	/** The tool a permission is asked for. */
	tool: z.string().min(1).max(64).optional(),
	/** A plan's body, a permission's subject (the command, the file), or the first question. */
	text: z.string().max(ASK_TEXT_MAX).default(''),
	/** A plan's file on the host, where the CLI names one. */
	path: z.string().min(1).max(1024).optional(),
	questions: z
		.array(
			z.object({
				header: z.string().max(128).optional(),
				text: z.string().max(1024),
				options: z
					.array(z.object({ label: z.string().max(256), description: z.string().max(512).optional() }))
					.max(8)
					.default([]),
				multi: z.boolean().optional(),
			}),
		)
		.max(4)
		.default([]),
	/** `text` was cut to fit. */
	truncated: z.boolean().optional(),
	/**
	 * This occurrence, given by the agent: new each time the CLI asks, also when it asks the same
	 * thing again. An answer names it (`dispatch` `askId`) and is refused once another ask is open.
	 * An agent that predates it sends none, and is sent no AI answer.
	 */
	id: z.string().min(1).max(64).optional(),
	/** The CLI's permission mode when it asked, in the CLI's own word (Claude Code's hook `permission_mode`). */
	mode: z.string().min(1).max(32).optional(),
});
export type MuxAsk = z.infer<typeof muxAskSchema>;

/**
 * What a person's input in a session was, beside `humanInputAt` on its activity.
 *
 * `source` is `keys` (typed through a pdmux viewer) or `prompt` (a prompt submitted in the
 * AI CLI, read from its hooks); an open string, like the activity's `state`. For a prompt,
 * `tag` is the tag it began with when that is a tag the CLI is not known to submit itself,
 * so a wrapper a newer CLI adds shows up by name, and `origin` is how the CLI's own record of
 * the prompt says it came in (`typed`), where the agent could read it. Never any of the
 * prompt's text, nor its length.
 */
export const muxHumanInputSchema = z.object({
	source: z.string().min(1).max(16),
	tag: z.string().min(1).max(40).optional(),
	origin: z.string().min(1).max(40).optional(),
});
export type MuxHumanInput = z.infer<typeof muxHumanInputSchema>;

/** The most bytes of UTF-8 a conversation's transcript path takes. */
const CONVERSATION_TRANSCRIPT_BYTES = 1024;

/** A control or a format character, by this runtime's Unicode tables. */
const CONTROL_OR_FORMAT = /[\p{Cc}\p{Cf}]/u;

/**
 * Whether a path is written clean: after the leading `/`, no part is empty (`//`, a trailing
 * `/`), `.` or `..`, so it names one file as written. The agent sends only such paths
 * (`conversationTranscriptOf`, Go's `path.Clean`).
 */
function cleanPath(path: string): boolean {
	return path.slice(1).split('/').every((part) => part !== '' && part !== '.' && part !== '..');
}

/** How many bytes text takes as UTF-8. */
function utf8Bytes(text: string): number {
	let bytes = 0;
	for (const char of text) {
		const point = char.codePointAt(0) ?? 0;
		bytes += point < 0x80 ? 1 : point < 0x800 ? 2 : point < 0x10000 ? 3 : 4;
	}
	return bytes;
}

/**
 * The AI CLI's current conversation, as its hooks named it: the conversation's id and the
 * path of its transcript on the host, so a later step can hand them to a command as
 * arguments. Identifiers and a path only: nothing of what was said leaves the host.
 *
 * The id starts with a letter or a digit, so it cannot read as a command's option. The path
 * is absolute (so it cannot read as an option either), clean (no empty, `.` or `..` part), at
 * most 1024 bytes of UTF-8 as JSON writes it (a `\` or a `"` takes two), and holds no control
 * or format character: none of the C0 and C1 controls, and none of the characters that turn
 * the text around them (U+202E, U+2066 to U+2069) or hide a part of it (zero-width ones, U+FEFF). The pattern holds the part both of the agent's RE2 and the server read the same
 * way (written with `\x` escapes); the bytes, the format characters and the clean parts are a
 * refinement, which only the server applies. The agent counts the bytes as Go writes JSON, which
 * escapes more (`<` takes six), so every path it sends fits here.
 *
 * ⚠ A VALUE OUTSIDE THESE TAKES THE WHOLE HEARTBEAT WITH IT: the agent sends less than this
 * takes (`conversationTranscriptOf` in its activity package: graphic characters only, by its own
 * Unicode tables, so a format character newer than them is refused there too).
 */
export const muxConversationSchema = z.object({
	id: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/),
	transcript: z
		.string()
		.min(1)
		.max(CONVERSATION_TRANSCRIPT_BYTES)
		.regex(/^\/[^\x00-\x1f\x7f-\x9f]*$/)
		.refine((path) => utf8Bytes(JSON.stringify(path)) - 2 <= CONVERSATION_TRANSCRIPT_BYTES && !CONTROL_OR_FORMAT.test(path) && cleanPath(path), {
			message: 'A transcript path is at most 1024 bytes as JSON, clean, and holds no control or format character',
		})
		.optional(),
});
export type MuxConversation = z.infer<typeof muxConversationSchema>;

/**
 * What the AI CLI said it left running when its last turn ended (Claude Code's `Stop` hook,
 * `background_tasks`), as two counts. The CLI sits at its prompt and goes on by itself once such
 * a task ends. `agents` end by themselves and hand their result back: subagents, and the CLI's own
 * workflows. `others` may never end (a dev server): background commands, monitors, MCP tasks,
 * and every kind the agent does not know. Counts only: a task's description and command are a
 * person's and the model's words, may hold a secret, and never leave the CLI's hook.
 *
 * ⚠ THE AGENT CUTS BOTH AT 999: a value outside the range takes the whole heartbeat with it.
 */
export const muxBackgroundSchema = z.object({
	agents: z.number().int().min(0).max(999),
	others: z.number().int().min(0).max(999),
});
export type MuxBackground = z.infer<typeof muxBackgroundSchema>;

/**
 * A terminal multiplexer session on the host (tmux today; the shape is generic on
 * purpose — `attached` and `windows` are what a target picker needs to show).
 */
/**
 * What a session is doing, as the agent judged it from the session's foreground
 * process, the hooks an AI CLI reported and, where the session engine offers it,
 * the screen.
 *
 * `state` is one of `shell` (a prompt with nothing running), `program` (a program
 * that is not an AI CLI, named by `program`), and for an AI CLI `idle`, `busy`,
 * `waiting` (it asked the person something), `draft` (somebody is typing into it)
 * or `unknown`. ⚠ AN OPEN STRING, NOT AN ENUM: a heartbeat that fails validation
 * takes the host off the dashboard, so a state a newer agent adds must reach an
 * older server as a value it shows as unknown, not as a rejected frame. `source`
 * is open for the same reason (`hook`, `screen`, `process`).
 *
 * The whole object is absent when the agent did not look — an older agent, a
 * platform it cannot read processes on — which is not the same as `unknown`.
 */
export const muxActivitySchema = z.object({
	state: z.string().min(1).max(32),
	source: z.string().min(1).max(16),
	/** The AI profile that matched the foreground process, such as `claude`. */
	profile: z.string().min(1).max(32).optional(),
	/** The foreground program's name, for `program` and for an AI CLI. */
	program: z.string().min(1).max(64).optional(),
	/** When the session entered `state`. */
	since: epochSeconds.optional(),
	/** When the program last wrote to the screen, where the session engine reports it. */
	lastOutputAt: epochSeconds.optional(),
	/**
	 * When a person last typed into the session: from the session engine where it reports
	 * typing, and from an AI CLI's hooks (a prompt submitted that the agent did not send).
	 */
	humanInputAt: epochSeconds.optional(),
	/** What that input was; absent from an older agent, and whenever `humanInputAt` is. */
	humanInputBy: muxHumanInputSchema.optional(),
	/**
	 * When a person last answered the AI CLI's own question (a permission prompt, a choice)
	 * through a pdmux viewer. The agent judges it as it passes the keys on, from what it saw
	 * on its last look; such keys do not move `humanInputAt`. Absent when nobody has, and
	 * from older agents.
	 */
	humanAnswerAt: epochSeconds.optional(),
	/**
	 * The AI CLI of this session is reachable by its own means (an extension, a queue or a
	 * server of the CLI), so a `send` with `inlet` can give it a person's words without typing
	 * into the screen. True says that the way in is open, not that the CLI is idle. Absent when
	 * there is none, and from older agents.
	 */
	takesPrompts: z.boolean().optional(),
	/** The model and effort the AI CLI reported or was started with; absent when unknown. */
	model: z.string().min(1).max(128).optional(),
	effort: z.string().min(1).max(32).optional(),
	/**
	 * The permission mode the AI CLI's screen shows, by its profile's `shown` patterns (Claude
	 * Code's footer for `auto`); absent when the screen shows none the profile knows, which for
	 * Claude Code is its manual mode, and from an older agent.
	 */
	permissionMode: z.string().regex(/^[A-Za-z][A-Za-z0-9-]{0,31}$/).optional(),
	/** What the AI CLI is asking; present only while `state` is `waiting` and a hook reported it. */
	ask: muxAskSchema.optional(),
	/**
	 * How the AI CLI's last turn ended, where its hooks say: `stop`, `interrupt` or
	 * `failure`. Present only while `state` is `idle`; absent when unknown or when no turn
	 * ran. An open string, like `state`.
	 */
	ended: z.string().min(1).max(16).optional(),
	/**
	 * The AI CLI's current conversation; it changes when the CLI starts a new one. Absent
	 * when the CLI's hooks are not installed, before its first hook, and from older agents.
	 */
	conversation: muxConversationSchema.optional(),
	/**
	 * What the AI CLI left running in the background, present only while `state` is `idle`.
	 * ⚠ ABSENT MEANS UNKNOWN, AND ZERO MEANS NONE: a CLI whose hooks name no such list (Codex,
	 * opencode, an older Claude Code), no hooks, no turn ended yet, a conversation just
	 * cleared, and an older agent all send nothing here.
	 */
	background: muxBackgroundSchema.optional(),
	/**
	 * Only on a dispatch's answer, after the `interrupt` key, while `state` is `draft`: whether the
	 * text in the AI CLI's input box is exactly the last text the agent typed into the session (the
	 * prompt mark taken off, the rows the CLI wrapped joined). `true` says the CLI put back what was
	 * sent, not a person's text; `false` says it is something else, if only by a character. Absent
	 * in heartbeats, on every other answer, when the agent remembers no text it sent there, and from
	 * an agent before 0.1.52: the server then judges by `humanInputAt` alone.
	 */
	draftIsLastSent: z.boolean().optional(),
});
export type MuxActivity = z.infer<typeof muxActivitySchema>;

export const muxSessionSchema = z.object({
	/** Display hints only. Neither the shell nor an icon is evidence of readiness for input. */
	shell: z.string().min(1).max(64).optional(),
	foregroundProgram: z.string().min(1).max(64).optional(),
	name: z.string().min(1).max(128),
	backend: z.enum(['native', 'tmux']).optional(),
	sessionId: z.guid().optional(),
	tmuxId: z.string().regex(/^\$[0-9]{1,16}$/).optional(),
	attached: z.number().int().nonnegative().default(0),
	windows: z.number().int().nonnegative().default(0),
	/**
	 * When the session was created, in seconds. tmux numbers its sessions from `$0` again when its
	 * server starts again, and a native session that a restart of the machine ended comes back under
	 * its `sessionId` with a new shell, so an id alone can come to name another session; the two
	 * together do not. Absent from an older agent, for a native session in an engine from before the
	 * field, which lives on under a newer agent, and where tmux does not say.
	 */
	createdAt: epochSeconds.optional(),
	activity: muxActivitySchema.optional(),
});
export type MuxSession = z.infer<typeof muxSessionSchema>;

/**
 * One usage window reported by a coding agent (e.g. a session window and a weekly
 * window).
 *
 * BOTH POLARITIES TRAVEL: providers disagree — one reports what is left, the other
 * what is spent — and a card should always draw "remaining". Keeping both means a
 * tooltip can show the number the provider's own UI shows.
 */
export const usageWindowSchema = z.object({
	/** Stable key chosen by the provider adapter, e.g. `session`, `weekly`. */
	key: z.string().min(1).max(32),
	/** Fallback label for a UI with no translation for `key`. */
	label: z.string().max(64).optional(),
	usedPct: percent.nullable().default(null),
	remainingPct: percent.nullable().default(null),
	/** When this window resets. A window whose reset already passed is dropped. */
	resetsAt: epochSeconds.nullable().default(null),
});
export type UsageWindow = z.infer<typeof usageWindowSchema>;

export const agentUsageSchema = z.object({
	/** Provider id, e.g. the CLI's binary name. The core stays provider-neutral. */
	provider: z.string().min(1).max(32),
	/**
	 * Which account these numbers belong to, as the source names it — a label a usage
	 * wrapper writes, never anything read from a credential. Absent when the source does
	 * not say, and then the host's own label for the provider stands in for it.
	 */
	account: z.string().min(1).max(64).optional(),
	/** Live process count for that provider (exact name match, not a cmdline grep). */
	processes: z.number().int().nonnegative().default(0),
	/** When the numbers were taken — a stale snapshot is dimmed, not hidden. */
	ts: epochSeconds.nullable().default(null),
	windows: z.array(usageWindowSchema).max(8).default([]),
	/**
	 * When the last of the windows the source reported has reset: sent with `windows: []` once
	 * every one of them has. It tells an account whose limits started again from one nobody
	 * measured; without it `windows: []` says only that no budget was read.
	 *
	 * ⚠ IT IS AS OLD AS `ts`. The account may have been used from another host since, so a row of
	 * the same account with a later `ts` wins. `ts` is never after `resetAt`, and is null when
	 * the source did not say when it measured.
	 *
	 * ⚠ THE PROVIDER'S TIME, NOT THE HOST'S. A host whose clock runs ahead sends it early, so a
	 * reader holds it against its own clock: a time still ahead means "not yet".
	 *
	 * Absent while a window is open, when the numbers could not be read, when the CLI never ran,
	 * when all the source reported is a short window (half a day or less: it may have left a
	 * longer one out), from 30 days after that reset, and from an older agent.
	 */
	resetAt: epochSeconds.optional(),
});
export type AgentUsage = z.infer<typeof agentUsageSchema>;

/** Result of probing one registered service port on the host. */
export const serviceProbeSchema = z.object({
	/** Server-assigned service id, echoed back so the UI can join without guessing. */
	id: z.guid(),
	status: z.enum(['up', 'down', 'unknown']).default('unknown'),
	latencyMs: z.number().int().nonnegative().nullable().default(null),
});
export type ServiceProbe = z.infer<typeof serviceProbeSchema>;

/**
 * A TCP port the host is currently listening on — discovered, not registered.
 * The point is to spare somebody `lsof` on the box before they can register a
 * service: the dev server they just started is already in this list.
 *
 * ⚠ NO PID, DELIBERATELY. A pid is useless on a screen — it is not stable across
 * a restart and nothing here can act on it — and shipping the host's process
 * table to a remote dashboard is a wider disclosure than this product needs to
 * make. The process NAME is what a person reads the row by.
 *
 * `loopbackOnly` is not decoration either: a service bound to 127.0.0.1 is very
 * often unauthenticated precisely because its author reasoned nothing off-box
 * can reach it. Anything that later forwards a port has to see that bit.
 */
export const listenerSchema = z.object({
	port: z.number().int().min(1).max(65535),
	/** Executable name, not a command line — an argv can carry a token. */
	process: z.string().max(64).default(''),
	/** Bound to loopback only, so nothing off the host reaches it today. */
	loopbackOnly: z.boolean().default(false),
});
export type Listener = z.infer<typeof listenerSchema>;

// ---------------------------------------------------------------------------
// Heartbeat — what a host looks like right now
// ---------------------------------------------------------------------------

/**
 * Resource usage. Absolute bytes travel WITH the percentages: a tooltip wants
 * "12Gi/30Gi" and a percentage alone cannot produce it.
 */
export const resourceSchema = z.object({
	cpuPct: percent.nullable().default(null),
	memPct: percent.nullable().default(null),
	diskPct: percent.nullable().default(null),
	memUsedBytes: z.number().nonnegative().nullable().default(null),
	memTotalBytes: z.number().nonnegative().nullable().default(null),
	diskUsedBytes: z.number().nonnegative().nullable().default(null),
	diskTotalBytes: z.number().nonnegative().nullable().default(null),
	/**
	 * Swap. ⚠ `swapTotalBytes: 0` IS A MEASUREMENT, NOT A FAILURE — it says "this
	 * host has no swap", which is the ordinary state of a container and of a
	 * server built with swap off. All three null is the other fact: nobody could
	 * look, which is also what an agent too old to know the word `swap` produces.
	 * Collapsing the first into the second would make upgrading such an agent
	 * appear to change nothing.
	 */
	swapPct: percent.nullable().default(null),
	swapUsedBytes: z.number().nonnegative().nullable().default(null),
	swapTotalBytes: z.number().nonnegative().nullable().default(null),
	load1: z.number().nonnegative().nullable().default(null),
	uptimeSec: z.number().int().nonnegative().nullable().default(null),
});
export type Resource = z.infer<typeof resourceSchema>;

/**
 * Something the agent cannot fix by itself and the operator should see: git is
 * missing, the state directory is unwritable, the PTY fell back to a limited
 * mode. Without this it only shows up in `doctor` output on the host — which
 * nobody runs until they already suspect a problem.
 */
export const agentDiagnosticSchema = z.object({
	level: z.enum(['info', 'warn', 'error']).default('info'),
	/** Stable code so a UI can translate it; the message is the fallback. */
	code: z.string().min(1).max(64),
	message: z.string().max(512).default(''),
});
export type AgentDiagnostic = z.infer<typeof agentDiagnosticSchema>;

/** State of the Cloudflare connector process managed by this agent. */
export const cloudflaredStatusSchema = z.object({
	state: z.enum(['off', 'installing', 'connecting', 'connected', 'failed']).default('off'),
	version: z.string().max(32).nullable().default(null),
	/** Stable diagnostic code; provider output and credentials never travel here. */
	errorCode: z.string().max(64).nullable().default(null),
});
export type CloudflaredStatus = z.infer<typeof cloudflaredStatusSchema>;

/** The most models one AI program may list; the agent truncates to it before sending. */
export const AI_PROGRAM_MODELS_MAX = 64;

/**
 * One AI CLI the agent found installed, looked up on the PATH of the user's login
 * shell — the PATH a terminal on that host has — not the PATH of the service.
 *
 * `id` is the agent's profile id (`claude`, `codex`, `opencode`, `gemini`) and is an
 * OPEN STRING for the same reason `muxActivity.profile` is: a profile a newer agent adds
 * must reach an older server as data, not as a rejected frame.
 */
export const aiProgramSchema = z.object({
	id: z.string().min(1).max(32),
	/** What `--version` printed, reduced to the version. Null when it did not answer in time. */
	version: z.string().min(1).max(64).nullable().default(null),
	/** The models the CLI lists itself (`opencode models`). Absent where it has no such list. */
	models: z.array(z.string().min(1).max(128)).max(AI_PROGRAM_MODELS_MAX).optional(),
	/**
	 * A shell on the host does not find this CLI: pdmux installed it, `~/.local/bin` of the
	 * agent's account holds it, and the login shell's PATH does not. Absent otherwise, where
	 * the shell did not answer, and from agents older than the field.
	 */
	offPath: z.boolean().optional(),
});
export type AiProgram = z.infer<typeof aiProgramSchema>;

/**
 * The AI CLIs installed on a host, as of one look.
 *
 * ⚠ ABSENT AND EMPTY ARE DIFFERENT ANSWERS, as with `listeners`. Absent is an agent that
 * did not look (older, or the look is still running); `programs: []` is one that looked
 * and found none. A heartbeat carries this only when it is news — the first beat after
 * a look that `hello` did not carry, and after each hourly look — so a reader keeps the
 * last one it was given rather than clearing it on a heartbeat without it.
 */
export const aiProgramsSchema = z.object({
	/** When the agent looked. */
	checkedAt: epochSeconds,
	programs: z.array(aiProgramSchema).max(16).default([]),
});
export type AiPrograms = z.infer<typeof aiProgramsSchema>;

/**
 * Whether one AI CLI on a host has the hooks pdmux relies on, as the agent's own
 * `hooks status` reads them (docs/AUTOMATION.md section 2.2).
 *
 * `state` is `installed`, `partial`, `absent` or `unknown` (the agent could not tell:
 * an unreadable or malformed settings file). ⚠ AN OPEN STRING, NOT AN ENUM, for the same
 * reason `aiProgram.id` is: a state a newer agent adds must reach an older server as
 * data, not as a rejected heartbeat. A reader treats a value it does not know as
 * `unknown`.
 *
 * `found` and `expected` count hook events: how many of the events the agent would
 * write for the CLI's version are in the settings file. They are set for `installed`,
 * `partial` and `absent` of a CLI that has events, and left out otherwise. Only these
 * numbers, the state, a version string and, for `partial`, the names of the missing events
 * leave the host; the settings file does not.
 */
export const hookProgramSchema = z.object({
	id: z.string().min(1).max(32),
	state: z.string().min(1).max(16),
	found: z.number().int().min(0).max(64).optional(),
	expected: z.number().int().min(0).max(64).optional(),
	/**
	 * For `partial`, the events the agent writes for the CLI's version that the settings file
	 * lacks, in the agent's order. Names from the agent's own list only, never text from the
	 * file. Left out otherwise; a reader given none has the counts and no names.
	 */
	missing: z.array(z.string().min(1).max(64)).max(64).optional(),
	/** What `--version` printed, reduced to the version; null when no CLI answered. */
	version: z.string().min(1).max(64).nullable().default(null),
	/**
	 * Who put the hooks there: `agent` (the agent's own folder), `person` (a hand-run
	 * `hooks install` or an edited settings file) or `both`. Open strings, like `state`;
	 * left out by an agent that does not install hooks itself.
	 */
	by: z.string().min(1).max(16).optional(),
	/** When the agent wrote its hooks; left out when it did not. */
	at: epochSeconds.optional(),
	/**
	 * Why the agent did not install or repair them: a code such as `off-host`, `removed` or
	 * `read-only` (docs/AUTOMATION.md). A reader shows a general sentence for one it does not
	 * know. Never a path or text from the user's files. On hooks that are `installed` it can be
	 * `no-signal`: they run, but none of their signals reached a session while the screen saw
	 * that CLI end turns, so its sessions are read from the screen. It goes away once one does.
	 */
	reason: z.string().min(1).max(24).optional(),
	/** When a hook of this CLI last ran; left out when none has. */
	seenAt: epochSeconds.optional(),
});
export type HookProgram = z.infer<typeof hookProgramSchema>;

/**
 * The hook state of every program the agent supports hooks for, as of one look.
 *
 * ⚠ ABSENT IS NOT "ABSENT". An agent that never sends this (older, or the look is still
 * running) says nothing; a reader shows "unknown", never "not installed". A heartbeat
 * carries it when the look changed or after the first look a connection has not seen, so
 * a reader keeps the last one it was given.
 */
export const hookStateSchema = z.object({
	/** When the agent looked. */
	checkedAt: epochSeconds,
	programs: z.array(hookProgramSchema).max(8).default([]),
	/**
	 * The agent's own file, for the one command a person is shown (`<bin> hooks install`).
	 * ⚠ A person pastes it into a shell. The agent sends it only when it is an absolute path with
	 * no control or format character (spaces and quotes are allowed: the desktop app's agent lives
	 * under `Application Support`), a reader checks that again, and the command quotes it. A path
	 * that fails costs the command, never the heartbeat.
	 */
	bin: z.string().min(1).max(256).optional(),
	/**
	 * The account the agent runs as: the hooks it reads and installs are in that account's home, so
	 * a person runs the command as that account. Shown only, never put in a command; a reader drops
	 * one with a control or format character. Left out by an agent older than the field.
	 */
	user: z.string().min(1).max(64).optional(),
});
export type HookState = z.infer<typeof hookStateSchema>;

/**
 * Caps on program notifications in a heartbeat. The text caps count Unicode code points,
 * as zod's `max` and JSON Schema's `maxLength` both do: an emoji outside the BMP is one,
 * a joined emoji sequence is several. The agent cuts to them on a code point boundary
 * before sending, because over any of them the whole heartbeat is rejected.
 */
export const SESSION_NOTICE_CAPS = {
	/** The most notices one heartbeat carries; the agent sends the rest in the next. */
	maxPerHeartbeat: 16,
	titleMaxChars: 120,
	bodyMaxChars: 400,
} as const;

/**
 * A notification a program in a terminal raised: OSC 9, OSC 777 `notify`, OSC 99 (the
 * kitty protocol) or a bell. The host agent captures it whether or not anyone is
 * viewing the terminal, so a person can be told about it elsewhere.
 *
 * ⚠ THE TEXT IS THE PROGRAM'S, AND UNTRUSTED. The agent sends plain text only, with
 * control characters removed and invalid UTF-8 replaced; a reader still renders it as
 * text, never as markup.
 *
 * Delivery is at least once: the agent keeps a notice until a heartbeat carrying it
 * was written to the socket, so a reader dedupes on (`session`, `at`, `source`, text).
 */
export const sessionNoticeSchema = z.object({
	/**
	 * The session's key as in `heartbeat.sessions[]`: `sessionId` for a native session,
	 * `tmuxId` for a tmux session. The session may already have ended.
	 */
	session: z.string().min(1).max(128),
	/** Milliseconds since the epoch on the host, when the program raised it. */
	at: z.number().int().nonnegative(),
	/**
	 * How the program raised it: `osc9`, `osc777`, `osc99` or `bell` today. ⚠ AN OPEN
	 * STRING, NOT AN ENUM: a source a newer agent adds must reach an older server as data,
	 * not as a rejected heartbeat.
	 */
	source: z.string().min(1).max(16),
	title: z.string().max(SESSION_NOTICE_CAPS.titleMaxChars).optional(),
	body: z.string().max(SESSION_NOTICE_CAPS.bodyMaxChars).optional(),
});
export type SessionNotice = z.infer<typeof sessionNoticeSchema>;

export const heartbeatSchema = z.object({
	ts: epochSeconds,
	resource: resourceSchema.prefault({}),
	sessions: z.array(muxSessionSchema).max(256).default([]),
	usage: z.array(agentUsageSchema).max(16).default([]),
	services: z.array(serviceProbeSchema).max(64).default([]),
	/**
	 * Ports discovered listening on the host.
	 *
	 * ⚠ NO `.default([])`, AND THAT IS THE WHOLE POINT. An agent older than this
	 * field omits the key; a current agent always sends the array, empty or not.
	 * A default would fill the absence in during parsing and the two would become
	 * the same value — which is exactly what happened before this comment existed:
	 * a host running a pre-listeners agent was stored with `listeners: []` and the
	 * dashboard told its owner "nothing is listening on this host", which was a
	 * claim nobody had made. Absent means "this agent does not report ports";
	 * empty means "it looked and found none". Keep them apart all the way to the
	 * screen.
	 *
	 * ⚠ THE CAP IS A REJECTION, NOT A TRUNCATION. Exceeding it fails the whole
	 * heartbeat, which would take the host's resource bars and sessions down
	 * with it. The agent truncates to this number before sending.
	 */
	listeners: z.array(listenerSchema).max(128).optional(),
	/** Degraded capabilities on the host — surfaced on the card, not just in logs. */
	diagnostics: z.array(agentDiagnosticSchema).max(16).default([]),
	/** Absent from old agents; the default is the fail-closed, inactive state. */
	cloudflared: cloudflaredStatusSchema.prefault({ state: 'off', version: null, errorCode: null }),
	/** A newer look at the installed AI CLIs; absent when there is nothing new since `hello`. */
	aiPrograms: aiProgramsSchema.optional(),
	/**
	 * Whether each AI CLI has pdmux's hooks. Absent when nothing changed since the last beat
	 * that carried it, and from agents older than the field; an older server strips it.
	 */
	hookState: hookStateSchema.optional(),
	/**
	 * Notifications programs raised since the last heartbeat that carried them. Absent
	 * when there are none, and from agents older than the field; an older server strips
	 * it. A notice triggers an early heartbeat, so it does not wait out the interval.
	 */
	notices: z.array(sessionNoticeSchema).max(SESSION_NOTICE_CAPS.maxPerHeartbeat).optional(),
	/**
	 * `true`: the native engine answered for this beat, so `sessions` holds every native session
	 * the host has, none included. ⚠ ABSENT IS "NOT KNOWN", never "none": an agent older than
	 * 0.1.54, or an engine that did not answer. Without it a host whose last native session ended
	 * looks like one that could not be asked, and what belongs to that session waits for a day.
	 *
	 * `false`: `sessions` names some, and an engine that may hold others did not answer (after an
	 * update a host can run several). It overrules the list: a session it does not name may live.
	 */
	nativeListed: z.boolean().optional(),
});
export type Heartbeat = z.infer<typeof heartbeatSchema>;

// ---------------------------------------------------------------------------
// Git — read-only snapshots
// ---------------------------------------------------------------------------

export const gitRefSchema = z.object({
	name: z.string().min(1).max(255),
	kind: z.enum(['local', 'remote', 'tag']),
	sha: z.string().min(7).max(40),
	upstream: z.string().max(255).nullable().default(null),
	ahead: z.number().int().nonnegative().nullable().default(null),
	behind: z.number().int().nonnegative().nullable().default(null),
	/** Upstream branch no longer exists on the remote — a branch you can only push anew. */
	gone: z.boolean().default(false),
});
export type GitRef = z.infer<typeof gitRefSchema>;

/**
 * A row in the graph — and nothing more. The message body, the file list and the
 * patch are fetched when a commit is clicked: they were 58% of the feed when they
 * travelled with the list, and none of it is rendered before that click.
 */
export const gitCommitSchema = z.object({
	sha: z.string().min(7).max(40),
	parents: z.array(z.string().min(7).max(40)).max(16).default([]),
	refs: z.array(z.string().max(255)).max(64).default([]),
	author: z.string().max(255).default(''),
	date: epochSeconds.nullable().default(null),
	subject: z.string().max(1024).default(''),
});
export type GitCommit = z.infer<typeof gitCommitSchema>;

export const gitStatusFileSchema = z.object({
	path: z.string().max(1024),
	/** porcelain v2 index/worktree letters; `?` for untracked. */
	x: z.string().max(1).default(' '),
	y: z.string().max(1).default(' '),
});
export type GitStatusFile = z.infer<typeof gitStatusFileSchema>;

export const gitUncommittedSchema = z.object({
	staged: z.number().int().nonnegative().default(0),
	unstaged: z.number().int().nonnegative().default(0),
	untracked: z.number().int().nonnegative().default(0),
	conflicts: z.number().int().nonnegative().default(0),
	total: z.number().int().nonnegative().default(0),
	files: z.array(gitStatusFileSchema).max(500).default([]),
	/** Entries left out by the cap — a truncated list must not read as complete. */
	dropped: z.number().int().nonnegative().default(0),
	/**
	 * Submodule pointers that moved. Counted separately because a dirty submodule
	 * is invisible in the file list yet is exactly what makes a "clean" checkout
	 * commit something unexpected.
	 */
	submodules: z.number().int().nonnegative().default(0),
});
export type GitUncommitted = z.infer<typeof gitUncommittedSchema>;

export const gitHeadSchema = z.object({
	branch: z.string().max(255).nullable().default(null),
	sha: z.string().max(40).nullable().default(null),
	detached: z.boolean().default(false),
	upstream: z.string().max(255).nullable().default(null),
	ahead: z.number().int().nonnegative().nullable().default(null),
	behind: z.number().int().nonnegative().nullable().default(null),
});
export type GitHead = z.infer<typeof gitHeadSchema>;

/** One patched file inside a commit or working-tree diff. */
export const diffFileSchema = z.object({
	path: z.string().max(1024),
	oldPath: z.string().max(1024).nullable().default(null),
	status: z.enum(['A', 'M', 'D', 'R']).default('M'),
	add: z.number().int().nonnegative().default(0),
	del: z.number().int().nonnegative().default(0),
	binary: z.boolean().default(false),
	/** Clipped by the caps below; the flag keeps a partial patch honest. */
	truncated: z.boolean().default(false),
	lines: z.array(z.string()).default([]),
});
export type DiffFile = z.infer<typeof diffFileSchema>;

/**
 * Caps the AGENT applies before anything crosses the wire. A browser renders this:
 * a single lock-file commit produced a multi-megabyte payload before the per-line
 * cap existed, because a line cap alone lets one 50,000-character line through.
 */
export const DIFF_CAPS = {
	maxBytes: 200_000,
	maxFileLines: 800,
	maxLineChars: 500,
} as const;

export const commitDetailSchema = z.object({
	sha: z.string().min(7).max(40),
	subject: z.string().max(1024).default(''),
	body: z.string().default(''),
	bodyTruncated: z.boolean().default(false),
	/**
	 * Who wrote it and who committed it.
	 *
	 * ⚠ ONLY WHAT THE ROW LACKS. `gitCommitSchema` already carries the author's
	 * name and date for the graph, and putting them here again would pay for the
	 * same bytes twice on the one payload this contract was already trimmed to keep
	 * small. A detail is only ever shown for a row the client is holding.
	 *
	 * ⚠ AND THE COMMITTER IS USUALLY THE AUTHOR. The pair differs after a rebase,
	 * a cherry-pick or a patch applied on somebody's behalf — which is exactly when
	 * it matters — so the UI draws the committer only when it differs, and its
	 * appearance is itself the signal.
	 */
	authorEmail: z.string().max(255).default(''),
	committer: z.string().max(255).default(''),
	committerEmail: z.string().max(255).default(''),
	committerDate: epochSeconds.nullable().default(null),
	files: z.array(diffFileSchema).default([]),
	/** Files left out by the byte cap — a count, so the UI can say how many. */
	dropped: z.number().int().nonnegative().default(0),
	truncated: z.boolean().default(false),
	/**
	 * A merge shown against its first parent usually has no patch. Storing that
	 * fact is what stops it being recomputed on every single pass.
	 */
	empty: z.boolean().default(false),
});
export type CommitDetail = z.infer<typeof commitDetailSchema>;

export const workingDiffSchema = z.object({
	staged: z.array(diffFileSchema).default([]),
	unstaged: z.array(diffFileSchema).default([]),
	untracked: z.array(diffFileSchema).default([]),
	dropped: z.number().int().nonnegative().default(0),
	truncated: z.boolean().default(false),
});
export type WorkingDiff = z.infer<typeof workingDiffSchema>;

/**
 * A ref as the REMOTE advertises it right now.
 *
 * ⚠ THIS IS NOT `gitRefSchema` AND THE DIFFERENCE IS THE POINT. That one is a
 * local ref — including `refs/remotes/*`, which is a remote-TRACKING ref and
 * therefore as old as the last fetch somebody ran. This one comes from asking the
 * remote itself, so it describes the remote at the moment of the check.
 *
 * ⚠ IT CARRIES A SHA AND NOT A DISTANCE. `ls-remote` downloads no objects, so
 * "the local ref points somewhere else" is knowable and "you are three commits
 * behind" is not. Anything that turns the first into the second is inventing a
 * number.
 */
export const gitRemoteRefSchema = z.object({
	name: z.string().max(255),
	sha: z.string().min(7).max(40),
	kind: z.enum(['branch', 'tag']).default('branch'),
});
export type GitRemoteRef = z.infer<typeof gitRemoteRefSchema>;

/** The result of one remote check, or the reason there is none. */
export const gitRemoteCheckSchema = z.object({
	checkedAt: epochSeconds,
	refs: z.array(gitRemoteRefSchema).max(2000).default([]),
	/** Set when the remote could not be reached — no remote, no network, no credentials. */
	error: z.string().max(512).nullable().default(null),
});
export type GitRemoteCheck = z.infer<typeof gitRemoteCheckSchema>;

/**
 * Caps for the two things a `File tree` view needs, which are NOT the diff's caps.
 *
 * ⚠ BYTES AND LINES BOTH, for the reason `DIFF_CAPS` records above: a line cap
 * alone lets one 50,000-character line through, and a minified bundle is exactly
 * that. A repository tree has no lines, so it is capped on entries.
 */
export const TREE_CAPS = {
	maxEntries: 5_000,
} as const;

export const BLOB_CAPS = {
	maxBytes: 256_000,
	maxLines: 4_000,
	maxLineChars: 500,
} as const;

/** One path in a repository as it stood at a commit. */
export const gitTreeEntrySchema = z.object({
	path: z.string().max(1024),
	/** Blob size in bytes, as `ls-tree --long` reports it. */
	size: z.number().int().nonnegative().default(0),
});
export type GitTreeEntry = z.infer<typeof gitTreeEntrySchema>;

export const gitTreeSchema = z.object({
	sha: z.string().min(7).max(40),
	entries: z.array(gitTreeEntrySchema).max(TREE_CAPS.maxEntries).default([]),
	/** Paths left out by the entry cap — a count, so the UI can say how many. */
	dropped: z.number().int().nonnegative().default(0),
	truncated: z.boolean().default(false),
	/** Set when the tree could not be read at all. */
	error: z.string().max(512).nullable().default(null),
});
export type GitTree = z.infer<typeof gitTreeSchema>;

/**
 * One file's contents at one commit.
 *
 * ⚠ `binary` IS AN ANSWER, NOT A FAILURE. A PNG has no lines to show and sending
 * its bytes to a browser that will render none of them is the payload this
 * contract keeps trimming. The UI says so instead.
 */
export const gitBlobSchema = z.object({
	sha: z.string().min(7).max(40),
	path: z.string().max(1024),
	lines: z.array(z.string().max(BLOB_CAPS.maxLineChars)).max(BLOB_CAPS.maxLines).default([]),
	binary: z.boolean().default(false),
	truncated: z.boolean().default(false),
	/** Size on disk, so "truncated" can say how much was left. */
	bytes: z.number().int().nonnegative().default(0),
	error: z.string().max(512).nullable().default(null),
});
export type GitBlob = z.infer<typeof gitBlobSchema>;

// ---------------------------------------------------------------------------
// The host's own files, under the agent user's home
// ---------------------------------------------------------------------------

/**
 * Caps for browsing a live directory, which are NOT the git tree's caps.
 *
 * ⚠ A DIRECTORY IS LISTED ONE AT A TIME, so the entry cap is far below
 * `TREE_CAPS`: that one bounds a whole repository at a commit, this one bounds a
 * single `node_modules` somebody happened to open. The file caps deliberately
 * match `BLOB_CAPS` — the same viewer renders both, and two numbers for "how much
 * of a file is too much" is one number that will eventually disagree with itself.
 */
export const FS_CAPS = {
	maxEntries: 1_000,
	maxBytes: BLOB_CAPS.maxBytes,
	maxLines: BLOB_CAPS.maxLines,
	maxLineChars: BLOB_CAPS.maxLineChars,
	/** Longest relative path accepted, matching every other path in this contract. */
	maxPathChars: 1024,
} as const;

/**
 * One entry of a directory.
 *
 * ⚠ `symlink` IS REPORTED, NOT RESOLVED. The agent browses through a handle that
 * cannot leave the home directory, so a link pointing outside it simply fails to
 * open — and a reader who was not told it was a link reads that refusal as a bug.
 * Saying so up front turns it into a fact about the file.
 */
export const fsEntrySchema = z.object({
	name: z.string().max(FS_CAPS.maxPathChars),
	dir: z.boolean().default(false),
	symlink: z.boolean().default(false),
	size: z.number().int().nonnegative().default(0),
	/** Unix seconds, for a column that says how fresh something is. */
	modified: z.number().int().nonnegative().default(0),
	/**
	 * The permission bits the kernel reports, as an octal number (`0o644`).
	 *
	 * ⚠ `0` MEANS "THE AGENT DID NOT SAY", NOT `---------`. Every object here
	 * strips unknown keys and defaults missing ones (`TC-PDPROTO-007`), which is
	 * what lets a new server keep talking to an agent that predates this field:
	 * that agent omits it and lands on this default. A column that rendered `0` as
	 * a real mode would state a permission nobody measured, so the screen says it
	 * does not know instead. `size` and `modified` already work this way.
	 *
	 * ⚠ IT IS REPORTED, NEVER ENFORCED. The kernel decides what the agent's
	 * account may read; this is the answer it already gave, carried to a screen.
	 * See the header of `agent/internal/fs/fs.go`.
	 */
	mode: z.number().int().nonnegative().max(0o7777).default(0),
});
export type FsEntry = z.infer<typeof fsEntrySchema>;

/**
 * One directory, as it is right now.
 *
 * ⚠ `path` IS RELATIVE TO THE HOME DIRECTORY, ALWAYS, AND SO IS EVERY REQUEST.
 * The agent opens its root once and resolves every name through that handle, so
 * `..`, an absolute path and a symlink out of the tree are all refused by
 * construction rather than by a check. Carrying an absolute path here would throw
 * that guarantee away — there would be nothing left for the handle to be relative
 * to, and the fence would become a string comparison somebody has to get right.
 */
export const fsDirSchema = z.object({
	/**
	 * Echoes the request's id.
	 *
	 * ⚠ CORRELATION CANNOT BE BY PATH HERE, AND THAT IS THE DIFFERENCE FROM A GIT
	 * TREE. A tree is immutable per sha, so any answer for a sha is the right one
	 * and a late duplicate is harmless. A directory is true for an instant: two
	 * reads of the same path a second apart are different answers, and matching on
	 * the path alone would let a stale one settle a newer request.
	 */
	requestId: z.guid(),
	path: z.string().max(FS_CAPS.maxPathChars),
	/**
	 * The absolute home directory this listing is relative to — for DISPLAY, and
	 * for reading a path a person pasted.
	 *
	 * ⚠ IT IS NOT AN ADDRESS AND NOTHING MAY SEND IT BACK in a file request. Requests stay relative
	 * (see the note above). The one use beyond display: the server joins it with a folder it made
	 * there itself, and gives the result as the working folder of a command on the same host (a
	 * workflow's `saved.path`), which has to be absolute. This is here because a path bar showing `Project/pdmux`
	 * cannot be compared with what `pwd` prints, and because pasting that output in
	 * has to land somewhere sensible. Empty means "not told" — an agent from before
	 * this field existed still answers, and the panel falls back to `~`. Empty and
	 * absent are deliberately the SAME answer, which is why this has a default
	 * rather than being optional: an agent with no home offers no `files`
	 * capability at all, so there is no third case to tell apart.
	 */
	home: z.string().max(FS_CAPS.maxPathChars).default(''),
	entries: z.array(fsEntrySchema).max(FS_CAPS.maxEntries).default([]),
	/** Entries left out by the cap — a count, so the UI can say how many. */
	dropped: z.number().int().nonnegative().default(0),
	truncated: z.boolean().default(false),
	/** Set when the directory could not be read at all — including a refusal. */
	error: z.string().max(512).nullable().default(null),
});
export type FsDir = z.infer<typeof fsDirSchema>;

/**
 * How much of a file one `fsChunk` carries, before base64.
 *
 * ⚠ THIS IS A TRANSFER SIZE, NOT A VIEWING CAP, so it is deliberately unrelated to
 * `FS_CAPS.maxBytes`. That one bounds what a person is shown at once; this one is
 * chosen against the wire: 1 MiB becomes ~1.4 MB of base64 in one frame, comfortably
 * under the agent's 4 MiB downstream limit and the server's default payload ceiling,
 * while keeping the number of round trips for a large file sane.
 */
export const FS_CHUNK_BYTES = 1_048_576;

/**
 * A slice of a file, addressed by BYTE OFFSET.
 *
 * ⚠ THE OFFSET IS WHY RESUME NEEDS NO EXTRA MACHINERY. A download that stops halfway
 * is resumed by asking for the next offset — there is no session, no handle held open
 * on the host, and nothing to clean up if the browser never comes back. It is also
 * what lets an HTTP `Range` request be served without reading what precedes it.
 */
export const fsChunkSchema = z.object({
	requestId: z.guid(),
	path: z.string().max(FS_CAPS.maxPathChars),
	/** Where this slice starts, in bytes from the beginning of the file. */
	offset: z.number().int().nonnegative().default(0),
	/** base64. Empty at or past the end, which is not an error. */
	data: z.string().max(2 * FS_CHUNK_BYTES).default(''),
	/** The whole file's size, so a caller can set `Content-Length` from the first slice. */
	size: z.number().int().nonnegative().default(0),
	/** Nothing follows this slice. */
	eof: z.boolean().default(false),
	error: z.string().max(512).nullable().default(null),
});
export type FsChunk = z.infer<typeof fsChunkSchema>;

/**
 * What a write did.
 *
 * ⚠ WRITING IS THE FIRST THING IN THIS CONTRACT THAT CHANGES A MACHINE ON PURPOSE
 * (`exec` aside), so the answer says what happened rather than merely that nothing
 * threw: how many bytes landed, and where the file now ends. A caller uploading in
 * slices checks that against what it sent instead of assuming.
 *
 * ⚠ AND IT CARRIES NO CONTENT, EVER — not the bytes, not a preview of them. The
 * MCP gateway states the same rule for command arguments ("the surface most likely
 * to carry a secret"), and a file being uploaded is that surface exactly.
 */
export const fsWroteSchema = z.object({
	requestId: z.guid(),
	path: z.string().max(FS_CAPS.maxPathChars),
	/** Bytes accepted in THIS request. */
	written: z.number().int().nonnegative().default(0),
	/** The file's size afterwards, so a caller can verify the whole upload. */
	size: z.number().int().nonnegative().default(0),
	error: z.string().max(512).nullable().default(null),
});
export type FsWrote = z.infer<typeof fsWroteSchema>;

/**
 * What a delete did.
 *
 * `removed` counts entries actually unlinked, so "nothing was there" and "one file
 * went" are different answers — a UI that says "deleted" for both teaches people to
 * distrust it.
 */
export const fsRemovedSchema = z.object({
	requestId: z.guid(),
	path: z.string().max(FS_CAPS.maxPathChars),
	removed: z.number().int().nonnegative().default(0),
	error: z.string().max(512).nullable().default(null),
});
export type FsRemoved = z.infer<typeof fsRemovedSchema>;

/** One file from the host's disk. Same shape as a git blob, for the same viewer. */
export const fsFileSchema = z.object({
	requestId: z.guid(),
	path: z.string().max(FS_CAPS.maxPathChars),
	lines: z.array(z.string().max(FS_CAPS.maxLineChars)).max(FS_CAPS.maxLines).default([]),
	binary: z.boolean().default(false),
	truncated: z.boolean().default(false),
	/** Size on disk, so "truncated" can say how much was left. */
	bytes: z.number().int().nonnegative().default(0),
	error: z.string().max(512).nullable().default(null),
});
export type FsFile = z.infer<typeof fsFileSchema>;

/**
 * Bounds for asking which printed paths are files (`fsResolve` / `fsResolved`).
 *
 * ⚠ SMALL ON PURPOSE. A terminal asks for the line under the pointer, not for a
 * screen: eight candidates is more than one line of output holds, and the agent
 * answers the whole request within `budgetMs` or answers `null` for what it did
 * not reach. A link that appears a moment late costs nothing; a host that stalls
 * a pointer for a second on a cold disk costs the person their trust in it.
 */
export const FS_RESOLVE_CAPS = {
	maxPaths: 8,
	/** A candidate as printed. Shorter than `FS_CAPS.maxPathChars`: nobody clicks a 1,000-character path. */
	maxPathChars: 512,
	maxSessionChars: 128,
	/** The agent's budget for one whole request, in milliseconds. */
	budgetMs: 250,
} as const;

/**
 * The first agent that answers `fsResolve`.
 *
 * ⚠ A VERSION, NOT A CAPABILITY, because `hello.capabilities` is closed (see the
 * frame). The `-0` admits every prerelease build of that version, for the reason
 * `MIN_SUPPORTED_AGENT` records.
 */
export const FS_RESOLVE_MIN_AGENT = '0.1.46-0';

/**
 * One printed path and what it is on this host.
 *
 * `file` is a path RELATIVE TO THE HOME, the same address `fsRead` takes, or
 * `null` for anything that is not a regular file the agent may open: missing, a
 * directory, outside the home, refused by the fence, unreadable, or a session the
 * agent does not know. ⚠ THESE ARE NOT TOLD APART, deliberately — telling them
 * apart would make this an existence oracle for paths outside the home.
 */
export const fsResolvedEntrySchema = z.object({
	path: z.string().max(FS_RESOLVE_CAPS.maxPathChars),
	file: z.string().max(FS_CAPS.maxPathChars).nullable().default(null),
	/**
	 * An ABSOLUTE path of a file under the system temporary folder, when `file` is `null` and the
	 * path is one the agent's own user owns there (`temp: true` in `fsRead` and `fsGet` opens it).
	 *
	 * ⚠ A SEPARATE FIELD, NOT A SECOND MEANING OF `file`, so that an older server, which drops a key
	 * it does not know, reads `file: null` and draws no link. A temp path with `file` set would reach
	 * an older server as an address `fsRead` cannot open. Absent (`null`) for everything else.
	 */
	temp: z.string().max(FS_CAPS.maxPathChars).nullable().default(null),
});
export type FsResolvedEntry = z.infer<typeof fsResolvedEntrySchema>;

/** The answer to one `fsResolve`: one entry per asked path, in the same order. */
export const fsResolvedSchema = z.object({
	requestId: z.guid(),
	entries: z.array(fsResolvedEntrySchema).max(FS_RESOLVE_CAPS.maxPaths).default([]),
});
export type FsResolved = z.infer<typeof fsResolvedSchema>;

export const repoSnapshotSchema = z.object({
	/** Stable identity of the checkout on that host. */
	path: z.string().max(1024),
	/** Display name — the checkout's directory, or a submodule's path. */
	name: z.string().max(512),
	ts: epochSeconds,
	head: gitHeadSchema.prefault({}),
	refs: z.array(gitRefSchema).max(2000).default([]),
	commits: z.array(gitCommitSchema).max(1000).default([]),
	uncommitted: gitUncommittedSchema.nullable().default(null),
	/** True when the window hid older history. */
	truncated: z.boolean().default(false),
	limit: z.number().int().positive().default(300),
	/** Commit details produced in THIS pass (bounded by the server's budget). */
	details: z.array(commitDetailSchema).max(500).default([]),
	/** Working-tree patch, rewritten every pass; null once the tree is clean. */
	workingDiff: workingDiffSchema.nullable().default(null),
	/** Commits in the window that still have no detail anywhere — the UI says so. */
	pending: z.number().int().nonnegative().default(0),
	/**
	 * The last remote check, or null when nobody has asked for one.
	 *
	 * Never filled by the periodic pass: it costs a network round trip per
	 * repository, so it happens when a person presses the button and not on a timer.
	 */
	remote: gitRemoteCheckSchema.nullable().default(null),
	/**
	 * A repository's whole file list at one commit, and one file's contents.
	 *
	 * ⚠ NEVER FILLED BY THE PERIODIC PASS, for the same reason `remote` is not:
	 * the tree of a large checkout is thousands of paths and a blob is arbitrary
	 * bytes, and neither is worth collecting for a commit nobody has opened. Both
	 * arrive only because somebody clicked.
	 */
	tree: gitTreeSchema.nullable().default(null),
	blob: gitBlobSchema.nullable().default(null),
	/**
	 * True when this frame answers a `commitDetail` request and carries ONLY
	 * `details`. Without it, replying to one click costs a full graph rebuild
	 * (refs + every row) that the server already has.
	 */
	partial: z.boolean().default(false),
	error: z.string().max(512).nullable().default(null),
	/**
	 * The repository's address as `host/path`, made on the host from the `origin`
	 * remote (else the only remote) with user, password, token, query and fragment
	 * dropped. Absent from an older agent and when there is none. The server checks
	 * the form again before it stores it, and a read key never sees it.
	 */
	origin: z.string().max(512).nullable().optional(),
});
export type RepoSnapshot = z.infer<typeof repoSnapshotSchema>;

// ---------------------------------------------------------------------------
// Terminal frames (WebSocket)
// ---------------------------------------------------------------------------

/**
 * What a session may be called.
 *
 * ⚠ NAMED, NOT INLINED, BECAUSE IT IS ALSO AN ARGUMENT LIST. A session name reaches
 * the agent and becomes argv for `tmux` — both as the target of the PTY it spawns and,
 * for the copy-mode control, as `-t <name>`. Anything that puts a name in front of that
 * binary has to narrow it the same way, and a second copy of the pattern is a second
 * copy that eventually disagrees with this one.
 */
export { SESSION_NAME_PATTERN, TERMINAL_CLIPBOARD_MAX, TERMINAL_MOUSE_MAX } from './terminal.js';

/**
 * What a terminal attaches to.
 *  - `session`: attach to (or create) a named multiplexer session — survives a
 *    dropped connection, which is why it is the default.
 *  - `shell`: a bare login shell — dies with the connection (the UI warns).
 */
export const terminalTargetSchema = z.object({
	kind: z.enum(['session', 'shell']).default('session'),
	backend: z.enum(['native', 'tmux']).optional(),
	sessionId: z.guid().optional(),
	tmuxId: z.string().regex(/^\$[0-9]{1,16}$/).optional(),
	intent: z.enum(['create', 'attach', 'ensure']).optional(),
	/** Session name for `kind: 'session'`; ignored for `shell`. */
	session: z.string().regex(SESSION_NAME_PATTERN).optional(),
	cols: z.number().int().positive().max(1000).default(80),
	rows: z.number().int().positive().max(500).default(24),
	/**
	 * A viewer no person sits at (a tool that types through a pane). It never becomes
	 * the session's size owner, by typing or by being the only viewer, and its resizes
	 * only change what it is sent. Older agents ignore it and treat it as any viewer.
	 */
	passive: z.boolean().optional(),
});
export type TerminalTarget = z.infer<typeof terminalTargetSchema>;

/** Browser -> server -> agent. */
export const terminalClientFrameSchema = z.discriminatedUnion('type', [
	z.object({ type: z.literal('viewport'), termId: z.string().min(1).max(64), x: z.number().int().nonnegative().max(1000), y: z.number().int().nonnegative().max(500), follow: z.boolean().default(false), history: z.number().int().min(-5000).max(5000).default(0) }),
	z.object({
		type: z.literal('session-control'), termId: z.string().min(1).max(64), action: z.enum(['history', 'terminate', 'rename']), sessionId: z.guid(), name: z.string().regex(SESSION_NAME_PATTERN).optional(),
		/**
		 * With `terminate`: only while nobody has typed in the session, else it goes on and the error is
		 * `SESSION_TYPED`. ⚠ An agent without `hello.terminal.endUntyped` ignores this and ends the session.
		 */
		untyped: z.literal(true).optional(),
	}),
	z.object({ type: z.literal('open'), termId: z.string().min(1).max(64), target: terminalTargetSchema }),
	z.object({ type: z.literal('input'), termId: z.string().min(1).max(64), data: z.string(), source: z.literal('wheel').optional() }),
	/**
	 * One mouse report in the older encoding (`ESC [ M` and three bytes), for a program that asked
	 * for the mouse without SGR (mode 1006). Each byte is a value plus 32, so from column 96 on it
	 * is no text and `input` cannot carry it.
	 *
	 * NUMBERS, NOT BYTES: the host writes the report, so the frame can be nothing but a mouse report.
	 *
	 * ⚠ ONLY FOR A PANE WHOSE `ready` SAID `mouse`. An older agent drops the frame, and an older server
	 * answers it with an `error` that names no pane.
	 */
	z.object({
		type: z.literal('mouse'),
		termId: z.string().min(1).max(64),
		/** The button with its modifier, motion and wheel bits, as the report carries it. */
		button: z.number().int().min(0).max(TERMINAL_MOUSE_MAX),
		/** Column and row in the viewer's terminal, from 1. */
		x: z.number().int().min(1).max(TERMINAL_MOUSE_MAX),
		y: z.number().int().min(1).max(TERMINAL_MOUSE_MAX),
	}),
	z.object({
		type: z.literal('resize'),
		termId: z.string().min(1).max(64),
		cols: z.number().int().positive().max(1000),
		rows: z.number().int().positive().max(500),
		/**
		 * Make this viewer the session's size owner ("fit to this screen"). Without it a
		 * resize only says how big this viewer is; it sizes the session only when this
		 * viewer already owns it. Older agents ignore the field and size the session to
		 * every resize, as before.
		 */
		take: z.boolean().optional(),
	}),
	z.object({ type: z.literal('close'), termId: z.string().min(1).max(64) }),
]);
export type TerminalClientFrame = z.infer<typeof terminalClientFrameSchema>;

/**
 * Why a terminal came back as a NEW shell under its saved identity.
 *
 * ⚠ ONLY `reboot` EXISTS, ON PURPOSE. A session is reopened only when the host
 * restarted (a native session recorded in an earlier boot, or a saved tmux session
 * whose server is gone). The programs that were running are not revived, and the
 * pane says so; a closed enum keeps a future reason from arriving unannounced.
 * The whole object is optional, so older servers strip it and older agents never
 * send it.
 */
const terminalRestoredSchema = z.object({ reason: z.enum(['reboot']) });
export type TerminalRestored = z.infer<typeof terminalRestoredSchema>;

/** Agent -> server -> browser. */
export const terminalServerFrameSchema = z.discriminatedUnion('type', [
	z.object({
		type: z.literal('ready'), termId: z.string(), pid: z.number().int().nullable().default(null), backend: z.enum(['native', 'tmux']).optional(), sessionId: z.guid().optional(), tmuxId: z.string().regex(/^\$[0-9]{1,16}$/).optional(), restored: terminalRestoredSchema.optional(),
		/**
		 * This pane takes `mouse` frames, at every hop up to its program. Absent from an older agent, for a
		 * session whose engine is older than its agent, for tmux, which asks its viewer for SGR itself, and
		 * from an older server, which strips it.
		 */
		mouse: z.boolean().optional(),
	}),
	z.object({ type: z.literal('screen'), termId: z.string(), data: z.string().max(65536), sequence: z.number().int().nonnegative(), cols: z.number().int().positive().max(1000), rows: z.number().int().positive().max(500), canvasCols: z.number().int().positive().max(1000), canvasRows: z.number().int().positive().max(500), x: z.number().int().nonnegative().max(1000), y: z.number().int().nonnegative().max(500), follow: z.boolean(), alternate: z.boolean().optional(), history: z.number().int().nonnegative().max(5000).optional() }),
	z.object({ type: z.literal('session-result'), termId: z.string(), lines: z.array(z.string()), screenOnly: z.boolean().default(false), error: z.string().max(512).default(''), name: z.string().regex(SESSION_NAME_PATTERN).optional() }),
	z.object({
		type: z.literal('output'), termId: z.string(), data: z.string(),
		/**
		 * Bytes the producer had to drop to stay under its buffer cap. A runaway
		 * command (a build log, `yes`) outruns any consumer; dropping is the only
		 * option left, and saying how much keeps the pane honest instead of
		 * silently corrupting the stream.
		 */
		dropped: z.number().int().nonnegative().default(0),
	}),
	/**
	 * The session's real size and whether this viewer owns it. Sent after `ready` and
	 * whenever either changes, by agents and session engines that keep one size owner
	 * per session; absent from older ones, which size the session as before.
	 */
	z.object({ type: z.literal('size'), termId: z.string(), cols: z.number().int().positive().max(1000), rows: z.number().int().positive().max(500), owner: z.boolean() }),
	/**
	 * Text a program copied with OSC 52. Sent once, to the one viewer a person has just
	 * used, by native sessions and plain shells; never for a tmux session.
	 * ⚠ It is a person's copied text: never log it, store it or put it in an audit record.
	 */
	z.object({ type: z.literal('clipboard'), termId: z.string(), text: z.string().min(1).max(TERMINAL_CLIPBOARD_MAX) }),
	z.object({ type: z.literal('exit'), termId: z.string(), code: z.number().int().nullable().default(null) }),
	z.object({ type: z.literal('error'), termId: z.string(), message: z.string().max(512) }),
]);
export type TerminalServerFrame = z.infer<typeof terminalServerFrameSchema>;

// ---------------------------------------------------------------------------
// Agent <-> server envelope
// ---------------------------------------------------------------------------

export const agentCapabilitySchema = z.enum([
	'metrics',
	'sessions',
	'terminal',
	'git',
	'usage',
	'services',
	/**
	 * Can run a single non-interactive command and report its exit code (`exec`
	 * frame). Absent from every agent built before it, which is exactly why the
	 * server must read this rather than assume — an old agent would silently
	 * ignore the frame and the caller would wait for an answer that never comes.
	 */
	'exec',
	/**
	 * Can list a directory and read a file under the agent user's home (`fsList` /
	 * `fsRead`). Read like `exec`, and for the same reason: an older agent ignores
	 * the frame, so the screen has to know not to offer the explorer rather than
	 * leaving somebody waiting on an answer that is not coming.
	 *
	 * ⚠ IT ALSO MEANS THE HOME EXISTS. The agent only announces this when `$HOME`
	 * resolved to a real directory — a service account with no home has nothing to
	 * browse, and that is a fact about the host rather than an error to report.
	 */
	'files',
	'files-transfer-v1',
]);
export type AgentCapability = z.infer<typeof agentCapabilitySchema>;

/**
 * Whether this host can be updated FROM the dashboard, and by what.
 *
 * A remote update ends with the agent replacing its own binary and exiting; something
 * else has to start it again. Under systemd (`Restart=always`) or launchd
 * (`KeepAlive`) that is free and needs no privileges. With no service manager — run
 * from a terminal, or installed with `--no-service` — exiting is a hole the agent
 * never climbs out of, so the server must know NOT to offer the button.
 *
 * WHY A NEW OBJECT AND NOT A `capabilities` MEMBER: `capabilities` is a zod enum, so a
 * newer agent sending a member an older server does not know fails the element, fails
 * the array, and fails the whole `hello` — that host would silently vanish from the
 * dashboard. An unknown *field* is stripped; an unknown *enum value* is fatal.
 */
export const agentUpdateAbilitySchema = z.object({
	canRestart: z.boolean().default(false),
	restartMode: z.enum(['systemd', 'launchd', 'none']).default('none'),
});
export type AgentUpdateAbility = z.infer<typeof agentUpdateAbilitySchema>;

export const agentConnectorAbilitySchema = z.object({
	/** This agent can install, verify, run, and report a Cloudflare tunnel connector. */
	cloudflared: z.boolean().default(false),
});
export type AgentConnectorAbility = z.infer<typeof agentConnectorAbilitySchema>;

/** Growable object: older servers strip it without rejecting the agent hello. */
export const agentTerminalAbilitySchema = z.object({
	nativeSessions: z.boolean().default(false),
	screenProtocol: z.number().int().nonnegative().default(0),
	renameSessions: z.boolean().optional(),
	/**
	 * Takes `dispatch` frames: automated input into a session that is still what the
	 * caller judged. Absent on every agent built before it, and `false` on a host whose
	 * owner turned it off locally, which the server must not override.
	 */
	dispatch: z.boolean().optional(),
	/**
	 * A `start` empties the shell's line before it types the CLI's command, and types nothing
	 * where it cannot be sure the line is empty (`NOT_SHELL`). Absent on an agent that types
	 * after whatever stands at the prompt: half a command there and the CLI's run as one.
	 */
	startClearsLine: z.boolean().optional(),
	/** Takes `untyped` on a `terminate`. Absent on an agent that would end the session all the same. */
	endUntyped: z.boolean().optional(),
});
export type AgentTerminalAbility = z.infer<typeof agentTerminalAbilitySchema>;

/**
 * What this agent can do with a command beyond `exec` itself. Growable, like `update`: the two
 * would fail the whole `hello` at an older server as members of `capabilities`.
 *
 * ⚠ THE SERVER READS THIS BEFORE IT ASKS. An agent built before it ignores `stream` and drops a
 * job frame without a word, so the caller would wait for an answer that never comes.
 */
export const agentCommandAbilitySchema = z.object({
	/** Takes `exec.stream` and answers with `execOutput` while the command runs. */
	execOutput: z.boolean().default(false),
	/** Takes `jobStart`, `jobStop` and `jobCheck`. False where a job's processes cannot be ended safely. */
	jobs: z.boolean().default(false),
});
export type AgentCommandAbility = z.infer<typeof agentCommandAbilitySchema>;

/** The most characters of one credential's value. Whoever stores it holds it to as many bytes. */
export const HOST_CREDENTIAL_VALUE_MAX = 16_384;
/** The most credentials one host has. */
export const HOST_CREDENTIALS_MAX = 16;

/**
 * Which kinds of `credentials` items this agent can keep.
 *
 * ⚠ THE SERVER READS THIS BEFORE IT SENDS ANY. An agent built before it drops the frame without
 * an answer, and a secret must not travel to where nobody looks after it. An object of its own, as
 * `commands` is: a new member of `capabilities` would fail the whole `hello` at an older server.
 */
export const agentCredentialAbilitySchema = z.object({
	/** Gives a value to new sessions and commands as an environment variable. */
	env: z.boolean().default(false),
	/** Writes a value to a file of its own. */
	file: z.boolean().default(false),
	/**
	 * What the host holds of the credentials it was given, before any list arrives on this connection.
	 * ⚠ EMPTY IS NOT ABSENT: empty holds nothing, absent cannot say. A server that does not know a
	 * `revision` here may be one restored from a backup, and has no list to send that it can trust.
	 */
	held: z.array(z.object({ id: z.guid(), revision: z.guid() })).max(2 * HOST_CREDENTIALS_MAX).optional(),
});
export type AgentCredentialAbility = z.infer<typeof agentCredentialAbilitySchema>;

const credentialItemFields = {
	id: z.guid(),
	/** Which value this is. Another value has another one; they have no order. */
	revision: z.guid(),
	/**
	 * ⚠ NEVER LOGGED, IN AN ARGUMENT, OR SENT BACK. And no pattern here: a validator that refuses a
	 * text for its pattern prints that text, and the agent logs why it refused a frame.
	 */
	value: z.string().max(HOST_CREDENTIAL_VALUE_MAX).optional(),
	/**
	 * The server has this credential and cannot read its value, so there is no `value`. The host keeps
	 * what it has: an item that was left out instead would be taken away.
	 */
	unreadable: z.boolean().optional(),
};

/**
 * Every credential the host is to have.
 *
 * ⚠ THE WHOLE LIST, NEVER A CHANGE TO IT. What the agent keeps and does not find here it takes away,
 * so a host that was away while something was revoked comes right with the next frame, and an empty
 * list takes away everything.
 *
 * `name` and `path` are held to a length only. The agent refuses the ones it does not take one by one
 * in its `credentialState`; a pattern here would drop the frame, and the others with it, unanswered.
 */
export const agentCredentialsSchema = z.object({
	/** Names this delivery; the answer carries it. */
	syncId: z.guid(),
	items: z.array(z.discriminatedUnion('kind', [
		z.object({ kind: z.literal('env'), ...credentialItemFields, name: z.string().min(1).max(64) }),
		z.object({
			kind: z.literal('file'),
			...credentialItemFields,
			/**
			 * Relative to the home of the agent's account. Without one the file is `name`, in the agent's
			 * state folder. An item with neither is refused in the answer, like a path that is not taken.
			 */
			path: z.string().min(1).max(1024).optional(),
			/** A plain file name. Not looked at where there is a `path`. */
			name: z.string().min(1).max(64).optional(),
			/** Whether a file that is there already, and is not pdmux's, may be written over. */
			replace: z.boolean(),
		}),
	])).max(HOST_CREDENTIALS_MAX),
});
export type AgentCredentials = z.infer<typeof agentCredentialsSchema>;

/**
 * What became of each credential: those of the `credentials` it answers, and those the agent took away
 * for it. Hence room for twice as many. ⚠ NEVER A VALUE, nor anything made from one.
 */
export const agentCredentialStateSchema = z.object({
	/** The `credentials.syncId` this answers. */
	syncId: z.guid(),
	items: z.array(z.object({
		id: z.guid(),
		revision: z.guid(),
		/** ⚠ AN OPEN STRING, like `code`: a word a later agent adds must not cost the other items. */
		state: z.string().min(1).max(32),
		/** Why, where it did not work (`CREDENTIAL_FILE_EXISTS`, …). */
		code: z.string().max(64).optional(),
	})).max(2 * HOST_CREDENTIALS_MAX),
});
export type AgentCredentialState = z.infer<typeof agentCredentialStateSchema>;

// ---------------------------------------------------------------- AI CLIs a host is to have (C6-11)

/** The most AI CLIs one list names. */
export const AI_CLIS_MAX = 16;
/** The most files of one CLI: one for each platform it is built for. */
export const AI_CLI_FILES_MAX = 16;
/** The most bytes of one file, packed or unpacked. */
export const AI_CLI_BYTES_MAX = 4 * 1024 * 1024 * 1024;

/** Whether this agent installs AI CLIs. ⚠ READ BEFORE ANY IS SENT, as `credentials` is: an agent from before it drops the frame. */
export const agentAiCliAbilitySchema = z.object({
	install: z.boolean().default(false),
});
export type AgentAiCliAbility = z.infer<typeof agentAiCliAbilitySchema>;

const aiCliProgramId = z.string().regex(/^[a-z][a-z0-9-]{0,31}$/);
/** ⚠ THREE NUMBERS AND NOTHING ELSE: it becomes a part of an address and the name of a folder. */
const aiCliVersion = z.string().regex(/^(0|[1-9][0-9]{0,5})\.(0|[1-9][0-9]{0,5})\.(0|[1-9][0-9]{0,5})$/);

/**
 * Every AI CLI the host is to have from pdmux, each in exactly one version.
 *
 * ⚠ THE WHOLE LIST, NEVER A CHANGE TO IT, as `credentials` is: what pdmux put on the host and is not in it goes.
 *
 * ⚠ THE AGENT TRUSTS ITS OWN TABLE, NOT THIS FRAME, for where a file may come from and which variables a launcher
 * may set. An address or a name it does not know is refused in its answer, and the other items still arrive.
 */
export const agentAiClisSchema = z.object({
	/** Names this delivery; every answer to it carries it. */
	syncId: z.guid(),
	items: z.array(z.object({
		/** An agent profile's id (`claude`, …). */
		programId: aiCliProgramId,
		version: aiCliVersion,
		/** Names this version with exactly these files. Revisions have no order. */
		revision: z.guid(),
		/** Keep what is there and fetch nothing: an earlier try failed and it is not time for the next. */
		hold: z.boolean().optional(),
		/** The name a person types, and the launcher's. */
		command: z.string().regex(/^[a-z][a-z0-9-]{0,31}$/),
		/** `none`: the file is the program. `tar.gz`: an archive that holds it. Open, for a later way. */
		unpack: z.string().min(1).max(32),
		/** The program below the unpacked folder; the name to give the file itself for `none`. */
		entry: z.string().min(1).max(255),
		/** The program is a script for Node.js of at least this major version, which has to be there already. */
		node: z.number().int().positive().max(1000).optional(),
		launcher: z.object({
			/** Arguments before the caller's own. */
			args: z.array(z.string().min(1).max(256)).max(16),
			/**
			 * Variables for the program. `value` is always set. `file` is the content of a file of pdmux's own whose
			 * path the variable gets, unless the variable is set already. One of the two.
			 */
			env: z.array(z.object({
				name: z.string().min(1).max(64),
				value: z.string().max(256).optional(),
				file: z.string().max(4096).optional(),
			})).max(16),
		}),
		files: z.array(z.object({
			/** `linux-x64`, `linux-x64-musl`, `linux-x64-baseline` (a processor without AVX2), `darwin-arm64`, … */
			platform: z.string().min(1).max(32),
			url: z.string().min(1).max(512),
			/** ⚠ WHAT DECIDES, over the file as it was fetched. */
			digest: z.string().regex(/^(sha256:[0-9a-f]{64}|sha512:[0-9a-f]{128})$/),
			/** Bytes to fetch; more is refused. */
			size: z.number().int().positive().max(AI_CLI_BYTES_MAX),
			/** The most it takes unpacked; more is refused. */
			unpackedSize: z.number().int().positive().max(AI_CLI_BYTES_MAX),
		})).max(AI_CLI_FILES_MAX),
	})).max(AI_CLIS_MAX),
});
export type AgentAiClis = z.infer<typeof agentAiClisSchema>;

/**
 * How each AI CLI of an `aiClis` stands, and each that is still being taken away for it. Said once at once and again at
 * every change, always whole: one of the list, or one to take away, that is not named is not there.
 */
export const agentAiCliStateSchema = z.object({
	/** The `aiClis.syncId` this answers. */
	syncId: z.guid(),
	items: z.array(z.object({
		programId: aiCliProgramId,
		/** The one of the list; of one that is taken away, the one it was installed as. */
		revision: z.guid(),
		/** `installed`, `downloading`, `waiting`, `failed`, `removing`. ⚠ AN OPEN STRING, like `code`. */
		state: z.string().min(1).max(32),
		/** The version a session started now would use: an earlier one while a new one is not there. Absent: none. */
		version: z.string().max(64).optional(),
		code: z.string().max(64).optional(),
		/** Processes that still run a version which waits to be removed. */
		inUse: z.number().int().nonnegative().max(1_000_000).optional(),
	})).max(2 * AI_CLIS_MAX),
});
export type AgentAiCliState = z.infer<typeof agentAiCliStateSchema>;

export const agentHelloSchema = z.object({
	/** Linux os-release ID only, when known. Never used for OS compatibility checks. */
	distributionId: z.string().regex(/^[a-z0-9._-]{1,64}$/).optional(),
	protocolVersion: z.number().int().positive(),
	/**
	 * ⚠ FREE-FORM ON PURPOSE — do not tighten this to a SemVer pattern. This is
	 * validated on the frame an ALREADY-INSTALLED agent sends: a host reporting
	 * `0.1.0-dev+g1a2b3c` would fail `safeParse`, never reach `applyHello`, and
	 * disappear from the dashboard — and the fix for such a host is the update button
	 * on the screen it just vanished from. Strictness belongs in the reader
	 * (`parseSemver` → null → `unknown`), where being wrong costs a grey badge.
	 */
	agentVersion: z.string().max(32),
	hostname: z.string().max(255),
	/**
	 * Where this host can be reached, ANSWERED BY THE HOST ITSELF.
	 *
	 * ⚠ THE SERVER CANNOT WORK THIS OUT, which is why it is asked for here. What a
	 * server observes is the far end of the socket, and the agent dials OUT: measured
	 * on this deployment, one agent arrives as `127.0.0.1` (it is the same machine) and
	 * another as a container-bridge address belonging to the reverse proxy. Neither is a
	 * way back to the machine. The agent, standing on the host, can simply ask its own
	 * kernel which source address reaches the server — and that is an address on the
	 * route between them.
	 *
	 * EMPTY IS A REAL ANSWER, and the default keeps it that way for every agent built
	 * before this field existed. A `hello` that fails validation never reaches the
	 * registry and the host disappears from the dashboard, so a new key is only ever
	 * added with a default — the same reason `update` has one.
	 */
	address: z.string().max(255).default(''),
	os: z.string().max(64),
	arch: z.string().max(32),
	capabilities: z.array(agentCapabilitySchema).default([]),
	/** Absent from every agent built before remote update — the default says "no". */
	update: agentUpdateAbilitySchema.prefault({}),
	/** A growable object, not a closed capability enum, so old servers ignore it safely. */
	connectors: agentConnectorAbilitySchema.prefault({ cloudflared: false }),
	terminal: agentTerminalAbilitySchema.prefault({}),
	/** Absent from every agent built before live output and jobs: the default says it has neither. */
	commands: agentCommandAbilitySchema.prefault({}),
	/** Absent from every agent built before host credentials: it can keep none. */
	credentials: agentCredentialAbilitySchema.optional(),
	/** Absent from every agent built before AI CLI installs: it installs none. */
	aiClis: agentAiCliAbilitySchema.optional(),
	/** Supports the two-step, opt-in conversation hook. Older agents omit this field. */
	conversation: z.boolean().optional(),
	/**
	 * This host's current boot identity (Linux `boot_id`, macOS
	 * `kern.bootsessionuuid`). Absent from older agents and from platforms without
	 * one; a change between two hellos means the host restarted.
	 */
	bootId: z.string().regex(/^[A-Za-z0-9-]{8,64}$/).optional(),
	/**
	 * The AI CLIs installed on this host, when the agent has already looked. The look
	 * runs a login shell and each CLI's `--version`, so the first `hello` after a start
	 * usually goes without it and a heartbeat brings it (see `aiProgramsSchema`).
	 */
	aiPrograms: aiProgramsSchema.optional(),
});
export type AgentHello = z.infer<typeof agentHelloSchema>;

/**
 * Progress AND outcome of a remote update, in one type.
 *
 * WHO SENDS WHICH: `done` comes from the NEW binary once it has completed its own
 * handshake, and `rolledBack` from the OLD one after it restored itself. Every
 * outcome is therefore reported by an agent that is connected — the server never has
 * to infer failure from a silence, which is the reading that turns a slow host into a
 * false alarm.
 */
export const updateStatusSchema = z.object({
	/** Echoes `agentUpdate.commandId`, so a retry is recognisable as the same job. */
	commandId: z.guid(),
	phase: z.enum([
		'accepted',
		'downloading',
		'verifying',
		'swapping',
		'restarting',
		'done',
		'failed',
		'rolledBack',
	]),
	progressPct: percent.nullable().default(null),
	/** What is running RIGHT NOW — authoritative, because the stored row can be stale. */
	currentVersion: z.string().max(32),
	targetVersion: z.string().max(32).nullable().default(null),
	/** Stable reason code (`SHA_MISMATCH`, `NOT_NEWER`, …) so a UI can group failures. */
	code: z.string().max(64).nullable().default(null),
	message: z.string().max(512).default(''),
	/**
	 * Sent with `accepted`, and the reason the confirmation dialog can talk in numbers:
	 * a restart terminates plain shells and their children, while multiplexer sessions
	 * survive and re-attach.
	 */
	shellPanes: z.number().int().nonnegative().default(0),
	sessionPanes: z.number().int().nonnegative().default(0),
});
export type UpdateStatus = z.infer<typeof updateStatusSchema>;

/**
 * How much of one command's output travels back. 64 KiB each way.
 *
 * ⚠ NOT `sys.DefaultMaxOutput`. The agent caps a command at 32 MiB, which is the
 * right number for something it consumes locally and the wrong one for something
 * it puts on a websocket and a caller pastes into a model's context. Truncation is
 * therefore deliberate here, and `truncated` says it happened rather than leaving a
 * reader to wonder whether the build really stopped mid-line.
 */
export const EXEC_OUTPUT_MAX = 64_000;

/** The most characters of standard input one `exec` writes to its command. */
export const EXEC_STDIN_MAX = 64_000;

/**
 * Why a command of a workflow runs, as the server says it in `execContextSchema.cause`:
 *
 * - `first`: nothing ran for this step before.
 * - `retry`: an attempt before ran, and the step runs again by itself: it failed, was stopped half way
 *   at its time limit, or had one of several questions answered. Also when the attempts since then
 *   never reached the host.
 * - `lost`: a command was sent and no answer came, so it may have run, in part or whole. Said of every
 *   attempt after it until one answers that it is not finished yet, or a person runs the step again;
 *   and where the server cannot tell how an attempt before ended.
 * - `not-sent`: no attempt before has run: each time its host was away, had no place for it, or never
 *   had the command.
 * - `manual`: a person ran the step again, or continued an ended run in which it had begun.
 * - `pending`: the command said that it is not finished yet and is called again to look.
 *
 * ⚠ ONLY `first` AND `not-sent` SAY THAT NOTHING HAS RUN. A script that must not do its work twice
 * looks for what it did before on every other word, on `retry` too.
 */
export const EXEC_CAUSES = ['first', 'retry', 'lost', 'not-sent', 'manual', 'pending'] as const;
export type ExecCause = (typeof EXEC_CAUSES)[number];

/**
 * Which workflow run a command belongs to, and which attempt of its step it is. The agent gives
 * it to the command as `PDMUX_RUN_ID`, `PDMUX_WORKFLOW_ID`, `PDMUX_NODE_ID`, `PDMUX_ATTEMPT` and
 * `PDMUX_ATTEMPT_CAUSE`, and removes those five names from what the command would inherit
 * whether or not there is a context.
 *
 * ⚠ FIVE FIXED NAMES, NOT AN ENVIRONMENT. A frame that carried names of its own could set the
 * loader's or the shell's variables for a command its author never saw.
 *
 * ⚠ A LABEL, NOT A PROOF. Anything on the host can set the same variables; a script that has to
 * know asks the server. An agent older than 0.1.51 ignores this and runs the command as before,
 * and one older than `attempt` and `cause` ignores those two.
 */
export const execContextSchema = z.object({
	runId: z.guid(),
	workflowId: z.guid(),
	nodeId: z.string().min(1).max(64),
	/** Which attempt of the step this is, from 1. Absent from a server older than the field. */
	attempt: z.number().int().min(1).max(1_000_000).optional(),
	/**
	 * Why this attempt runs: one of `EXEC_CAUSES`, or a word of a later server.
	 *
	 * ⚠ A WORD, NOT AN ENUM. An agent drops a frame it cannot validate without an answer, so a
	 * closed list would have kept every installed agent from running a command with a cause
	 * added later. The agent hands the word on as it is.
	 */
	cause: z.string().regex(/^[a-z][a-z0-9-]{0,31}$/).optional(),
});
export type ExecContext = z.infer<typeof execContextSchema>;

/**
 * Run one command on the host and report how it went.
 *
 * WHY THIS EXISTS RATHER THAN DRIVING A TERMINAL: a PTY session hands back a
 * stream with the shell's prompt, its echo and ANSI in it, and — the part that
 * actually matters — NO EXIT CODE. A caller cannot tell a build that failed from
 * one that printed the word "error", which is precisely the judgement an automated
 * caller has to make. This frame trades interactivity for an answer.
 *
 * ⚠ `command` AND `args` ARE SEPARATE, AND THERE IS NO SHELL. A single string
 * would have to be handed to `sh -c`, and then every caller is one unquoted
 * variable away from running something else. The agent execs the binary directly
 * (`sys.Run` already takes file + args), so shell metacharacters are literal
 * arguments and nothing else.
 */
export const agentExecSchema = z.object({
	/** The server's id for this run; `execResult` echoes it. */
	commandId: z.guid(),
	/** Binary name or absolute path. Resolved on the host, not here. */
	command: z.string().min(1).max(256),
	args: z.array(z.string().max(4096)).max(64).default([]),
	/** Absent means the agent's own working directory. */
	cwd: z.string().max(1024).nullable().default(null),
	/** Bounded on both ends: unbounded is how one call holds a slot forever. */
	timeoutMs: z.number().int().min(1_000).max(600_000).default(30_000),
	/**
	 * Text written to the command's standard input, which is then closed. Absent means no
	 * standard input, as before. ⚠ NEVER LOGGED: it can carry a prompt.
	 */
	stdin: z.string().max(EXEC_STDIN_MAX).optional(),
	/** The run and the step this command is for (`execContextSchema`). Absent for a command no workflow runs. */
	context: execContextSchema.optional(),
	/**
	 * `true` asks for the command's output while it runs (`execOutputSchema`). Sent only to an
	 * agent whose `hello.commands.execOutput` is true. It changes nothing about `execResult`.
	 */
	stream: z.boolean().optional(),
});
export type AgentExec = z.infer<typeof agentExecSchema>;

/**
 * The outcome of one `exec`.
 *
 * `exitCode` is `-1` when the process was killed or never started, which is the
 * convention `sys.Run` already uses — carried through rather than translated, so
 * the two sides cannot drift. `timedOut` distinguishes "we stopped it" from "it
 * failed", and `code` carries a stable reason when the agent refused before
 * running at all (`COMMAND_NOT_FOUND`).
 */
export const execResultSchema = z.object({
	commandId: z.guid(),
	exitCode: z.number().int(),
	stdout: z.string().max(EXEC_OUTPUT_MAX).default(''),
	stderr: z.string().max(EXEC_OUTPUT_MAX).default(''),
	/** Either stream hit `EXEC_OUTPUT_MAX` and was cut. */
	truncated: z.boolean().default(false),
	timedOut: z.boolean().default(false),
	code: z.string().max(64).nullable().default(null),
	message: z.string().max(512).default(''),
});
export type ExecResult = z.infer<typeof execResultSchema>;

/**
 * What a running command printed since the last of these frames, for one that was asked for
 * with `stream: true`.
 *
 * ⚠ TO LOOK AT, NOT TO DECIDE BY. Text can be missing (`stdoutCut`, `stderrCut`), a frame can be
 * lost with its connection, and none comes after the command's result. The result is the record.
 */
export const execOutputSchema = z.object({
	/** The `exec.commandId`, or the `jobStart` job id. */
	commandId: z.guid(),
	/**
	 * 0, 1, 2 … for one command. 0 begins again: after its agent restarted, a job's frames start
	 * over with the newest output the agent still has, so what came before is replaced, not added to.
	 */
	seq: z.number().int().nonnegative(),
	stdout: z.string().max(EXEC_OUTPUT_MAX).default(''),
	stderr: z.string().max(EXEC_OUTPUT_MAX).default(''),
	/** Text of that stream from before this frame's was dropped. */
	stdoutCut: z.boolean().default(false),
	stderrCut: z.boolean().default(false),
});
export type ExecOutput = z.infer<typeof execOutputSchema>;

/** The longest a job may run: 4 hours. An `exec` stops at 10 minutes. */
export const JOB_TIMEOUT_MAX_MS = 14_400_000;

/** The most job ids one `jobCheck` asks about. */
export const JOB_CHECK_MAX = 64;

/**
 * Start a command that outlives the connection and the agent: a job.
 *
 * WHY NOT A LONGER `exec`: an `exec` is the agent's child and its answer lives in the agent's
 * memory, so an agent that restarts (every update does) takes the command or its result with it.
 * A job runs apart from the agent, which finds it again and reports it.
 *
 * ⚠ THE SERVER NAMES THE JOB, AND A NAME STARTS ONE JOB. The same `jobId` again starts nothing
 * and is answered with the state of the job that has it, so a server that lost the answer to a
 * start asks again without running the command twice.
 *
 * `command`, `args`, `cwd`, `stdin`, `context` and `stream` mean what they mean in `exec`.
 */
export const agentJobStartSchema = z.object({
	jobId: z.guid(),
	command: z.string().min(1).max(256),
	args: z.array(z.string().max(4096)).max(64).default([]),
	cwd: z.string().max(1024).nullable().default(null),
	/** No default: how long something may run with nobody connected is the caller's to say. */
	timeoutMs: z.number().int().min(1_000).max(JOB_TIMEOUT_MAX_MS),
	/** ⚠ NEVER LOGGED, IN AN ARGUMENT, OR KEPT IN A FILE: it can carry a prompt. */
	stdin: z.string().max(EXEC_STDIN_MAX).optional(),
	context: execContextSchema.optional(),
	stream: z.boolean().optional(),
});
export type AgentJobStart = z.infer<typeof agentJobStartSchema>;

/**
 * - `running`: it runs.
 * - `exited`: it ended by itself, or at its time limit (`timedOut`). `exitCode` is the verdict.
 * - `stopped`: it ended because a `jobStop` asked.
 * - `lost`: it ran, and how it ended cannot be known (the host restarted, or what watched it was
 *   killed). ⚠ NOT A FAILURE OF THE COMMAND: it may have finished its work.
 * - `unknown`: this host has no such job. With a `code`, a `jobStart` that started nothing.
 */
export const JOB_STATES = ['running', 'exited', 'stopped', 'lost', 'unknown'] as const;
export type JobState = (typeof JOB_STATES)[number];

/**
 * Where one job is. Sent when it starts and when it ends, and to answer each `jobStart`,
 * `jobStop` and id of a `jobCheck`. An agent that comes back sends it for every job that runs
 * and every end it could not send before.
 *
 * ⚠ ONE STATE CAN ARRIVE MORE THAN ONCE, so the reader goes by `jobId` and never counts frames.
 */
export const agentJobStateSchema = z.object({
	jobId: z.guid(),
	state: z.enum(JOB_STATES),
	/** `-1` when a signal ended it, as in `execResult`. Null while it runs, and when it is not known. */
	exitCode: z.number().int().nullable().default(null),
	startedAt: epochSeconds.nullable().default(null),
	endedAt: epochSeconds.nullable().default(null),
	/** Its own time limit ended it. */
	timedOut: z.boolean().default(false),
	/** Empty while it runs: its output travels as `execOutput`. Then the start and the end of each stream. */
	stdout: z.string().max(EXEC_OUTPUT_MAX).default(''),
	stderr: z.string().max(EXEC_OUTPUT_MAX).default(''),
	/** Either stream was longer than what is here. */
	truncated: z.boolean().default(false),
	/**
	 * Why something was refused or could not be confirmed (`JOB_LIMIT`, `COMMAND_NOT_FOUND`,
	 * `JOB_STOP_UNCONFIRMED`); null otherwise. ⚠ AN OPEN STRING, like `dispatchResult.code`.
	 */
	code: z.string().max(64).nullable().default(null),
	message: z.string().max(512).default(''),
});
export type AgentJobState = z.infer<typeof agentJobStateSchema>;

/**
 * The most text one `dispatch` sends, in UTF-8 bytes: a terminal holds 4096 bytes of
 * unread input, less the two paste markers. The schema bounds characters; the agent
 * counts the bytes.
 */
export const DISPATCH_TEXT_MAX = 4084;

/**
 * A model or effort a CLI is started with. It becomes one word of a command line, so
 * it may hold nothing a shell would read as anything else.
 */
export const LAUNCH_VALUE_PATTERN = /^[A-Za-z0-9._:/@-]+$/;

/**
 * Put work into a session, or read its screen.
 *
 * ⚠ THE ONE PLACE PDMUX TYPES INTO A TERMINAL ITSELF. Everything else forwards a
 * person's keys. So the agent writes only while the session is still what it judged:
 * the same foreground process, no new typing by a person, an AI CLI waiting for a
 * prompt (`send`) or an empty shell (`start`). Otherwise it answers with a `code`
 * and writes nothing.
 *
 * - `send` pastes `text` into an AI CLI and, with `submit`, presses Enter.
 * - `start` starts `program` in an empty shell with the model, effort and permission
 *   mode given, and waits until it is ready for a prompt. `planBypass` starts it in plan
 *   mode with bypass on offer: approving the plan can switch the session to bypass. `auto`
 *   starts it in the CLI's own auto mode, where the CLI judges each action itself. With
 *   `acceptBypassWarning`, in `bypass` or `planBypass`, the agent accepts the CLI's own
 *   first-time warning about that mode when the profile's `bypassWarning` matches the
 *   screen whole; anything else it asks answers `START_WAITING`. With `acceptFolderTrust`,
 *   in the same modes, it also accepts the CLI's question about trusting the folder it
 *   starts in (the profile's `folderTrust`), only when the folder the question names is the
 *   `cwd` this start named, is not the home folder or a folder above it, and holds nothing the
 *   CLI loads in it, above it or below it. An agent older than 0.1.48 ignores both fields and
 *   answers `START_WAITING` at the first of those questions. With `judgeStartQuestions` (a dry
 *   run) it judges both questions the same way and presses nothing.
 * - `screen` returns the session's screen as plain text.
 * - `keys` answers an AI CLI that is `waiting`: it presses `keys` in order, then types
 *   `text` (pasted where the CLI takes a paste) and, with `submit`, presses Enter. It
 *   answers once the state or the question changed, or at `timeoutMs`. Codes: `ok`,
 *   `NOT_WAITING`, `KEYS_NO_EFFECT`, and the guard codes `send` has.
 * - `interrupt` stops an AI CLI's turn: `idle` answers `ok` and writes nothing; `busy`
 *   or `waiting` presses the profile's interrupt key (`escape` unless the profile says
 *   otherwise) and answers once the CLI is idle, or `INTERRUPT_NO_EFFECT` at `timeoutMs`.
 *   With `busyOnly`, `waiting` answers `NOT_READY` and no key is pressed, and from agent
 *   0.1.52 a question the CLI's hook reported from a second before the last look before the key
 *   up to the look that saw the CLI idle again answers `QUESTION_REFUSED` instead of `ok`: the
 *   key went in and refused it. Its message
 *   ends with the tool the hook named, in parentheses, when it named one. Codes: `ok`,
 *   `INTERRUPT_NO_EFFECT`, `QUESTION_REFUSED`, `NOT_READY`, and the guard codes `send` has.
 *
 * `program`, when given, names the AI profile the foreground program must match for
 * `send`, `keys` and `interrupt`.
 *
 * A native session is named by `sessionId`, a tmux session by `tmuxId` (`$3`), and both, where
 * the server knows it, by `sessionCreatedAt`: a name can change under a running workflow, the id
 * cannot, and after a restart of the tmux server or the machine it can name another session.
 */
export const agentDispatchSchema = z.object({
	/** The server's id for this request; `dispatchResult` echoes it. */
	commandId: z.guid(),
	backend: z.enum(['native', 'tmux']),
	sessionId: z.guid().optional(),
	tmuxId: z.string().regex(/^\$[0-9]{1,16}$/).optional(),
	/**
	 * When the server last saw the session created (`muxSession.createdAt`). The agent compares it
	 * with what tmux or the session engine says at every look, and in tmux again before every key
	 * and text, and with another time, or none it can read, it types nothing and answers
	 * `SESSION_MAY_BE_ANOTHER`: the id names another session now. A session that changes after the
	 * dispatch typed into it answers `SESSION_NOT_FOUND`. Absent, nothing is compared; ignored by an
	 * agent that predates the field.
	 */
	sessionCreatedAt: epochSeconds.optional(),
	/** On start, name the CLI to launch with terminal-local hooks. On input, require the same CLI. */
	expectedProfile: z.string().regex(/^[a-z][a-z0-9-]{0,31}$/).optional(),
	expectedCliId: muxConversationSchema.shape.id.optional(),
	action: z.enum(['send', 'start', 'screen', 'keys', 'interrupt']),
	text: z.string().max(DISPATCH_TEXT_MAX).default(''),
	submit: z.boolean().default(true),
	/** An AI profile id, such as `claude`. */
	program: z.string().regex(/^[a-z][a-z0-9-]{0,31}$/).optional(),
	model: z.string().max(128).regex(LAUNCH_VALUE_PATTERN).optional(),
	effort: z.string().max(32).regex(LAUNCH_VALUE_PATTERN).optional(),
	/**
	 * `default` starts the CLI with its flag for the mode that asks (bare where it has none);
	 * `cli` (agent 0.1.52) starts it with no permission flag, so the CLI's own settings and the
	 * account's decide. An older agent is sent `default` in its place, which it starts bare.
	 */
	permissionMode: z.enum(['default', 'acceptEdits', 'plan', 'bypass', 'planBypass', 'auto', 'cli']).default('default'),
	/** `keys`: the keys to press, in order, before `text`. */
	keys: z.array(z.enum(DISPATCH_KEYS)).max(32).default([]),
	/**
	 * `keys` only: the `id` of the ask this answer is for. The agent refuses `ASK_CHANGED` and
	 * presses nothing when the ask open on the session is another one (or none). An agent that
	 * predates the field ignores it.
	 */
	askId: z.string().min(1).max(64).optional(),
	/**
	 * `keys` only, with `askId` and no `keys`: an answer the agent presses by itself after reading
	 * the dialog's rows by their words (the profile's `answers`), and only when it recognises every
	 * row it needs and the cursor is on the first row; otherwise it refuses and presses nothing.
	 * `allow` presses the row that allows this one time; `refuse` presses Escape and, once the
	 * input box is idle and empty, sends `text` as one prompt behind a fixed lead; `choose` presses
	 * the row whose words are `label`; `own` opens the question's own-words row and submits `text`;
	 * `approve` presses the plan row of the kind `approve` names; `revise` opens the plan's
	 * send-back row and submits `text`.
	 *
	 * `resultFile`, with `allow` only: the result file the server itself told the CLI to write for
	 * this step and attempt, as `~/<path>` from the home folder. The agent then allows a `Write`
	 * whose path, after the home folder and every link are resolved, is exactly that file, with no
	 * link below the home folder on the way and a file that does not exist yet or has one hard link,
	 * although a part of it begins with a dot or it is outside the CLI's folder. Every other path
	 * keeps the agent's rules. An agent that predates the field ignores it and refuses such a write.
	 */
	answer: z
		.object({
			act: z.enum(['allow', 'refuse', 'choose', 'own', 'approve', 'revise']),
			label: z.string().min(1).max(256).optional(),
			approve: z.enum(['manual', 'auto', 'acceptEdits', 'bypass']).optional(),
			resultFile: z.string().min(3).max(1024).startsWith('~/').optional(),
		})
		.optional(),
	/** Where `start` runs the program; absent keeps the shell's directory. */
	cwd: z.string().min(1).max(1024).optional(),
	timeoutMs: z.number().int().min(1_000).max(300_000).default(60_000),
	/**
	 * `start`: the caller holds the consent to accept the CLI's first-time warning about a
	 * mode that asks before nothing. The server sets it only for a workflow whose owner
	 * allowed that mode (`allowBypass`).
	 */
	acceptBypassWarning: z.boolean().default(false),
	/**
	 * `start`: the caller holds the consent to accept the CLI's question about trusting the
	 * folder it starts in (`cwd`), under the same condition as `acceptBypassWarning`.
	 */
	acceptFolderTrust: z.boolean().default(false),
	/**
	 * `start`: before typing the command line, note the state of the folder the CLI starts in
	 * (in the agent's state folder, keyed by `commandId`), for a later check's `scope: 'run'`
	 * rules. The server sets it only for a workflow's start, never in a dry run. An agent that
	 * predates the field ignores it and notes nothing.
	 */
	noteFolder: z.boolean().default(false),
	/**
	 * `start`, in a dry run: judge each start question whose answer would stay on the host (the
	 * folder-trust question and the bypass warning) exactly as a start with both consents would,
	 * report what that start would do (`folderTrustFolder`, `folderTrustDeclares`,
	 * `folderTrustWhy`, `bypassWarningWouldAccept`), and press nothing: the start answers
	 * `START_WAITING` at the first such question and leaves it for a person. The accept fields
	 * are not sent beside it. An agent before 0.1.49 ignores it, and judges nothing.
	 */
	judgeStartQuestions: z.boolean().default(false),
	/**
	 * `interrupt`: press the key only on a turn under way. A CLI that asks something answers
	 * `NOT_READY` and gets no key, because the key would refuse what it asks. An agent before
	 * 0.1.51 ignores the field and presses the key on a question too.
	 */
	busyOnly: z.boolean().default(false),
	/**
	 * `send` only, with `text` and `submit`: give the text to the AI CLI by its own means, as the
	 * words of the person who wrote it, and press no key. The server sets it only for what a
	 * person wrote in a conversation, never for a note or a workflow, and only where the session
	 * said `takesPrompts`. The agent hands the text over once per `commandId` and answers
	 * `INLET_LATER` when the CLI takes nothing now (a turn under way, a question open, a turn the
	 * person stopped) and `INLET_GONE` when the way in is no longer there: with both, nothing was
	 * handed over and the server may send it again. `INLET_UNSURE` says that the text was handed
	 * over and the CLI did not say what became of it: it is never sent again. A draft in the
	 * input box is left as it is. An agent that predates the field ignores it and types.
	 */
	inlet: z.boolean().optional(),
});
export type AgentDispatch = z.infer<typeof agentDispatchSchema>;

/**
 * The outcome of one `dispatch`. `code` is `ok` or why nothing (or not everything)
 * was done, such as `SEND_INPUT_CHANGED` or `NOT_READY`. ⚠ AN OPEN STRING: a reason a
 * newer agent adds must reach an older server as a value it can show, not as a frame
 * it rejects. `activity` is the session as the agent saw it last.
 */
/** The most bytes a reported folder may hold (`dispatchResult.folderTrustFolder`). */
const FOLDER_TRUST_FOLDER_BYTES = 1024;

/** A control or format character: one that is not drawn, or that changes how text around it is drawn. */
const CONTROL_OR_FORMAT_CHAR = /[\p{Cc}\p{Cf}]/u;

/** How many bytes `text` takes in UTF-8, counted by code point (no encoder needed). */
function byteLengthOf(text: string): number {
	let bytes = 0;
	for (const char of text) {
		const point = char.codePointAt(0) ?? 0;
		bytes += point < 0x80 ? 1 : point < 0x800 ? 2 : point < 0x10000 ? 3 : 4;
	}
	return bytes;
}

/**
 * Why a start left the folder-trust question to a person when the declares words alone do not
 * say it (`dispatchResult.folderTrustWhy`): `home`, the folder is the home folder or a folder
 * above it, which a start never answers for; `below`, what it found (`folderTrustDeclares`) is
 * in a folder below this one, not in it or above it; `shared`, another user could change the
 * folder or a folder below it (it is not the agent user's, or every user, or a group other than
 * that user's own primary group, may write in it); `unlooked`, the look below the folder
 * reached its bound, could not read a folder or who may change it, or met a link to a folder
 * it does not follow.
 */
export const FOLDER_TRUST_WHY = ['home', 'below', 'shared', 'unlooked'] as const;
export type FolderTrustWhy = (typeof FOLDER_TRUST_WHY)[number];

export const dispatchResultSchema = z.object({
	commandId: z.guid(),
	code: z.string().min(1).max(64),
	message: z.string().max(512).default(''),
	activity: muxActivitySchema.optional(),
	/** `screen`: the rows, as plain text. */
	lines: z.array(z.string().max(2048)).max(500).default([]),
	/**
	 * `start`: the agent pressed accept on the CLI's bypass warning, whatever came after (a
	 * second question still answers `START_WAITING`).
	 */
	bypassWarningAccepted: z.boolean().default(false),
	/**
	 * `start`: the agent pressed accept on the CLI's folder-trust question, whatever came after.
	 */
	folderTrustAccepted: z.boolean().default(false),
	/**
	 * `start`, beside `folderTrustAccepted: false`: why a start did not answer the folder-trust
	 * question, as words from `FOLDER_TRUST_DECLARES`: what the question named
	 * (`folderTrust.declares`) and what the agent found in the folder and its parents (`settings`
	 * for a `.claude/settings.json` or `.claude/settings.local.json`, `mcp` for a `.mcp.json`).
	 * The start answers `START_WAITING`. Empty when it declared nothing, when there was no such
	 * question, when the start had no consent to answer it, and from an agent before 0.1.49. Open
	 * strings on the wire, so a word a newer agent adds does not reject the frame; the server
	 * keeps the known ones.
	 */
	folderTrustDeclares: z.array(z.string().min(1).max(32)).max(8).default([]),
	/**
	 * `start`: the folder the agent judged for the folder-trust question, as it resolved it
	 * (absolute, every symbolic link resolved): the folder it pressed accept for, or the one it
	 * left to a person. What a record says was trusted is this, never the step's `cwd`. Absent
	 * when there was no such question or no consent to answer it, when the folder could not be
	 * resolved or does not fit here, and from an agent before 0.1.49.
	 */
	folderTrustFolder: z
		.string()
		.min(1)
		.max(FOLDER_TRUST_FOLDER_BYTES)
		.regex(/^\/[^\x00-\x1f\x7f-\x9f]*$/)
		.refine((folder) => byteLengthOf(folder) <= FOLDER_TRUST_FOLDER_BYTES && !CONTROL_OR_FORMAT_CHAR.test(folder), {
			message: 'A trusted folder is at most 1024 bytes and holds no control or format character',
		})
		.optional(),
	/**
	 * `start`, beside `folderTrustAccepted: false`: why the agent left the folder-trust question
	 * to a person when `folderTrustDeclares` alone does not say it, one of `FOLDER_TRUST_WHY`.
	 * `below` goes with the declares words when what it found was only in a folder below this
	 * one. A word the server does not know reads as no cause; it is never shown.
	 */
	folderTrustWhy: z.string().regex(/^[a-z][a-z-]{0,31}$/).optional(),
	/**
	 * `start` with `judgeStartQuestions`: the CLI showed its bypass warning and a start with the
	 * consent would have accepted it here. Nothing was pressed. Absent otherwise.
	 */
	bypassWarningWouldAccept: z.boolean().optional(),
});
export type DispatchResult = z.infer<typeof dispatchResultSchema>;

/**
 * The questions a program in one of this host's sessions asks the server through the
 * agent's local endpoint (`pdmux-agent claim …`), and the answers.
 *
 * ⚠ THE SESSION IS THE AGENT'S FINDING, NEVER THE CALLER'S WORD. The agent reads the
 * calling process from its socket and walks up its parents to the session that runs it
 * (a tmux pane of the agent's tmux server, or a native session's shell); a caller outside
 * every session is refused before anything is sent. The server then acts as that session
 * on the host whose connection carried the frame. Processes of one user are not a
 * security boundary: this stops a session from acting as another by mistake.
 *
 * ⚠ ONE PAIR FOR EVERY OPERATION. `op` names what is asked and selects the one payload
 * key of the same name (`claimSet`, `claimCheck`, `claimRelease`, `grantCheck` today); the answer
 * echoes `op` and carries the result under the same key. A later operation adds a key
 * here, not a frame. `op` is an open string for that reason: a server that knows this
 * frame but not the operation answers `LOCAL_OP_UNSUPPORTED` instead of refusing the
 * whole frame, and a server older than the frame answers nothing, which the agent reads
 * as "not supported" when its wait ends.
 */
export const LOCAL_OP_PATTERN = /^[a-z][A-Za-z0-9]{0,31}$/;

/** The session a local request comes from: a native session by `sessionId`, tmux by `tmuxId` (`$3`). */
export const localSessionSchema = z.object({
	backend: z.enum(['native', 'tmux']),
	sessionId: z.guid().optional(),
	tmuxId: z.string().regex(/^\$[0-9]{1,16}$/).optional(),
});
export type LocalSession = z.infer<typeof localSessionSchema>;

/**
 * Bounds of a claim on the wire. The server applies the claim rules themselves
 * (`CLAIM_LIMITS` in `@pdmux/core`); these only keep a frame small.
 */
const localRepo = z.string().min(1).max(200);
const localPattern = z.string().min(1).max(300);
const localStage = z.string().min(1).max(32);
/** An issue key: 200 characters, counted in code points as zod and the server both count them. */
const localIssue = z.string().max(200);

/** `claimSet`: say what this session is working on in a repository, or update it. */
export const localClaimSetSchema = z.object({
	repo: localRepo,
	issue: localIssue.optional(),
	branch: z.string().max(200).optional(),
	paths: z.array(localPattern).max(50).default([]),
	/** `plan`, `implement`, `review` or `merge`; the server decides. */
	stage: localStage,
	ttlSec: z.number().int().min(60).max(604_800).optional(),
});
export type LocalClaimSet = z.infer<typeof localClaimSetSchema>;

/** `claimCheck`: which claims would these paths overlap? Writes nothing. */
export const localClaimCheckSchema = z.object({
	repo: localRepo,
	paths: z.array(localPattern).max(50).default([]),
});
export type LocalClaimCheck = z.infer<typeof localClaimCheckSchema>;

/** `claimRelease`: end this session's claim on a repository. */
export const localClaimReleaseSchema = z.object({
	repo: localRepo,
});
export type LocalClaimRelease = z.infer<typeof localClaimReleaseSchema>;

/**
 * A lease grant's name: a permission a person's approval attached to the lease a workflow run
 * holds on a session (`deploy`, `push-main`). At most `LEASE_GRANTS_MAX` on one lease.
 */
export const LEASE_GRANT_PATTERN = /^[a-z][a-z0-9-]{0,31}$/;
export const LEASE_GRANTS_MAX = 8;

/** `grantCheck`: does this session's lease hold this grant now? Writes nothing. */
export const localGrantCheckSchema = z.object({
	grant: z.string().regex(LEASE_GRANT_PATTERN),
});
export type LocalGrantCheck = z.infer<typeof localGrantCheckSchema>;

/**
 * Session notes: short text a session, a run, a person or pdmux leaves for a session,
 * read with `pdmux-agent note list`. ⚠ NEVER TERMINAL INPUT AND NEVER AN INSTRUCTION:
 * a note is untrusted text for the program that reads it, and carries no permission.
 * The server applies the note rules (`NOTE_LIMITS` in `@pdmux/core`: code points,
 * lines, live notes, rate); these bounds only keep a frame small. `text` may be
 * twice as long as the server allows, counted in code points as zod and the JSON schema do.
 */
export const LOCAL_NOTES_MAX = 20;
const localNoteText = z.string().min(1).max(2000);

/** `noteList`: this session's live notes, oldest first. `limit: 0` is the count alone, with no note. */
export const localNoteListSchema = z.object({
	unreadOnly: z.boolean().optional(),
	limit: z.number().int().min(0).max(LOCAL_NOTES_MAX).optional(),
});
export type LocalNoteList = z.infer<typeof localNoteListSchema>;

/** `noteAck`: mark these notes of this session read. */
export const localNoteAckSchema = z.object({
	ids: z.array(z.guid()).min(1).max(LOCAL_NOTES_MAX),
});
export type LocalNoteAck = z.infer<typeof localNoteAckSchema>;

/**
 * Who a note is for: a session (`backend` with `sessionId` or `tmuxId`, on the asking
 * session's host unless `hostId` names another host of the same organisation), the session
 * that holds `claimId`, or the session that sent `noteId`, a note the asking session received
 * (a reply). One object rather than a union, so the Go mirror needs no branch table; the
 * server refuses a target that is more than one of the three, or none.
 */
export const localNoteTargetSchema = z.object({
	backend: z.enum(['native', 'tmux']).optional(),
	sessionId: z.guid().optional(),
	tmuxId: z.string().regex(/^\$[0-9]{1,16}$/).optional(),
	hostId: z.guid().optional(),
	claimId: z.guid().optional(),
	noteId: z.guid().optional(),
});
export type LocalNoteTarget = z.infer<typeof localNoteTargetSchema>;

/** `noteSend`: leave a note for another session, as this session. */
export const localNoteSendSchema = z.object({
	to: localNoteTargetSchema,
	text: localNoteText,
});
export type LocalNoteSend = z.infer<typeof localNoteSendSchema>;

/** The sessions one `noteTargets` answer lists; `more` counts the rest. */
export const LOCAL_NOTE_TARGETS_MAX = 50;

/**
 * `noteTargets`: which sessions can this one leave a note for? Writes nothing. Both filters are
 * whole names, as the dashboard shows them; neither asks for all.
 */
export const localNoteTargetsSchema = z.object({
	name: z.string().min(1).max(255).optional(),
	hostLabel: z.string().min(1).max(255).optional(),
});
export type LocalNoteTargets = z.infer<typeof localNoteTargetsSchema>;

/** The notes one `noteSent` asks about by id, and the most one answer lists. */
export const LOCAL_NOTES_SENT_MAX = 20;

/**
 * `noteSent`: what became of the notes this session sent? Newest first, or the ones `ids` names.
 * ⚠ ONLY ITS OWN: an id of a note somebody else sent is left out of the answer, as an unknown one is.
 */
export const localNoteSentSchema = z.object({
	ids: z.array(z.guid()).min(1).max(LOCAL_NOTES_SENT_MAX).optional(),
});
export type LocalNoteSent = z.infer<typeof localNoteSentSchema>;

/** A hook identifies its turn before it sends any text. The server issues the id on consent. */
export const localConversationSchema = z.object({
	provider: z.enum(['claude', 'codex', 'opencode']),
	conversationId: muxConversationSchema.shape.id.optional(),
	createdAt: z.number().int().positive().optional(),
	eventId: z.string().min(1).max(128).refine((value) => value.length <= 128),
	role: z.enum(['user', 'assistant']),
	id: z.guid().optional(),
	text: z.string().min(1).max(65536).refine((value) => value.length <= 65536).optional(),
});
export type LocalConversation = z.infer<typeof localConversationSchema>;

export const localConversationResultSchema = z.object({ id: z.guid() });
export type LocalConversationResult = z.infer<typeof localConversationResultSchema>;

/** Agent -> server: one question from a session, answered by one `localResult`. */
export const agentLocalRequestSchema = z.object({
	/** The agent's id for this request; `localResult` echoes it. */
	requestId: z.guid(),
	op: z.string().regex(LOCAL_OP_PATTERN),
	session: localSessionSchema,
	claimSet: localClaimSetSchema.optional(),
	claimCheck: localClaimCheckSchema.optional(),
	claimRelease: localClaimReleaseSchema.optional(),
	grantCheck: localGrantCheckSchema.optional(),
	noteList: localNoteListSchema.optional(),
	noteAck: localNoteAckSchema.optional(),
	noteSend: localNoteSendSchema.optional(),
	noteTargets: localNoteTargetsSchema.optional(),
	noteSent: localNoteSentSchema.optional(),
	conversation: localConversationSchema.optional(),
}).refine(({ op, conversation }) => {
	if (op === 'conversationProbe') return conversation !== undefined && conversation.id === undefined && conversation.text === undefined;
	if (op === 'conversationAppend') return conversation?.id !== undefined && conversation.text !== undefined;
	return conversation === undefined;
});
export type AgentLocalRequest = z.infer<typeof agentLocalRequestSchema>;

/** A claim as a session's own answer carries it. */
export const localClaimSchema = z.object({
	id: z.guid(),
	repo: localRepo,
	issue: localIssue.nullable(),
	branch: z.string().max(200).nullable(),
	paths: z.array(localPattern).max(50),
	stage: localStage,
	revision: z.number().int().nonnegative(),
	/** ISO-8601. */
	expiresAt: z.string().max(40),
});
export type LocalClaim = z.infer<typeof localClaimSchema>;

/** Two patterns that can name the same file: `mine` is the asking session's, `theirs` the other claim's. */
export const localClaimPairSchema = z.object({
	mine: localPattern,
	theirs: localPattern,
});
export type LocalClaimPair = z.infer<typeof localClaimPairSchema>;

/** Another session's claim that overlaps. */
export const localClaimOverlapSchema = z.object({
	claimId: z.guid(),
	issue: localIssue.nullable(),
	branch: z.string().max(200).nullable(),
	stage: localStage,
	/** The owning session's name, or a workflow run's. */
	owner: z.string().max(255),
	/** The owning session's host; null for a run, or a host this scope no longer has. */
	hostLabel: z.string().max(255).nullable(),
	pairs: z.array(localClaimPairSchema).max(5),
	/** More pairs overlap than `pairs` lists. */
	truncated: z.boolean().default(false),
});
export type LocalClaimOverlap = z.infer<typeof localClaimOverlapSchema>;

/** The overlaps one answer lists; `moreOverlaps` counts the rest. */
export const LOCAL_OVERLAPS_MAX = 100;

export const localClaimSetResultSchema = z.object({
	claim: localClaimSchema,
	overlaps: z.array(localClaimOverlapSchema).max(LOCAL_OVERLAPS_MAX).default([]),
	moreOverlaps: z.number().int().nonnegative().default(0),
	/** A new claim, as opposed to setting an existing one again. */
	created: z.boolean().default(false),
	/** The issue, branch, paths or stage changed, or the claim is new. */
	changed: z.boolean().default(false),
});
export type LocalClaimSetResult = z.infer<typeof localClaimSetResultSchema>;

export const localClaimCheckResultSchema = z.object({
	overlaps: z.array(localClaimOverlapSchema).max(LOCAL_OVERLAPS_MAX).default([]),
	moreOverlaps: z.number().int().nonnegative().default(0),
});
export type LocalClaimCheckResult = z.infer<typeof localClaimCheckResultSchema>;

export const localClaimReleaseResultSchema = z.object({
	claim: localClaimSchema,
});
export type LocalClaimReleaseResult = z.infer<typeof localClaimReleaseResultSchema>;

/** `held` is the answer at the moment of asking; the agent keeps nothing. */
export const localGrantCheckResultSchema = z.object({
	held: z.boolean(),
});
export type LocalGrantCheckResult = z.infer<typeof localGrantCheckResultSchema>;

/** One note as its session reads it. The sender's kind and name are the server's, never the sender's word. */
export const localNoteSchema = z.object({
	id: z.guid(),
	/** `kind` is `session`, `run`, `person` or `pdmux`; an open string, like `code`. */
	from: z.object({ kind: z.string().min(1).max(16), name: z.string().max(255) }),
	/** `text`, or `overlap` for the note pdmux leaves when two claims start to overlap. */
	kind: z.string().min(1).max(16),
	text: localNoteText,
	/** ISO-8601. */
	createdAt: z.string().max(40),
});
export type LocalNote =z.infer<typeof localNoteSchema>;

export const localNoteListResultSchema = z.object({
	notes: z.array(localNoteSchema).max(LOCAL_NOTES_MAX).default([]),
	/** Unread live notes of the session, listed or not. */
	unread: z.number().int().nonnegative(),
	/** Notes the filter matched that `notes` leaves out. */
	more: z.number().int().nonnegative().default(0),
	/**
	 * ISO-8601: when the newest unread note arrived. Absent with none unread, and from a server before
	 * 0.27.0. ⚠ WHAT THE HOOK COMPARES: a count goes 1, 0, 1 between two events and looks unchanged.
	 */
	newestAt: z.string().max(40).optional(),
	/**
	 * Whether notes may start a turn in this session now, by the rule of pdmux's own wakes. With
	 * nothing unread: the session's switches, the organization's and its pause. With unread notes:
	 * whether one of them may wake it (not pdmux's own overlap note, and by the organization's
	 * default none from before it held) while no run holds the session. False and absent (a server
	 * before 0.32.0) both mean that nothing but the person starts a turn there.
	 */
	mayWake: z.boolean().optional(),
});
export type LocalNoteListResult = z.infer<typeof localNoteListResultSchema>;

export const localNoteAckResultSchema = z.object({
	/** Notes this answer marked; one already read, gone or not this session's is not counted. */
	marked: z.number().int().nonnegative(),
});
export type LocalNoteAckResult = z.infer<typeof localNoteAckResultSchema>;

/**
 * The session a note went to, as the server saw it when it took the note. ⚠ A SNAPSHOT for the
 * sender's eyes, not a promise: the session can start or end a turn a moment later.
 */
export const localNoteReceiverSchema = z.object({
	name: z.string().max(255),
	hostLabel: z.string().max(255),
	/** The program's activity state (`idle`, `busy`, `waiting`, …); absent when nothing reports one. An open string. */
	state: z.string().max(16).optional(),
	/** Its host's agent was connected. */
	connected: z.boolean(),
	/** The program there is told that notes wait without being asked; false: it finds out only by looking. */
	told: z.boolean(),
	/**
	 * A person lets pdmux wake this session for notes like this one (`docs/SESSION-NOTES.md` §9):
	 * once it rests, pdmux asks it to read them, within the limits there. ⚠ ABSENT MEANS UNKNOWN,
	 * as from a server that predates the field, and is not the same as `false`.
	 */
	wakes: z.boolean().optional(),
});
export type LocalNoteReceiver = z.infer<typeof localNoteReceiverSchema>;

export const localNoteSendResultSchema = z.object({
	id: z.guid(),
	/** Absent from a server before 0.27.0. */
	receiver: localNoteReceiverSchema.optional(),
});
export type LocalNoteSendResult = z.infer<typeof localNoteSendResultSchema>;

/** One session a note can be left for: `session` and `hostId` are what `noteSend.to` takes. */
export const localNoteTargetEntrySchema = z.object({
	/** ⚠ NOT AN ADDRESS: two sessions can have one name, on one host or on two. */
	name: z.string().max(255),
	hostLabel: z.string().max(255),
	hostId: z.guid(),
	session: localSessionSchema,
	/** The asking session itself. */
	self: z.boolean().default(false),
});
export type LocalNoteTargetEntry = z.infer<typeof localNoteTargetEntrySchema>;

/**
 * ⚠ AN EMPTY LIST IS AN ANSWER, NOT A SILENCE. `targets` is required, so "no such session" is
 * `ok` with `[]`; a server that does not know the question says `LOCAL_OP_UNSUPPORTED`.
 */
export const localNoteTargetsResultSchema = z.object({
	targets: z.array(localNoteTargetEntrySchema).max(LOCAL_NOTE_TARGETS_MAX),
	/** Sessions the filter matched that `targets` leaves out. */
	more: z.number().int().nonnegative().default(0),
});
export type LocalNoteTargetsResult = z.infer<typeof localNoteTargetsResultSchema>;

/** What became of one note this session sent. */
export const localNoteFateSchema = z.object({
	id: z.guid(),
	toName: z.string().max(255),
	toHost: z.string().max(255),
	/** ISO-8601. */
	createdAt: z.string().max(40),
	/**
	 * `waiting`, `read` (the session read it), `marked` (a person marked it read), `ended` (the
	 * session ended first), `expired` (its time ran out) or `replaced` (newer notes took its place).
	 * An open string: a reader that does not know one says it as it is.
	 */
	fate: z.string().min(1).max(16),
	/** When that happened, ISO-8601; absent while it waits. */
	at: z.string().max(40).optional(),
	/**
	 * While the note waits: pdmux's last try to wake its session did not succeed. Absent when it did,
	 * when there was none, when the server could not read it, and from an older server.
	 */
	wakeFailed: z
		.object({
			/** ISO-8601. */
			at: z.string().max(40),
			/** The dispatch's code. An open string. */
			code: z.string().min(1).max(64),
			/** Whether the sentence may stand in the session's input box, typed and not submitted. */
			typed: z.boolean(),
		})
		.optional(),
});
export type LocalNoteFate = z.infer<typeof localNoteFateSchema>;

/** ⚠ `notes` IS REQUIRED: "you sent none" is `ok` with `[]`, as for `noteTargets`. */
export const localNoteSentResultSchema = z.object({
	notes: z.array(localNoteFateSchema).max(LOCAL_NOTES_SENT_MAX),
	/** Sent notes that `notes` leaves out. */
	more: z.number().int().nonnegative().default(0),
});
export type LocalNoteSentResult = z.infer<typeof localNoteSentResultSchema>;

/**
 * Server -> agent: the answer to one `local` request. `code` is `ok`, or why not: a
 * claims code such as `CLAIM_LIMIT_REACHED`, `LOCAL_OP_UNSUPPORTED`, `LOCAL_REQUEST_INVALID`
 * or `LOCAL_RATE_LIMITED`. ⚠ AN OPEN STRING, like `dispatchResult.code`. Only an `ok`
 * answer carries the payload of its `op`.
 */
export const agentLocalResultSchema = z.object({
	requestId: z.guid(),
	op: z.string().regex(LOCAL_OP_PATTERN),
	code: z.string().min(1).max(64),
	message: z.string().max(512).default(''),
	claimSet: localClaimSetResultSchema.optional(),
	claimCheck: localClaimCheckResultSchema.optional(),
	claimRelease: localClaimReleaseResultSchema.optional(),
	grantCheck: localGrantCheckResultSchema.optional(),
	noteList: localNoteListResultSchema.optional(),
	noteAck: localNoteAckResultSchema.optional(),
	noteSend: localNoteSendResultSchema.optional(),
	noteTargets: localNoteTargetsResultSchema.optional(),
	noteSent: localNoteSentResultSchema.optional(),
	conversation: localConversationResultSchema.optional(),
});
export type AgentLocalResult = z.infer<typeof agentLocalResultSchema>;

/**
 * The bounds of a session check and of the record it reads.
 *
 * The host's agent keeps, per session, a record of the coding CLI's tool calls that the
 * CLI's own hooks report (`pdmux-agent hook claude`): time, tool name, the command line of a
 * shell call or the path of a file edit, and how the call ended. `calls` and `hours` bound
 * that record; `command` is how much of a command line it keeps, in characters.
 *
 * Of any other tool's input it keeps the top-level fields that are text, a number or true or
 * false: `inputFields` of them, each up to `inputValue` characters, and `command` characters in
 * one call together. A field past that, one that holds a list or an object, and one that holds a
 * file's content is kept by name only. `inputs` bounds the conditions of one rule.
 */
export const SESSION_CHECK_LIMITS = { rules: 16, pattern: 200, calls: 500, hours: 24, command: 2000, ahead: 10_000, inputs: 4, inputFields: 16, inputValue: 500 } as const;

/**
 * The reasons a check's verdict gives, one per rule. ⚠ CODES AND COUNTS ONLY: a verdict
 * never carries a command, a path, a branch name or any output, so nothing a session did
 * leaves the host but these words.
 *
 * - `ran`: `ran` (enough calls succeeded), `not-run`, `failed` (matching calls ran and failed),
 *   `not-after-change` (they succeeded, but not after the last file change).
 * - `didNot`: `not-called`, `called`.
 * - `git`: `branch-matches`, `branch-differs`, `detached`, `clean`, `dirty`, `ahead-in-range`,
 *   `ahead-out-of-range`, `base-unknown`, `remote-branch-present`, `remote-branch-absent`,
 *   `remote-unreachable`, `not-a-repository`, `no-folder`, `git-failed`.
 * - The record could not answer (`SESSION_CHECK_NO_RECORD`): `no-hook`, `unsupported-cli`,
 *   `prompt-not-recorded`, `record-unreadable`, `input-not-recorded` (a call of the tool is in the
 *   record without the whole value an `input` condition reads, so it may or may not match).
 * - Any rule: `rule-invalid`, `pattern-invalid`, `time-limit`.
 */
export const SESSION_CHECK_REASONS = [
	'ran', 'not-run', 'failed', 'not-after-change',
	'not-called', 'called',
	'branch-matches', 'branch-differs', 'detached', 'clean', 'dirty', 'ahead-in-range', 'ahead-out-of-range', 'base-unknown',
	'remote-branch-present', 'remote-branch-absent', 'remote-unreachable', 'not-a-repository', 'no-folder', 'git-failed',
	'no-hook', 'unsupported-cli', 'prompt-not-recorded', 'record-unreadable', 'input-not-recorded',
	'rule-invalid', 'pattern-invalid', 'time-limit',
	// A clean rule whose scope is run: what the run changed since its note of the folder.
	'run-clean', 'run-uncommitted', 'run-unpushed', 'run-no-upstream', 'run-start-unknown', 'run-start-partial',
] as const;
export type SessionCheckReason = (typeof SESSION_CHECK_REASONS)[number];

/**
 * The reasons that say the host could not answer, rather than that the session did something
 * wrong: no record of tool calls, or no note of the folder from the run's start (or one that
 * did not cover every changed file).
 */
export const SESSION_CHECK_NO_RECORD: readonly SessionCheckReason[] = ['no-hook', 'unsupported-cli', 'prompt-not-recorded', 'record-unreadable', 'input-not-recorded', 'run-start-unknown', 'run-start-partial'];

/** A git ref a rule names: a branch or a base. It cannot start like an option. */
export const CHECK_REF_PATTERN = /^[A-Za-z0-9_][A-Za-z0-9._/-]{0,199}$/;
/** A configured remote's name, never a URL or a path. */
export const CHECK_REMOTE_PATTERN = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,63}$/;
/** A tool's name as the CLI reports it (`Bash`, `Edit`, `mcp__server__tool`). */
export const CHECK_TOOL_PATTERN = /^[A-Za-z][A-Za-z0-9_.:-]{0,63}$/;
/** A top-level field of a tool's input (`skill`, `file_path`). */
export const CHECK_INPUT_FIELD_PATTERN = /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/;

/**
 * One condition on a tool call's input: the field's value, as text, matches `pattern` (RE2).
 * A number or true or false is compared as it is written; a field the call did not have does
 * not match.
 */
export const sessionCheckInputSchema = z.object({
	field: z.string().regex(CHECK_INPUT_FIELD_PATTERN),
	pattern: z.string().min(1).max(SESSION_CHECK_LIMITS.pattern),
});
export type SessionCheckInput = z.infer<typeof sessionCheckInputSchema>;

/**
 * One rule of a check. Flat, with `kind` saying which fields it reads:
 *
 * - `ran`: a call of `tool` (for `Bash`, its command matching `command`, a regular expression)
 *   succeeded at least `atLeast` times since the prompt, and with `afterLastChange`, after the
 *   last file change (a `Write`, `Edit`, `MultiEdit` or `NotebookEdit` call).
 * - `didNot`: no call of `tool` (matching `command`) since the prompt, however it ended.
 * - Both, for a tool other than `Bash`: only calls whose input meets every condition of `input`
 *   count. ⚠ AN AGENT THAT PREDATES `input` IGNORES IT and counts any call of the tool, so the
 *   server never sends it one.
 * - `git`: measured by the agent in the session's working folder with read-only git: `test`
 *   `branch` (the branch matches `pattern`), `clean` (with `scope: 'run'`, only what changed
 *   since the run started its CLI), `ahead` (commits ahead of `base`, between `min` and `max`),
 *   `remoteBranch` (`remote` has `branch`, or not with `exists: false`).
 */
export const sessionCheckRuleSchema = z.object({
	id: z.string().regex(/^[a-z][a-z0-9_-]{0,31}$/),
	kind: z.enum(['ran', 'didNot', 'git']),
	tool: z.string().regex(CHECK_TOOL_PATTERN).optional(),
	command: z.string().min(1).max(SESSION_CHECK_LIMITS.pattern).optional(),
	input: z.array(sessionCheckInputSchema).min(1).max(SESSION_CHECK_LIMITS.inputs).optional(),
	atLeast: z.number().int().min(1).max(SESSION_CHECK_LIMITS.calls).optional(),
	afterLastChange: z.boolean().optional(),
	test: z.enum(['branch', 'clean', 'ahead', 'remoteBranch']).optional(),
	pattern: z.string().min(1).max(SESSION_CHECK_LIMITS.pattern).optional(),
	base: z.string().regex(CHECK_REF_PATTERN).optional(),
	min: z.number().int().min(0).max(SESSION_CHECK_LIMITS.ahead).optional(),
	max: z.number().int().min(0).max(SESSION_CHECK_LIMITS.ahead).optional(),
	remote: z.string().regex(CHECK_REMOTE_PATTERN).optional(),
	branch: z.string().regex(CHECK_REF_PATTERN).optional(),
	exists: z.boolean().optional(),
	/**
	 * `clean` only: `run` looks at what changed since the run started its CLI (the note named by
	 * the check's `startNote`), and passes when each such file is as it was then, or committed on
	 * the upstream branch. Absent is `folder`: every file of the folder, as before. An agent that
	 * predates the field ignores it and answers for the whole folder.
	 */
	scope: z.enum(['folder', 'run']).optional(),
});
export type SessionCheckRule = z.infer<typeof sessionCheckRuleSchema>;

/**
 * Check what a session did, on its host. The agent reads its record of the session's tool
 * calls from the dispatch `since` on (the prompt the agent wrote into the session with that
 * `commandId`), measures git itself, and answers one verdict per rule.
 *
 * ⚠ EVIDENCE, NOT A BOUNDARY. The record is fed by the CLI's hook, and a session can run the
 * hook command itself; `ran` and `didNot` catch the mistakes of a session that means well.
 */
export const sessionCheckSchema = z.object({
	/** The server's id for this request; `sessionCheckResult` echoes it. */
	commandId: z.guid(),
	backend: z.enum(['native', 'tmux']),
	sessionId: z.guid().optional(),
	tmuxId: z.string().regex(/^\$[0-9]{1,16}$/).optional(),
	/** The dispatch whose prompt the `ran` and `didNot` rules count from. */
	since: z.guid().optional(),
	/**
	 * The `start` dispatch (sent with `noteFolder`) whose note of the folder the `scope: 'run'`
	 * rules compare with. Absent, those rules answer that they cannot tell.
	 */
	startNote: z.guid().optional(),
	rules: z.array(sessionCheckRuleSchema).min(1).max(SESSION_CHECK_LIMITS.rules),
	timeoutMs: z.number().int().min(1_000).max(120_000).default(30_000),
});
export type SessionCheck = z.infer<typeof sessionCheckSchema>;

/** One rule's verdict: whether it passed, why (`SESSION_CHECK_REASONS`, an open string), and a count. */
export const sessionCheckVerdictSchema = z.object({
	id: z.string().regex(/^[a-z][a-z0-9_-]{0,31}$/),
	passed: z.boolean(),
	reason: z.string().regex(/^[a-z][a-z0-9-]{0,47}$/),
	/** `ran`: the calls counted; `didNot`: the calls found; `clean`: changed paths; `ahead`: commits. */
	count: z.number().int().min(0).max(1_000_000).optional(),
	/**
	 * A `clean` rule with `scope: 'run'` only: the commits the run made itself, as this worktree's
	 * HEAD reflog records them since the note (agents up to 0.1.49 counted the other worktrees'
	 * too). Absent when the host cannot vouch for it: a changed file it could not decide, a stash
	 * entry the run left, no reflog, or an agent that predates the field. Additive: a server that
	 * predates it drops it.
	 */
	own: z.number().int().min(0).max(1_000_000).optional(),
});
export type SessionCheckVerdict = z.infer<typeof sessionCheckVerdictSchema>;

/**
 * The outcome of one `sessionCheck`. `code` is `ok` with a verdict per rule, or why nothing
 * was checked (`SESSION_NOT_FOUND`, `AGENT_BUSY`, `CHECK_INVALID`), an open string as a
 * dispatch's is. `message` is the agent's own sentence and never quotes the record.
 */
export const sessionCheckResultSchema = z.object({
	commandId: z.guid(),
	code: z.string().min(1).max(64),
	message: z.string().max(512).default(''),
	verdicts: z.array(sessionCheckVerdictSchema).max(SESSION_CHECK_LIMITS.rules).default([]),
});
export type SessionCheckResult = z.infer<typeof sessionCheckResultSchema>;

/** Agent -> server. */
export const agentUpstreamSchema = z.discriminatedUnion('type', [
	z.object({ type: z.literal('fsTransferResult'), result: fsTransferResultSchema }),
	z.object({ type: z.literal('hello'), hello: agentHelloSchema }),
	z.object({ type: z.literal('heartbeat'), heartbeat: heartbeatSchema }),
	z.object({ type: z.literal('repos'), ts: epochSeconds, repos: z.array(repoSnapshotSchema).max(64) }),
	z.object({ type: z.literal('terminal'), frame: terminalServerFrameSchema }),
	z.object({ type: z.literal('pong'), ts: epochSeconds }),
	z.object({ type: z.literal('updateStatus'), update: updateStatusSchema }),
	z.object({ type: z.literal('execResult'), result: execResultSchema }),
	z.object({ type: z.literal('execOutput'), output: execOutputSchema }),
	z.object({ type: z.literal('jobState'), job: agentJobStateSchema }),
	/** Answers a `credentials`, and is never sent before one: an older server does not know the frame. */
	z.object({ type: z.literal('credentialState'), state: agentCredentialStateSchema }),
	/** Answers an `aiClis`, and is never sent before one: an older server does not know the frame. */
	z.object({ type: z.literal('aiCliState'), state: agentAiCliStateSchema }),
	z.object({ type: z.literal('dispatchResult'), result: dispatchResultSchema }),
	z.object({ type: z.literal('sessionCheckResult'), result: sessionCheckResultSchema }),
	/**
	 * ⚠ FRAMES OF THEIR OWN, NOT A FIELD ON `repos`. A repository snapshot is
	 * addressed by a checkout path and a sha; this is neither, and folding it in
	 * would put a live directory listing inside a document whose whole design is
	 * that it is immutable once written.
	 */
	z.object({ type: z.literal('fsDir'), dir: fsDirSchema }),
	z.object({ type: z.literal('fsFile'), file: fsFileSchema }),
	z.object({ type: z.literal('fsChunk'), chunk: fsChunkSchema }),
	z.object({ type: z.literal('fsWrote'), wrote: fsWroteSchema }),
	z.object({ type: z.literal('fsRemoved'), removed: fsRemovedSchema }),
	z.object({ type: z.literal('fsResolved'), resolved: fsResolvedSchema }),
	/** A question from a session on this host, through the agent's local endpoint (`agentLocalRequestSchema`). */
	z.object({ type: z.literal('local'), local: agentLocalRequestSchema }),
]);
export type AgentUpstream = z.infer<typeof agentUpstreamSchema>;

/**
 * Server -> agent. `config` is how the server steers an agent that is already
 * installed: intervals, which repos to watch, which ports to probe — none of it
 * requires touching the host again.
 */
export const agentServiceConfigSchema = z.object({
	id: z.guid(),
	port: z.number().int().positive().max(65_535),
	probe: z.enum(['tcp', 'http', 'none']).default('tcp'),
	path: z.string().max(512).default('/'),
});
export type AgentServiceConfig = z.infer<typeof agentServiceConfigSchema>;

export const agentCloudflaredConfigSchema = z.object({
	enabled: z.boolean().default(false),
	/** Remote tunnel token. It is encrypted at rest and never returned by browser APIs. */
	token: z.string().max(4096).default(''),
	/** Latest-release metadata is refreshed no more often than this. */
	checkIntervalSec: z.number().int().min(3600).max(604_800).default(86_400),
});
export type AgentCloudflaredConfig = z.infer<typeof agentCloudflaredConfigSchema>;

export const agentConfigSchema = z.object({
	heartbeatSec: z.number().int().min(1).max(3600).default(5),
	gitIntervalSec: z.number().int().min(10).max(86_400).default(120),
	/** Roots to scan for checkouts (the agent also walks one level of submodules). */
	gitRoots: z.array(z.string().max(1024)).max(32).default([]),
	gitLimit: z.number().int().min(10).max(2000).default(300),
	/** Max NEW commit details per repo per pass — this is what bounds a cold start. */
	gitDetailBudget: z.number().int().min(0).max(1000).default(120),
	services: z.array(agentServiceConfigSchema).max(64).default([]),
	usageProviders: z.array(z.string().max(32)).max(16).default([]),
	/** How often to re-read provider usage; it is far more expensive than a heartbeat. */
	usageIntervalSec: z.number().int().min(10).max(3600).default(60),
	/** Per-service probe timeout — a hung port must not delay the whole heartbeat. */
	probeTimeoutMs: z.number().int().min(100).max(10_000).default(2000),
	/** Cap on `git status` entries reported for one repo. */
	statusFileCap: z.number().int().min(10).max(2000).default(300),
	/** Cap on a stored commit message body. */
	bodyMaxChars: z.number().int().min(200).max(20_000).default(1200),
	/** Terminal output the agent may buffer per pane before it drops oldest bytes. */
	terminalBufferBytes: z.number().int().min(4096).max(4_000_000).default(262_144),
	/** Dedicated per-host Cloudflare tunnel connector. TCP routes are intentionally unsupported. */
	cloudflared: agentCloudflaredConfigSchema.prefault({
		enabled: false,
		token: '',
		checkIntervalSec: 86_400,
	}),
	/**
	 * AI profiles the server adds to the agent's own (`AI_PROFILES`); one with a built-in's id
	 * replaces it. A rule the agent cannot compile disables that profile alone and is reported
	 * as a diagnostic — the frame is still applied, which is why the patterns are plain strings
	 * here rather than something this schema would refuse.
	 */
	aiProfiles: z.array(aiProfileSchema).max(16).default([]),
	/**
	 * `auto: false` stops the agent from installing AI CLI hooks by itself and has it take its
	 * own ones out. ⚠ ONLY EVER A REFUSAL: `true`, like leaving it out, does not turn anything on
	 * that the host or the account has turned off.
	 */
	hooks: z.object({ auto: z.boolean() }).optional(),
});
export type AgentConfig = z.infer<typeof agentConfigSchema>;

/**
 * "Replace yourself with this build."
 *
 * ⚠ THIS FRAME GRANTS NO NEW POWER, AND THAT IS A PROPERTY TO DEFEND, NOT A FACT TO
 * ASSUME. A server that can open a PTY on a host can already run anything there, so
 * remote update is a convenience over a capability it has. Two design choices are what
 * keep it that way, and both must survive future edits:
 *
 *  1. `artifactPath` IS A PATH, NEVER A URL. The agent joins it onto the origin in its
 *     own 0600 config — the one it authenticated to. Accepting an absolute URL would
 *     turn one frame into "make every host in the fleet fetch arbitrary bytes from an
 *     arbitrary host", using the fleet's egress identity. That is a new capability
 *     (SSRF), not a convenience. If a CDN is ever needed, it needs a HOST-side
 *     allow-list, so the host keeps the decision.
 *  2. THERE IS NO INSTALL-PATH FIELD. The agent swaps `os.Executable()` and nothing
 *     else. A server-chosen destination is an arbitrary-file-write primitive.
 *
 * `sha256` pins the bytes. Be honest about what that buys: the same server declares
 * the hash and serves the bytes, so it defends against a corrupted or swapped static
 * object — not against a compromised pdmux. Signature fields are deliberately absent
 * rather than half-done; adding `sig`/`sigAlg` later stays additive.
 */
export const agentUpdateSchema = z.object({
	/** Idempotency key. Re-sending the same id must not start a second download. */
	commandId: z.guid(),
	/** SemVer of the target build. The agent refuses `<= own` unless `force`. */
	version: z.string().min(1).max(32),
	/**
	 * Path under the agent's OWN server origin. See (1) above.
	 *
	 * The shape is pinned HERE rather than only in the agent, so both languages get it
	 * for free and a server bug is rejected at the boundary instead of downloading:
	 *  - must start with `/` — a bare `https://…` cannot match, so no scheme,
	 *  - the second character may not be `/` — this is what stops `//evil.example/x`,
	 *    which is protocol-relative and would resolve against ANOTHER HOST,
	 *  - the character class excludes `:`, `?`, `#`, `@` and whitespace.
	 * Written without a lookahead on purpose: Go's RE2 has none, and a pattern the two
	 * runtimes read differently is worse than a slightly clumsier one.
	 *
	 * `..` still matches structurally; the agent rejects it separately. It is a
	 * clarity rule, not a boundary — the request cannot leave our own origin either way.
	 */
	artifactPath: z
		.string()
		.min(1)
		.max(512)
		.regex(/^\/[A-Za-z0-9._~-][A-Za-z0-9._~/-]*$/),
	/**
	 * Lower-case hex. This one IS pattern-checked, unlike `agentVersion`: a malformed
	 * hash is never a compatibility question, always a bug, and the field is new enough
	 * that no deployed agent has an opinion about it.
	 */
	sha256: z.string().regex(/^[0-9a-f]{64}$/),
	/** Exact size; also the agent's read cap, so a truncated or endless body stops. */
	bytes: z.number().int().positive().max(200_000_000),
	/** Echoed so the agent can refuse a build for the wrong machine before running it. */
	os: z.string().max(64),
	arch: z.string().max(32),
	/** Permits a deliberate downgrade. Still fully gated by verify-then-commit. */
	force: z.boolean().default(false),
	/** How long the new binary has to complete a handshake before it rolls itself back. */
	probationSec: z.number().int().min(30).max(1800).default(300),
});
export type AgentUpdate = z.infer<typeof agentUpdateSchema>;

export const agentDownstreamSchema = z.discriminatedUnion('type', [
	z.object({ type: z.literal('fsTransfer'), transfer: fsTransferRequestSchema }),
	z.object({
		type: z.literal('welcome'),
		terminalScreenProtocol: z.number().int().nonnegative().default(0),
		hostId: z.guid(),
		config: agentConfigSchema,
		/** Server's own SemVer. Advisory — logged by the agent, never a gate. */
		serverVersion: z.string().max(32).default(''),
		/**
		 * When the token this connection authenticated with stops working, ISO-8601.
		 *
		 * OPTIONAL AND ABSENT MEANS NEVER, which is what every host minted before
		 * agent tokens had an expiry gets — so this is purely additive and
		 * `PROTOCOL_VERSION` stays 1. An older agent ignores an unknown field; a
		 * newer agent against an older server simply never sees one.
		 *
		 * ⚠ IT IS A NOTICE, NOT A GATE. The server refuses an expired token at the
		 * upgrade, and that refusal is the enforcement. This exists so the agent can
		 * write the date into its own status output — otherwise the only symptom of
		 * a lapsed credential is a machine that reconnects forever with a 401 nobody
		 * is looking at, which is the failure this whole feature had to answer for.
		 */
		tokenExpiresAt: z.string().max(40).optional(),
	}),
	z.object({ type: z.literal('config'), config: agentConfigSchema }),
	z.object({ type: z.literal('update'), update: agentUpdateSchema }),
	z.object({ type: z.literal('exec'), exec: agentExecSchema }),
	/**
	 * A command that outlives the agent (`agentJobStartSchema`). Each is answered with `jobState`,
	 * a `jobCheck` with one for each id. Only an agent with `hello.commands.jobs` is sent them.
	 */
	z.object({ type: z.literal('jobStart'), job: agentJobStartSchema }),
	/** End the job and everything it started. Answered when that is gone, not when it was asked. */
	z.object({ type: z.literal('jobStop'), jobId: z.guid() }),
	z.object({ type: z.literal('jobCheck'), jobIds: z.array(z.guid()).min(1).max(JOB_CHECK_MAX) }),
	/** Only to an agent with `hello.credentials`, and never on a connection that only tries out an update. */
	z.object({ type: z.literal('credentials'), credentials: agentCredentialsSchema }),
	/** Only to an agent with `hello.aiClis.install`, and never on a connection that only tries out an update. */
	z.object({ type: z.literal('aiClis'), aiClis: agentAiClisSchema }),
	z.object({ type: z.literal('dispatch'), dispatch: agentDispatchSchema }),
	z.object({ type: z.literal('sessionCheck'), check: sessionCheckSchema }),
	z.object({ type: z.literal('terminal'), frame: terminalClientFrameSchema }),
	z.object({ type: z.literal('ping'), ts: epochSeconds }),
	/**
	 * "Do a pass now." `remote` is the odd one: it leaves the machine, so it is
	 * never on the agent's own timer and only ever arrives because somebody pressed
	 * a button.
	 */
	z.object({ type: z.literal('collect'), what: z.enum(['heartbeat', 'repos', 'remote']) }),
	z.object({
		type: z.literal('commitDetail'),
		repoPath: z.string().max(1024),
		shas: z.array(z.string().min(7).max(40)).max(50),
	}),
	/**
	 * "What files existed at this commit", and "what is in this one".
	 *
	 * ⚠ TWO FRAMES, NOT ONE WITH AN OPTIONAL PATH. They cost different things —
	 * a tree is one `ls-tree` and a blob is one `show` per click — and folding
	 * them together would mean re-reading the tree every time somebody opened
	 * another file in it.
	 */
	z.object({
		type: z.literal('fileTree'),
		repoPath: z.string().max(1024),
		sha: z.string().min(7).max(40),
	}),
	z.object({
		type: z.literal('fileContent'),
		repoPath: z.string().max(1024),
		sha: z.string().min(7).max(40),
		path: z.string().max(1024),
	}),
	/**
	 * The host's own files, under the agent user's home directory.
	 *
	 * ⚠ RELATIVE TO THAT HOME AND NOTHING ELSE. The server never names a place on
	 * the disk: it names a path INSIDE a root the agent opened for itself, and the
	 * agent resolves it through that handle. An empty string is the home directory.
	 *
	 * ⚠ THIS IS NOT THE GIT TREE WITH A DIFFERENT SOURCE. That one answers "what
	 * existed at this commit" from the object database and is immutable per sha, so
	 * it can be stored and re-served forever. This one answers "what is there now",
	 * which is true for an instant — nothing here may be cached the way a tree is.
	 */
	z.object({
		type: z.literal('fsList'),
		/** Pairs the answer with the request that is waiting on it — see `fsDir`. */
		requestId: z.guid(),
		path: z.string().max(FS_CAPS.maxPathChars),
	}),
	z.object({
		type: z.literal('fsRead'),
		requestId: z.guid(),
		path: z.string().max(FS_CAPS.maxPathChars),
		/**
		 * `true` addresses `path` as an absolute path under the system temporary folder, the one an
		 * `fsResolved` entry's `temp` named, instead of a path relative to the home.
		 *
		 * ⚠ ONLY `fsRead` AND `fsGet` TAKE IT: nothing under the temporary folder is listed, written or
		 * deleted. An agent that does not know the field reads the absolute path as a home-relative one,
		 * which it refuses.
		 */
		temp: z.boolean().default(false),
	}),
	/**
	 * "Which of these printed paths are files, seen from this session?"
	 *
	 * ⚠ THE ONE FILES REQUEST THAT TAKES PATHS THAT ARE NOT HOME-RELATIVE. A
	 * program prints paths relative to where IT runs, which only the host knows:
	 * the agent reads the session's working directory, resolves each candidate,
	 * and answers with home-relative paths (`fsResolved`) — the only kind every
	 * other files request accepts. Nothing outside the home is looked at.
	 *
	 * ⚠ NOT ANNOUNCED IN `hello.capabilities`. That enum is closed and an older
	 * server refuses a hello with a member it does not know, so the server decides
	 * by the agent's version instead (`files` and at least 0.1.46). An older agent
	 * ignores the frame; the server never sends it one.
	 */
	z.object({
		type: z.literal('fsResolve'),
		requestId: z.guid(),
		/** A native session id or a tmux session id (`$3`), as the pane attaches with. */
		session: z.string().min(1).max(FS_RESOLVE_CAPS.maxSessionChars),
		paths: z.array(z.string().min(1).max(FS_RESOLVE_CAPS.maxPathChars)).min(1).max(FS_RESOLVE_CAPS.maxPaths),
	}),
	/**
	 * Write bytes into a file under the home, at an offset.
	 *
	 * ⚠ THIS IS THE FIRST DELIBERATE WRITE IN THE CONTRACT, and it is a different
	 * axis from git's read-only stance rather than an exception to it
	 * (`ARCHITECTURE.md` §4-1). git is read-only because those checkouts belong to
	 * somebody else's work in progress; this is a person handling files in their
	 * own home, from a browser instead of from the terminal beside it.
	 *
	 * ⚠ `offset` MAKES A RESUMED UPLOAD THE SAME REQUEST AS A FIRST ONE. `create`
	 * says "start this file" — it truncates — and every later slice appends at its
	 * own offset, so nothing is held open on the host between them.
	 */
	z.object({
		type: z.literal('fsPut'),
		requestId: z.guid(),
		path: z.string().max(FS_CAPS.maxPathChars),
		offset: z.number().int().nonnegative().default(0),
		/** base64, at most `FS_CHUNK_BYTES` decoded. */
		data: z.string().max(2 * FS_CHUNK_BYTES).default(''),
		/** Truncate first: this slice starts the file. */
		create: z.boolean().default(false),
	}),
	/**
	 * Delete one entry under the home.
	 *
	 * ⚠ `recursive` IS NEVER IMPLIED BY THE PATH BEING A DIRECTORY. A non-empty
	 * directory is refused unless the caller says so in the frame, because the two
	 * are different sentences on screen — "delete this folder" and "delete this
	 * folder and the 4,000 things in it" — and a UI that cannot tell them apart
	 * cannot ask honestly.
	 */
	z.object({
		type: z.literal('fsDelete'),
		requestId: z.guid(),
		path: z.string().max(FS_CAPS.maxPathChars),
		recursive: z.boolean().default(false),
	}),
	/**
	 * Bytes, for downloading and for showing an image — as opposed to `fsRead`,
	 * which answers with LINES for a text viewer and refuses binary on purpose.
	 */
	z.object({
		type: z.literal('fsGet'),
		requestId: z.guid(),
		path: z.string().max(FS_CAPS.maxPathChars),
		/**
		 * `true` addresses `path` as an absolute path under the system temporary folder, the one an
		 * `fsResolved` entry's `temp` named, instead of a path relative to the home.
		 *
		 * ⚠ ONLY `fsRead` AND `fsGet` TAKE IT: nothing under the temporary folder is listed, written or
		 * deleted. An agent that does not know the field reads the absolute path as a home-relative one,
		 * which it refuses.
		 */
		temp: z.boolean().default(false),
		offset: z.number().int().nonnegative().default(0),
		/**
		 * How many bytes to send. **0 means "as much as you allow"**, which is the
		 * ordinary case — the agent caps anything larger at `FS_CHUNK_BYTES` anyway,
		 * so a caller that has no reason to ask for less says nothing.
		 */
		length: z.number().int().nonnegative().max(FS_CHUNK_BYTES).default(0),
	}),
	/**
	 * "I have these." Details are immutable per sha, so an agent that knows what
	 * the server already stored never rebuilds them — without this, a restarted
	 * agent spends its whole per-pass budget re-producing patches the server has.
	 */
	z.object({
		type: z.literal('detailAck'),
		repoPath: z.string().max(1024),
		shas: z.array(z.string().min(7).max(40)).max(1000),
	}),
	/** The answer to one `local` request (`agentLocalResultSchema`). */
	z.object({ type: z.literal('localResult'), result: agentLocalResultSchema }),
]);
export type AgentDownstream = z.infer<typeof agentDownstreamSchema>;

/** Header carrying the agent's key on the WebSocket upgrade and the REST fallback. */
export const AGENT_KEY_HEADER = 'x-api-key';
/** Path an agent dials. Kept here so the agent and the gateway cannot drift. */
export const AGENT_WS_PATH = '/agent/ws';
/** Path a browser dials for a terminal; the server relays it to the agent. */
export const TERMINAL_WS_PATH = '/terminal/ws';

/**
 * Why a connection was refused — the one vocabulary the server's aggregate and
 * the agent's local record both speak.
 *
 * ⚠ THIS IS AN INTERNAL VOCABULARY, NOT A RESPONSE BODY. What goes back to a
 * caller stays exactly as opaque as it is today: one 401 for missing, unknown,
 * revoked and expired alike. A refusal that said WHICH is an oracle telling an
 * attacker whether a token exists, and telling them when a real one has lapsed.
 * These names travel two other ways instead — into the server's own aggregate,
 * and (as a close code the agent already receives) into the file the agent
 * leaves on its own disk.
 *
 * ⚠ AND THE TWO SIDES SEE DIFFERENT SUBSETS. `missing_key` and `unknown` are
 * decided before an upgrade completes, so the agent sees only an HTTP status
 * there and cannot tell them apart; `revoked`, `host_disabled` and
 * `host_deleted` arrive as close codes on a socket that was already accepted.
 * Both sides are honest about what they could actually observe rather than
 * guessing the rest.
 */
export const AGENT_REFUSAL_REASONS = [
	'missing_key',
	'unknown',
	'revoked',
	'expired',
	'host_disabled',
	'host_deleted',
] as const;
export type AgentRefusalReason = (typeof AGENT_REFUSAL_REASONS)[number];

/**
 * Close codes the gateway sends an agent it has already accepted.
 *
 * Kept beside the reasons because the agent learns the reason FROM the code —
 * they are one fact expressed twice, and drift between them is what makes a
 * refused agent look like a network blip.
 *
 * ⚠ 4001 IS DELIBERATELY ABSENT: the terminal relay uses it toward browsers.
 */
export const AGENT_CLOSE_REPLACED = 4000;
export const AGENT_CLOSE_HOST_DISABLED = 4002;
export const AGENT_CLOSE_TOKEN_REVOKED = 4003;
export const AGENT_CLOSE_HOST_DELETED = 4004;

/**
 * Parse an untrusted frame without throwing — every boundary in this system
 * receives bytes from another machine, and one malformed frame must not take a
 * connection (or a collector pass) down with it.
 */
export function safeParse<T extends z.ZodTypeAny>(
	schema: T,
	value: unknown,
): { ok: true; data: z.infer<T> } | { ok: false; error: string } {
	const result = schema.safeParse(value);
	if (result.success) return { ok: true, data: result.data };
	const first = result.error.issues[0];
	const where = first?.path.join('.') || '(root)';
	return { ok: false, error: `${where}: ${first?.message ?? 'invalid'}` };
}
