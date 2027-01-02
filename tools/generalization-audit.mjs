#!/usr/bin/env bun
/**
 * generalization-audit — fail the build if anything from the private tool this
 * product was generalised from leaked into the source.
 *
 * WHY: pdmux started life as an internal dashboard wired to one company's hosts,
 * domains and vendor names. Generalising it is not just a rename — a single
 * leftover hostname in a default, a fixture or a doc turns a public repository
 * into an information disclosure, and it is exactly the kind of thing that
 * survives a careful port because nobody greps for it afterwards.
 *
 * Deliberately conservative: it scans **tracked files only** (no node_modules, no
 * build output), matches whole words, and keeps an explicit allowlist for terms
 * that also have an innocent meaning, so a real hit is always worth reading.
 *
 * THE TERMS ARE STORED AS DIGESTS, NOT AS TEXT. A list of the names to keep out is
 * itself a list of the names — spelled out in the repository, indexed by every code
 * search, and copied into every fork. So each term is kept as a salted SHA-256 prefix
 * and the scanner hashes candidate words to compare. The `what` note carries the
 * meaning a reader needs when a hit is reported; the report prints the term it found
 * in the scanned file, which is the only place the plaintext exists.
 *
 * This hides the names from a reader and from a grep. It is NOT a secret: the salt is
 * right here, so anyone who already suspects a term can confirm it by hashing a guess.
 * That is the intended strength — never treat a digest here as a place to hide a
 * credential.
 *
 * Usage:
 *   bun tools/generalization-audit.mjs           # human report, exit 1 on a hit
 *   bun tools/generalization-audit.mjs --json
 *   bun tools/generalization-audit.mjs --digest <term>   # value to paste below
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { extname, resolve } from 'node:path';

const ROOT = resolve(import.meta.dirname, '..');
const asJson = process.argv.includes('--json');

const SALT = 'pdmux-generalization-audit-v1';
const digestCache = new Map();

/** Salted digest of an already-lowercased term. Cached: a lockfile repeats words a lot. */
function digest(term) {
	let value = digestCache.get(term);
	if (value === undefined) {
		value = createHash('sha256').update(`${SALT}:${term}`).digest('hex').slice(0, 16);
		digestCache.set(term, value);
	}
	return value;
}

const digestFlag = process.argv.indexOf('--digest');
if (digestFlag !== -1 && process.argv[digestFlag + 1]) {
	console.log(digest(process.argv[digestFlag + 1].toLowerCase()));
	process.exit(0);
}

/**
 * Terms that must never appear, as digests. Each entry says what it was, so a future
 * reader can tell a real leak from a coincidence without hunting for context.
 *
 * `exact` matches a whole word, where a hyphen counts as a word break — so a digest of
 * `a-b` is found inside `a-b-c`, exactly as the `\ba-b\b` patterns this replaced were.
 * `prefix` matches a word that STARTS with the hidden term and carries its length,
 * which is how the `foo\w*` / `foo\d*` / `food?` patterns are expressed.
 */
const FORBIDDEN = [
	{ digest: '476fded079d3bb98', mode: 'exact', what: 'the internal name of the tool this generalises' },
	{ digest: '7f58393d93ac2f36', mode: 'exact', what: 'the private monorepo' },
	{ digest: 'f57fd761aca948cf', mode: 'exact', what: 'a service of the private monorepo' },
	{ digest: 'a4a5517568699d65', mode: 'exact', what: 'a service of the private monorepo' },
	{ digest: '521f2b6af709ce67', mode: 'exact', what: 'a private service name' },
	{ digest: '261fe9e12c55ecae', mode: 'exact', what: 'a private service name' },
	{ digest: '5d501f0b12472aa0', mode: 'exact', what: 'a private service name' },
	{ digest: 'c6ff3a50b25c123c', mode: 'exact', what: 'a private service name' },
	{ digest: '0f8fd56afdd2a680', mode: 'exact', what: 'a private service name' },
	{ digest: 'a746eb041d98d6a1', mode: 'exact', what: 'a private service name' },
	{ digest: 'da4c26526c4b6606', mode: 'prefix', length: 8, what: 'a specific workstation hostname' },
	{ digest: 'be5feb17787edfa5', mode: 'prefix', length: 6, what: 'a private domain' },
	{ digest: 'bfd1ee196d31851a', mode: 'exact', what: 'a private domain' },
	{ digest: '95089021ceb6e3d3', mode: 'exact', what: 'a vendor name of the original deployment' },
	{ digest: '8380812b39ad0212', mode: 'exact', what: 'a vendor name of the original deployment' },
	{ digest: '663f53f1dd8277b3', mode: 'exact', what: 'a vendor name of the original deployment' },
	{ digest: 'eab6ebe419aadecc', mode: 'exact', what: 'a private product name' },
	{ digest: '2b366f5f3dae53d0', mode: 'exact', what: 'a private product name' },
	{ digest: '838e33f363bbbcea', mode: 'exact', what: 'an unrelated account identity' },
	{ digest: '1c625f07b9da2759', mode: 'exact', what: 'the original secret store, not a dependency here' },
	{ digest: '70d784102340baee', mode: 'exact', what: 'the terminal server pdmux replaced with its own PTY' },
	{ digest: 'aa9ea3a8ad3f30ae', mode: 'exact', what: 'an internal inference server, shown as a provider in recorded AI CLI screens' },
];

/**
 * Whole words that a given file may legitimately contain, as digests. Permission is
 * per word rather than per line, so allowing a compound (`a-b-c`) does not also allow
 * the bare term (`a-b`) hiding inside it — which is the point of several entries
 * below. Adding one stays a conscious act.
 */
const ALLOW = [
	// The architecture record explains what changed and why; naming the terminal
	// server it replaced is the point of that document. These live in the WORKSPACE
	// now, reached with `--extra-root`; paths stay relative to whichever root the
	// file came from, so they read the same as before.
	{ file: 'docs/ARCHITECTURE.md', words: ['70d784102340baee', '07e25fc255c61660'] },
	{ file: 'docs/OPERATIONS.md', words: ['07e25fc255c61660'] },
	// Transitive dependency names the lockfile records. We do not depend on the
	// service; Bun writes the transitive package name into the lockfile.
	{ file: 'bun.lock', words: ['c253221a80dc86ec'] },
	// PodoKit ships this OAuth guide; it names tunnels as one way to get an https
	// callback in development. It is a suggestion in a vendored doc, not a
	// requirement of pdmux.
	{
		file: '.claude/skills/podokit-configure-auth/references/google.md',
		words: ['07e25fc255c61660'],
	},
	/*
	 * The usage snapshot's LEGACY FILENAME, which is functional rather than descriptive.
	 *
	 * This is not pdmux naming the tool it generalises — it is pdmux reading a file that
	 * tool's wrapper still writes. The snapshot is produced by a statusline wrapper the
	 * operator installed once, and that wrapper outlives the deployment that asked for it:
	 * measured here, one was writing a perfectly good snapshot every few seconds under the
	 * old name while the agent read the new one and the card said "no budget reported".
	 * Generalising the string would break the compatibility it exists for. The tests and
	 * the docs quote the same name because a filename you cannot write down is not a
	 * filename an operator can check.
	 *
	 * Only the compound filename is permitted here; the bare term inside it is not.
	 */
	{ file: 'agent/internal/usage/registry.go', words: ['cf684d818712cbe1'] },
	{ file: 'agent/internal/usage/registry_test.go', words: ['cf684d818712cbe1'] },
	{ file: 'agent/internal/usage/snapshot.go', words: ['cf684d818712cbe1'] },
	{ file: 'docs/CONTRACTS.md', words: ['cf684d818712cbe1'] },
	{ file: 'docs/testing/traceability/pdagent.md', words: ['cf684d818712cbe1'] },
];

/**
 * Shapes, not names — the second half of this audit.
 *
 * ⚠ WHY THESE CANNOT BE DIGESTS. `WORD` below has no dot in it, so `reg.example.io`
 * tokenises as three separate words and a digest of the whole hostname would never be
 * compared against anything. The same is true of an IP address and of an absolute path.
 * The digest list catches proper nouns; this list catches the shapes that are wrong
 * regardless of what they are called.
 *
 * ⚠ AND THIS IS WHERE THE PUBLIC/PRIVATE SPLIT IS ENFORCED. pdmux is a public
 * repository whose operating deployment is not. A private address, an SSH endpoint
 * fingerprint or a host's env-file layout is not a credential, but together they are a
 * map of somebody's internal network — and once published, published.
 *
 * `id` is what a per-file exemption names, so it has to stay stable.
 */
const PATTERNS = [
	{
		id: 'deployment-host',
		// The bare domain is public (it is the npm scope and the GitHub org). What must
		// not be here is a SUBDOMAIN, which names a machine or a service of ours.
		re: /\b[a-z0-9][a-z0-9-]*\.podosoft\.io\b/i,
		what: 'a host of this deployment, not of the product',
	},
	{
		id: 'home-subnet',
		// ⚠ NARROW ON PURPOSE — 192.168 ONLY. See the note below: banning every RFC1918
		// range produced 100+ hits on fixtures and comments that leak nothing. This one
		// range appears exactly once in the whole repository, in the spec that exists to
		// assert what a private address means, so the rule costs one exemption and
		// catches the shape the deployment profile actually carried.
		re: /\b192\.168\.\d{1,3}\.\d{1,3}\b/,
		what: 'a private address on a real network — where something of ours actually sits',
	},
	// ⚠ NO BLANKET RFC1918 RULE, ON PURPOSE. Private addresses are legitimate example
	// data throughout the specs and the docs — `10.0.0.7` in a fixture, `172.22.0.2` in
	// a comment explaining container bridges. Banning the shape produced 100+ hits on
	// files that leak nothing, and an audit that cries wolf is one people stop reading.
	// What actually carries our addresses is the deployment profile, and the two rules
	// below catch that file itself if it is ever committed.
	{
		id: 'endpoint-fingerprint',
		re: /endpointFingerprint/,
		what: "an SSH endpoint fingerprint — identifies one machine we deploy to",
	},
	{
		id: 'host-env-path',
		re: /\/etc\/(?:[A-Za-z0-9._-]+\/)+[A-Za-z0-9._-]*\.env\b/,
		what: 'where secrets are laid out on a deployment host',
	},
	{
		id: 'korean',
		// ⚠ THE PUBLIC REPOSITORY IS ENGLISH. Not a style preference: architecture and
		// contract documents nobody can read are documents nobody can contribute against.
		// Korean that is DATA rather than prose is exempt per file below.
		//
		// ⚠ `rootOnly` — THIS ONE DOES NOT CROSS INTO AN EXTRA ROOT. The rule is about
		// the repository that ships to strangers; the workspace that operates a
		// deployment is private and its documents are Korean on purpose. Applied there
		// it fires on every line of the traceability matrices, which is not a finding.
		rootOnly: true,
		re: /[\uAC00-\uD7A3]/,
		what: 'Korean prose — the public repository is written in English',
	},
];

/**
 * Files exempt from a shape, by pattern id, with the reason.
 *
 * Kept separate from `ALLOW` because that one is keyed by word digest and these rules
 * have no word to key on. Adding an entry stays a conscious act either way.
 */
const PATTERN_ALLOW = [
	// The rule under test IS "a private address means something specific". Removing the
	// fixture removes what the spec measures.
	{ file: 'apps/web/test/map.test.ts', ids: ['home-subnet'] },
	// A workflow's HTTP request is refused on a non-public address: the guard's table
	// has to name 192.168.0.0/16, and its spec asserts an address in it is refused.
	{ file: 'apps/api/src/http-connections/http-egress.ts', ids: ['home-subnet'] },
	{ file: 'apps/api/src/http-connections/http-connections.spec.ts', ids: ['home-subnet'] },
	// The Korean README, which is the point of it — and the English one, whose link to
	// it is labelled in Korean so a Korean reader can find it without reading English
	// first. That is the ordinary convention for a translated README.
	{ file: 'README-ko.md', ids: ['korean'] },
	{ file: 'README.md', ids: ['korean'] },
	// Translation catalogues and the specs that assert a translated string.
	{ file: 'apps/web/src/lib/i18n/locales/ko.json', ids: ['korean'] },
	{ file: 'apps/web/src/lib/i18n/catalogs/app/ko.json', ids: ['korean'] },
	// This test rejects Korean wording that claims the agent pressed nothing after an uncertain answer.
	{ file: 'apps/web/src/lib/i18n/answer-codes.test.ts', ids: ['korean'] },
	// Pins the exact Korean sentence a reader gets for each reason a prompt did not go.
	{ file: 'apps/web/src/lib/chat/chat-outgoing.test.ts', ids: ['korean'] },
	{ file: 'apps/web/src/lib/i18n/catalogs/admin-dashboard/ko.json', ids: ['korean'] },
	{ file: 'apps/web/test/i18n-placeholders.test.ts', ids: ['korean'] },
	{ file: 'apps/web/test/layout-store.test.ts', ids: ['korean'] },
	// iOS bundles these translations for system prompts and the app UI.
	{ file: 'apps/ios/PDMux/ko.lproj/InfoPlist.strings', ids: ['korean'] },
	{ file: 'apps/ios/PDMux/ko.lproj/Localizable.strings', ids: ['korean'] },
	// PodoKit's message loader spec asserts a value from the Korean catalogue.
	{ file: 'apps/web/src/lib/i18n/messages.test.ts', ids: ['korean'] },
	// PodoKit-managed specs that assert output in the Korean locale (a date written by the Korean
	// formatter, the Korean role names); they arrive with PodoKit and are not edited here.
	{ file: 'apps/web/src/lib/i18n/format-date-time.test.ts', ids: ['korean'] },
	{ file: 'apps/web/src/lib/admin/roles.test.ts', ids: ['korean'] },
	{ file: 'tests/ui/date-locale.ui.spec.ts', ids: ['korean'] },
	// PodoKit's managed notification fitting spec: Korean as a multi-byte fixture (ntfy counts
	// bytes, not characters) and the Korean cut notice a reader of that locale gets.
	{ file: 'apps/api/src/notify/notify-fit.spec.ts', ids: ['korean'] },
	// pdmux's tagged notifier fitting spec: the same Hangul fixture, written as escapes; it is
	// data (three UTF-8 bytes a character for the ntfy byte limit), not prose.
	{ file: 'apps/api/src/notifications/notify-fit-tagged.spec.ts', ids: ['korean'] },
	// The schedule sentence is assembled from catalogue words in an order each language
	// owns (weekday list, AM/PM before the time); the spec pins the Korean order.
	{ file: 'apps/web/test/workflow-schedule-text.test.ts', ids: ['korean'] },
	// The comment that names a pull request must say, in either language, when the quoted
	// words were written; the spec pins the translated words that say it.
	{ file: 'apps/web/test/workflow-template-words.test.ts', ids: ['korean'] },
	// The permission modes are named one way in each language (the default mode, the one that
	// follows the CLI's settings) and their hints say what they do; the spec pins the Korean words.
	{ file: 'apps/web/test/workflow-permission-mode.test.ts', ids: ['korean'] },
	// The activity chip's geometry runs on the Korean catalogue (`?activity=ko`) and
	// asserts which translated words were left on screen at each width.
	{ file: 'packages/ui/test/geometry/pane-activity.spec.ts', ids: ['korean'] },
	// The Korean copy guard checks catalogue values against the plain-Korean glossary:
	// its word list and the fixtures that prove it can fail are Korean data. Its comments
	// stay English.
	{ file: 'apps/web/test/korean-copy.test.ts', ids: ['korean'] },
	// Looks through the Korean catalogue for texts that say where a field stands: the words it looks for.
	{ file: 'apps/web/test/workflow-groups-ui/node-fields.ui.spec.ts', ids: ['korean'] },
	// A conversation an AI CLI really had, in Korean, and the spec that reads it back: multi-byte
	// text is what its cuts and its order are measured on.
	{ file: 'packages/core/test/fixtures/conversation-transcript.jsonl', ids: ['korean'] },
	{ file: 'packages/core/test/fixtures/conversation-stream.jsonl', ids: ['korean'] },
	{ file: 'packages/core/test/ai-conversation.test.ts', ids: ['korean'] },
	{ file: 'packages/core/test/ai-conversation-pages.test.ts', ids: ['korean'] },
	// Korean typed on a phone: the recordings of a real iPhone, what plays them back, and the specs
	// that say which characters reach the terminal. The Hangul is what the tests measure.
	{ file: 'packages/core/test/field-input.test.ts', ids: ['korean'] },
	{ file: 'packages/ui/test/fixtures/iphone-korean-typing.json', ids: ['korean'] },
	{ file: 'packages/ui/test/fixtures/phone-keyboard.ts', ids: ['korean'] },
	{ file: 'packages/ui/test/terminal-direct-hangul.test.ts', ids: ['korean'] },
	{ file: 'packages/ui/test/geometry/direct-input.spec.ts', ids: ['korean'] },
	{ file: 'tests/ui/pdmux-direct-hangul.mobile.spec.ts', ids: ['korean'] },
	// An approval's facts have labels by language: these specs give a fact a Korean label and
	// assert which label each reader is shown. The Korean is fixture data; comments stay English.
	{ file: 'packages/core/test/approval-facts.test.ts', ids: ['korean'] },
	{ file: 'apps/web/test/approval-facts.test.ts', ids: ['korean'] },
	{ file: 'tests/ui/pdmux-workflow-approval-facts.ui.spec.ts', ids: ['korean'] },
	// The public first-party sign-in default is a user-requested client feature.
	// Other deployment hosts remain forbidden; self-hosted clients can override it.
	{ file: 'apps/desktop/src/config.ts', ids: ['deployment-host'] },
	// Desktop operating-system surfaces use a small in-code catalogue because they
	// run before the web application exists. The spec pins the same translated data.
	{ file: 'apps/desktop/src/i18n.ts', ids: ['korean'] },
	{ file: 'apps/desktop/src/config.spec.ts', ids: ['korean'] },
	// Notices leave the API for chats and mail in their reader's language, and the API
	// has no catalogue of its own: its words are this small in-code one, nested like the
	// web catalog. The spec asserts the Korean sentences a reader gets.
	{ file: 'apps/api/src/notifications/notice-copy.ts', ids: ['korean'] },
	{ file: 'apps/api/src/notifications/notice-copy.spec.ts', ids: ['korean'] },
	// ⚠ Korean as a MULTI-BYTE FIXTURE. These specs cut a UTF-8 sequence at a byte
	// boundary and check the halves; replacing the text deletes what they measure.
	{ file: 'agent/internal/term/pty_test.go', ids: ['korean'] },
	{ file: 'agent/internal/term/manager_test.go', ids: ['korean'] },
	// ⚠ Korean as a WIDE-CHARACTER FIXTURE. Soft-wrap and reflow specs need glyphs two
	// columns wide at the last column, where the reported bug lost them; the browser
	// spec and its golden frame copy the same text through a real xterm.js.
	{ file: 'agent/internal/vt/reflow_test.go', ids: ['korean'] },
	{ file: 'agent/internal/session/softwrap_test.go', ids: ['korean'] },
	{ file: 'agent/internal/session/testdata/soft-wrap-frame.txt', ids: ['korean'] },
	{ file: 'packages/ui/test/geometry/soft-wrap-copy.spec.ts', ids: ['korean'] },
	// A drafted prompt in wide glyphs: the screen rule finds the cursor past the typed
	// text by display columns, which only two-column characters can get wrong.
	{ file: 'agent/internal/activity/screen_test.go', ids: ['korean'] },
	// The recorded trust question about a folder with wide characters in its name: the CLI
	// breaks the path one column early before one, which is what the test reads.
	{ file: 'agent/internal/activity/testdata/screens/cl347-folder-trust-wrapped-wide.txt', ids: ['korean'] },
	{ file: 'agent/internal/activity/testdata/screens/cl353-folder-trust-wide-80.txt', ids: ['korean'] },
	{ file: 'agent/internal/activity/testdata/screens/cl353-folder-trust-wide-110.txt', ids: ['korean'] },
	// A long prompt of wide characters in the CLI's input box, as recorded, and the text it was
	// recorded with: where a row of two-cell characters breaks is what the box is compared by.
	{ file: 'agent/internal/activity/testdata/screens/cl353-draft-above-wide.txt', ids: ['korean'] },
	{ file: 'agent/internal/activity/testdata/screens/cl353-draft-above-emoji.txt', ids: ['korean'] },
	{ file: 'agent/internal/activity/testdata/screens/cl353-draft-above-short.txt', ids: ['korean'] },
	{ file: 'agent/internal/activity/testdata/screens/cl353-draft-above-110.txt', ids: ['korean'] },
	{ file: 'agent/internal/activity/testdata/screens/cl353-draft-above-tab-wide.txt', ids: ['korean'] },
	{ file: 'agent/internal/activity/sent_text_end_test.go', ids: ['korean'] },
	{ file: 'agent/internal/agent/dispatch_long_text_test.go', ids: ['korean'] },
	// A note's words as people write them: a Korean particle joined to a file's name is cut
	// off before the name is looked up, and a list keeps its multi-byte characters.
	{ file: 'apps/web/src/lib/notes/note-text.test.ts', ids: ['korean'] },
	// Quoted patch tests use Korean filenames to verify octal UTF-8 decoding and
	// compatibility with stored paths. Translating these names removes the regression.
	{ file: 'agent/internal/git/diff_paths_test.go', ids: ['korean'] },
	{ file: 'agent/internal/git/testdata/diff-paths.json', ids: ['korean'] },
	{ file: 'packages/core/test/git-diff-paths.test.ts', ids: ['korean'] },
	// ⚠ Korean as a NON-ASCII PATH. `ls-tree -z` exists so git does not C-quote a
	// path like this one; an ASCII fixture cannot fail the way the bug did, so
	// translating it would delete what the spec measures.
	{ file: 'agent/internal/git/tree_test.go', ids: ['korean'] },
	// ⚠ Korean as a NON-ASCII PATH AND SESSION NAME. tmux with no UTF-8 locale printed every
	// non-ASCII letter as `_`; an ASCII fixture cannot fail the way that bug did.
	// ⚠ THE EVIDENCE ITSELF. This document's whole argument is a log of what a real
	// device sent while somebody typed Korean; paraphrasing it in English would delete
	// the measurement and leave an assertion.
	{ file: 'docs/IME_INPUT.md', ids: ['korean'] },
	// Playwright specs match the screen in whichever locale it is showing, so the
	// Korean here is the app's own translated strings — the thing under assertion.
	{ file: 'tests/ui/account.ui.spec.ts', ids: ['korean'] },
	{ file: 'tests/ui/auth.ui.spec.ts', ids: ['korean'] },
	{ file: 'tests/ui/dashboard.ui.spec.ts', ids: ['korean'] },
	{ file: 'tests/ui/i18n.ui.spec.ts', ids: ['korean'] },
	{ file: 'tests/ui/organizations.ui.spec.ts', ids: ['korean'] },
	{ file: 'tests/ui/users.ui.spec.ts', ids: ['korean'] },
	{ file: 'tests/ui/pdmux-fleet-settings.ui.spec.ts', ids: ['korean'] },
	{ file: 'tests/ui/pdmux-hosts.ui.spec.ts', ids: ['korean'] },
	{ file: 'tests/ui/pdmux-terminal.ui.spec.ts', ids: ['korean'] },
	{ file: 'tests/ui/pdmux-mobile-terminal.mobile.spec.ts', ids: ['korean'] },
	{ file: 'tests/ui/pdmux-workflow-run.mobile.spec.ts', ids: ['korean'] },
	{ file: 'tests/ui/pdmux-account-language.ui.spec.ts', ids: ['korean'] },
	// The host column's account menu is read in Korean on a phone; the words are what it asserts.
	{ file: 'tests/helpers/shell-column.ts', ids: ['korean'] },
	{ file: 'tests/ui/pdmux-shell-column.mobile.spec.ts', ids: ['korean'] },
	// The workflow screens' Korean condition and state words were reworded after review;
	// the spec pins the wording itself, so the translated strings are what it asserts.
	{ file: 'apps/web/test/workflow-run.test.ts', ids: ['korean'] },
	// A person's change to a run is read on a 320px Korean phone: the specs assert the
	// translated buttons, mark and timeline sentence, the strings the catalogue owns.
	{ file: 'tests/ui/pdmux-workflow-run-edit.mobile.spec.ts', ids: ['korean'] },
	{ file: 'apps/web/test/workflow-run-changes.test.ts', ids: ['korean'] },
	// [TC-PDWEB-539] The words that tell which sessions a pick takes, asserted as the Korean page shows them.
	{ file: 'apps/web/test/session-pick-copy.test.ts', ids: ['korean'] },
	// An approval written in more languages: the specs give its words in Korean, as an
	// author would, and assert that a Korean reader gets them, inside the Korean notice
	// sentences and beside the catalogue's Korean defaults.
	{ file: 'packages/core/test/workflow-definition.test.ts', ids: ['korean'] },
	{ file: 'apps/api/src/workflows/workflow-engine.spec.ts', ids: ['korean'] },
	{ file: 'apps/web/test/workflow-editor.test.ts', ids: ['korean'] },
	// pdmux's overlap notice as the API answers it on a Korean screen: the recorded sentence.
	{ file: 'apps/web/test/session-notes-ui/server.ts', ids: ['korean'] },
	// PodoKit-managed specs (`podo update` / `podo add notifier`): the Korean is a
	// multi-byte fixture or the translated string under assertion, and the private
	// addresses are what the notifier's delivery guard must refuse.
	{ file: 'apps/api/src/notify/notifier.spec.ts', ids: ['korean'] },
	{ file: 'apps/api/src/notify/notify-channels.spec.ts', ids: ['home-subnet'] },
	{ file: 'apps/web/src/lib/components/table-pagination.test.ts', ids: ['korean'] },
	{ file: 'tests/ui/popup-icons.ui.spec.ts', ids: ['korean'] },
	// PodoKit 1.11.0 writes notifications in the reader's language: the notifier's own
	// words are an in-code catalogue (`notify-locale.ts`, one example in a doc comment),
	// and these specs assert the Korean ones or pick a language by its name.
	{ file: 'apps/api/src/notify/notify-locale.ts', ids: ['korean'] },
	{ file: 'apps/api/src/notify/notify-locale.spec.ts', ids: ['korean'] },
	{ file: 'apps/api/src/notify/notify-service.ts', ids: ['korean'] },
	{ file: 'apps/api/src/notify/notify-service.spec.ts', ids: ['korean'] },
	{ file: 'apps/api/src/notify/notify-telegram.spec.ts', ids: ['korean'] },
	{ file: 'tests/api/notifier.api.spec.ts', ids: ['korean'] },
	{ file: 'tests/ui/account-language.ui.spec.ts', ids: ['korean'] },
	// These native input probes compare Korean clipboard and PTY bytes, not prose.
	{ file: 'tools/smoke-native-input-ui.mjs', ids: ['korean'] },
	{ file: 'tools/native-mobile-input.mjs', ids: ['korean'] },
	// This file spells out the shapes it forbids, which is the only place they exist.
	{ file: 'tools/generalization-audit.mjs', ids: PATTERNS.map((p) => p.id) },
];

const SKIP_EXT = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico', '.pdf', '.woff', '.woff2', '.ttf', '.zip']);

/**
 * Extra checkouts to scan alongside this one.
 *
 * The prose that documents this product lives in the workspace that owns this
 * repository, not in the repository — so scanning only `ROOT` would leave exactly the
 * files most likely to name the original tool (an architecture record, an operations
 * guide, an investigation) unchecked. `--extra-root ..` from the workspace covers them
 * with the same rules and the same allowlist, rather than a second copy of this file
 * that would drift.
 */
const extraRoots = process.argv.reduce((acc, arg, i) => {
	if (arg === '--extra-root' && process.argv[i + 1]) acc.push(resolve(process.argv[i + 1]));
	return acc;
}, []);

/**
 * Paths in an extra root that are EXEMPT, because naming things is their job.
 *
 * The rule this file enforces exists because the product is generalised: a hostname
 * in `apps/`, a fixture or a product document is an information disclosure. The
 * workspace that operates a deployment is the opposite — its rules and investigation
 * records are private, and "run this on the workstation" is useless without saying
 * which workstation. So the split is structural rather than a growing list of
 * individual files: product documentation under `docs/` stays neutral and is checked;
 * operational records live under `docs/workspace/` and the workspace's own guidance,
 * and are not. Never apply this to the product repository itself.
 */
const OPERATIONAL = [
	/^\.claude\//,
	/^docs\/workspace\//,
	// The deployment profile IS the operational record — a docker context, an endpoint
	// fingerprint, the address it binds to. Naming them is the file's entire purpose,
	// and it lives in the workspace precisely so the public repository does not carry
	// it. (Found by a fresh clone rather than by this checkout: the audit scans TRACKED
	// files, so a new directory is invisible until the commit that adds it.)
	/^deploy\//,
	/^CLAUDE\.md$/,
	/^AGENTS\.md$/,
	/^check\.sh$/,
	// An operational record can also be executable. This one talks to the secret
	// store this deployment actually uses, so it names that store's helper script and
	// its functions -- the name is an API surface, not a leak. Listed as one file
	// rather than `^tools/` because the rest of that directory is the traceability
	// toolchain, which has no business naming anything.
	/^tools\/pull-deploy-env\.sh$/,
	// The private Apple-signing adapter uses the same deployment credential store.
	/^tools\/apple-signing-secrets\.mjs$/,
];

// root → paths marked skip-worktree. Git does not commit the local copy of such a file
// (a machine-local dev URL in `.podokit/dev.json` is the case that made this matter), so
// the audit reads what would be published — the index copy — and not the local edit.
// Every other tracked file is read from the working tree, so a leak is still caught
// before it is staged.
const SKIP_WORKTREE = new Map();

function trackedFiles(root, { required = true } = {}) {
	const r = spawnSync('git', ['-C', root, 'ls-files', '-v'], { encoding: 'utf8' });
	if (r.status !== 0) {
		if (!required) return [];
		console.error(`generalization-audit: not a git checkout (or git failed): ${root}`);
		process.exit(2);
	}
	// Submodules appear as a single gitlink entry; the submodule scans itself when the
	// workspace names it, so skipping directories here avoids reading a whole tree twice.
	const skipped = new Set();
	const files = r.stdout
		.split('\n')
		.filter(Boolean)
		.map((line) => {
			const file = line.slice(2);
			if (line[0] === 'S' || line[0] === 's') skipped.add(file);
			return file;
		});
	SKIP_WORKTREE.set(root, skipped);
	return files;
}

function readPublished(root, file) {
	if (!SKIP_WORKTREE.get(root)?.has(file)) return readFileSync(resolve(root, file), 'utf8');
	const r = spawnSync('git', ['-C', root, 'show', `:${file}`], { encoding: 'utf8' });
	if (r.status !== 0) throw new Error(`git show :${file} failed`);
	return r.stdout;
}

const EXACT = new Map(FORBIDDEN.filter((r) => r.mode === 'exact').map((r) => [r.digest, r.what]));
const PREFIX = FORBIDDEN.filter((r) => r.mode === 'prefix').map((r) => [r.length, r.digest, r.what]);

const ALLOW_BY_FILE = new Map();
for (const rule of ALLOW) {
	const words = ALLOW_BY_FILE.get(rule.file) ?? new Set();
	for (const word of rule.words) words.add(word);
	ALLOW_BY_FILE.set(rule.file, words);
}

const PATTERN_ALLOW_BY_FILE = new Map();
for (const rule of PATTERN_ALLOW) {
	const ids = PATTERN_ALLOW_BY_FILE.get(rule.file) ?? new Set();
	for (const id of rule.ids) ids.add(id);
	PATTERN_ALLOW_BY_FILE.set(rule.file, ids);
}

/** A word, with hyphens kept so a compound name stays one token. */
const WORD = /[A-Za-z0-9_]+(?:-[A-Za-z0-9_]+)*/g;

/**
 * No stored term contains more than one hyphen, so only one- and two-part slices can
 * match. Raise this if a longer term is ever added, or it will silently stop matching.
 */
const MAX_TERM_PARTS = 2;

/** The hyphen-delimited slices of a word that could be a term: a-b-c -> a, a-b, b, b-c, c. */
function slices(word) {
	const parts = word.split('-');
	const out = [];
	for (let i = 0; i < parts.length; i += 1) {
		for (let n = 1; n <= MAX_TERM_PARTS && i + n <= parts.length; n += 1) {
			out.push(parts.slice(i, i + n).join('-'));
		}
	}
	return out;
}

/** Forbidden terms in one line, minus the words this file is allowed to contain. */
function findTerms(line, allowWords) {
	const found = new Map();
	for (const match of line.matchAll(WORD)) {
		const word = match[0].toLowerCase();
		if (allowWords.has(digest(word))) continue;
		for (const slice of slices(word)) {
			if (allowWords.has(digest(slice))) continue;
			const exact = EXACT.get(digest(slice));
			if (exact) found.set(slice, exact);
			// A prefix term stands for a `foo\w*` pattern, and `\w` never spans a hyphen,
			// so it is compared against single segments only. Applied to a compound it
			// would flag an allowed name's versioned form in a lockfile URL as a new term.
			if (slice.includes('-')) continue;
			for (const [length, wanted, what] of PREFIX) {
				if (slice.length >= length && digest(slice.slice(0, length)) === wanted) found.set(slice, what);
			}
		}
	}
	return found;
}

const targets = [
	...trackedFiles(ROOT).map((file) => ({ root: ROOT, file })),
	...extraRoots.flatMap((root) =>
		trackedFiles(root, { required: false })
			.filter((file) => !OPERATIONAL.some((rule) => rule.test(file)))
			.map((file) => ({ root, file })),
	),
];

const hits = [];
for (const { root, file } of targets) {
	if (SKIP_EXT.has(extname(file))) continue;
	let text;
	try {
		text = readPublished(root, file);
	} catch {
		continue; // unreadable, a directory (gitlink), or binary — nothing to leak in text form
	}
	const allowWords = ALLOW_BY_FILE.get(file) ?? new Set();
	const allowShapes = PATTERN_ALLOW_BY_FILE.get(file) ?? new Set();
	const lines = text.split('\n');
	for (let i = 0; i < lines.length; i += 1) {
		const line = lines[i];
		for (const [term, what] of findTerms(line, allowWords)) {
			hits.push({ file, line: i + 1, term, what, text: line.trim().slice(0, 160) });
		}
		for (const rule of PATTERNS) {
			if (rule.rootOnly && root !== ROOT) continue;
			if (allowShapes.has(rule.id)) continue;
			const match = rule.re.exec(line);
			if (match) {
				hits.push({ file, line: i + 1, term: match[0], what: rule.what, text: line.trim().slice(0, 160) });
			}
		}
	}
}

if (asJson) {
	console.log(JSON.stringify({ ok: hits.length === 0, hits }, null, 2));
} else if (hits.length === 0) {
	console.log('✓ generalization audit passed — nothing private is named in the source.');
} else {
	console.log(`✗ generalization audit failed — ${hits.length} hit(s)\n`);
	for (const hit of hits) {
		console.log(`  ${hit.file}:${hit.line}  "${hit.term}" (${hit.what})`);
		console.log(`      ${hit.text}`);
	}
	console.log('\nReplace it with product-neutral wording, or — if the mention is legitimate — add it to ALLOW or PATTERN_ALLOW with the reason.');
}

process.exit(hits.length === 0 ? 0 : 1);
