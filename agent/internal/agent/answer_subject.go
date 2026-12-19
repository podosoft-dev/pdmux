package agent

import (
	"bytes"
	"context"
	"encoding/json"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"unicode"
	"unicode/utf8"

	"github.com/podosoft-dev/pdmux/agent/internal/activity"
	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
	"github.com/podosoft-dev/pdmux/agent/internal/sys"
)

// answerFolder is the folder the AI CLI works in: its process's current
// directory. "" when the agent cannot tell, and then no file is placed.
var answerFolder = func(ctx context.Context, pid int) string {
	if pid <= 0 {
		return ""
	}
	return sys.ProcessDir(ctx, pid)
}

// What a dialog of Claude Code 2.1.347 shows of its subject, measured
// 2026-12-15 with two dialogs queued (a main turn's and a subagent's):
//
//   - The screen shows the EARLIER dialog while the agent's record holds the
//     LATER ask (the record keeps the last PermissionRequest), and after the
//     first is answered the record can hold no ask while the second is open.
//     So the id of the record's ask does not say which dialog is on the screen.
//   - Queued dialogs carry a counter at the end of the title line (`1 of 2`).
//   - A command sits between two `╌` lines: one short line indented by a space,
//     or lines behind a ` │ ` gutter, HARD-wrapped at the width (a line that
//     fills the width goes on in the next line; a shorter one ends a line).
//   - Write (`Create file`) and Edit (`Edit file`) show the path relative to
//     the CLI's folder on the line after the title.
//   - WebFetch shows `url: <address>` (`https://example.com` as
//     `https://example.com/`), an MCP tool its arguments as `key: <JSON>`.
//   - A question's text is word-wrapped behind a `  │ ` gutter: the space at
//     a break is dropped.
//
// What the model's own text draws inside a dialog (measured 2026-12-15 with a
// Bash description of five lines: a `─` line, `Bash command`, a `╌` line):
//
//   - A description or a command of more than one line goes behind the CLI's
//     ` │ ` gutter, and a one-line description is indented by a space: no text
//     of the model starts a screen line. The dialog's own top rule does.
//   - A command's `1 of 2` is drawn inside the fence like any other text.
//
// ⚠ SIMPLE RULES THAT FAIL TOWARDS A PERSON. Text of the ask that could pass for
// a part of the dialog (a box-drawing character, a counter, a line that reads
// as a dialog's title or an answer row) is never answered by the AI; a frame
// whose top rule does not start its line, with a counter anywhere, or with a
// second fence or drawn line, is not a dialog the AI answers.
//
// ⚠ A KEY IS PRESSED ONLY ON THE DIALOG THAT WAS JUDGED. Its subject must read
// as the ask's whole subject; one shown in part, or a kind of dialog whose
// subject was never measured, is not a match.

var (
	dialogCounter = regexp.MustCompile(`\b\d+ of \d+\b`)
	// queueCounter is the CLI's own counter of queued dialogs: the end of the title line.
	queueCounter = regexp.MustCompile(`\s\d+ of \d+$`)
	// dialogTitles are the titles of the measured dialogs, before any ` · `.
	dialogTitles = map[string]bool{"Bash command": true, "Create file": true, "Edit file": true, "Fetch": true, "Tool use": true, "Ask": true, "Ready to code?": true}
	rowLike      = regexp.MustCompile(`^(?:❯\s*)?[1-9]\.\s+\S`)
)

// isBoxDrawing is a character of the Box Drawing or Block Elements blocks: the
// CLI draws its rules, fences and gutters with them.
func isBoxDrawing(r rune) bool { return r >= 0x2500 && r <= 0x259f }

// titleHead is a line's words before any ` · ` and the right-hand notes.
func titleHead(line string) string {
	head, _, _ := strings.Cut(strings.TrimSpace(line), " · ")
	return strings.TrimSpace(strings.SplitN(head, "   ", 2)[0])
}

// drawnLike says what in text could pass for a part of a dialog; "" for nothing.
func drawnLike(text string) string {
	if strings.IndexFunc(text, isBoxDrawing) >= 0 {
		return "a box-drawing character"
	}
	if dialogCounter.MatchString(text) {
		return "a counter like 1 of 2"
	}
	for _, line := range strings.Split(text, "\n") {
		line = strings.TrimSpace(line)
		if dialogTitles[titleHead(line)] {
			return "a line that reads as a dialog's title"
		}
		if rowLike.MatchString(line) {
			return "a line that reads as an answer row"
		}
	}
	return ""
}

// askTexts is all the text of an ask the model wrote: the command, path or
// arguments (and each string inside them), the questions and their options.
func askTexts(ask *protocol.MuxAsk) []string {
	texts := []string{ask.Text}
	var walk func(any)
	walk = func(value any) {
		switch v := value.(type) {
		case string:
			texts = append(texts, v)
		case map[string]any:
			for key, inner := range v {
				texts = append(texts, key)
				walk(inner)
			}
		case []any:
			for _, inner := range v {
				walk(inner)
			}
		}
	}
	var parsed any
	if json.Unmarshal([]byte(ask.Text), &parsed) == nil {
		walk(parsed)
	}
	for _, question := range ask.Questions {
		texts = append(texts, question.Text, deref(question.Header))
		for _, option := range question.Options {
			texts = append(texts, option.Label, deref(option.Description))
		}
	}
	return texts
}

// ungutter is a body line without the CLI's gutter (` │ `, `  │ `).
func ungutter(line string) string {
	for _, gutter := range []string{" │ ", "  │ "} {
		if rest, ok := strings.CutPrefix(line, gutter); ok {
			return rest
		}
	}
	if line == " │" || line == "  │" {
		return ""
	}
	return line
}

// dialogFrame is the dialog above its rows: its title, the lines between the
// title and the first row, and the width of the rule above it.
type dialogFrame struct {
	title string
	body  []string
	width int
}

func isRule(line string, mark rune) bool {
	trimmed := strings.TrimSpace(line)
	if utf8.RuneCountInString(trimmed) < 10 {
		return false
	}
	for _, r := range trimmed {
		if r != mark {
			return false
		}
	}
	return true
}

// frameOf finds the rule of mark above the first row (`─`; a plan's `▔`) and
// the lines below it. The nearest rule must start its line: a rule drawn by
// the model's text never does, so an indented one is no dialog's top.
func frameOf(lines []string, rows dialogRows, mark rune) (dialogFrame, bool) {
	if rows.top <= 0 || rows.top > len(lines) {
		return dialogFrame{}, false
	}
	for i := rows.top - 1; i >= 0 && i >= rows.top-80; i-- {
		if !isRule(lines[i], mark) {
			continue
		}
		if !strings.HasPrefix(lines[i], string(mark)) {
			return dialogFrame{}, false
		}
		frame := dialogFrame{width: utf8.RuneCountInString(strings.TrimRight(lines[i], " "))}
		for _, line := range lines[i+1 : rows.top] {
			if strings.TrimSpace(line) == "" {
				continue
			}
			if frame.title == "" {
				frame.title = strings.TrimSpace(line)
				continue
			}
			frame.body = append(frame.body, line)
		}
		return frame, frame.title != ""
	}
	return dialogFrame{}, false
}

// planFrame is a plan's dialog as Claude Code 2.1.353 draws it (2026-12-19): a
// `─` rule where earlier ones drew `▔`, the title, the plan, and a second `─` rule
// with the question and the rows below it. A rule the plan's own text draws is
// indented, so it is neither.
func planFrame(lines []string, rows dialogRows) (dialogFrame, bool) {
	below, ok := frameOf(lines, rows, '─')
	if !ok || below.title != "Would you like to proceed?" || len(below.body) != 0 {
		return dialogFrame{}, false
	}
	var rules []int
	for i := rows.top - 1; i >= 0 && len(rules) < 2; i-- {
		if isRule(lines[i], '─') && strings.HasPrefix(lines[i], "─") {
			rules = append(rules, i)
		}
	}
	if len(rules) < 2 {
		return dialogFrame{}, false
	}
	plan := dialogFrame{width: below.width}
	for _, line := range lines[rules[1]+1 : rules[0]] {
		switch {
		case strings.TrimSpace(line) == "":
		case plan.title == "":
			plan.title = strings.TrimSpace(line)
		default:
			plan.body = append(plan.body, line)
		}
	}
	return plan, plan.titled("Ready to code?")
}

// counted is whether a counter (`1 of 2`, `2 of 2`) shows anywhere in the
// frame: queued dialogs, or text that looks like them. Either way a person's.
func (f dialogFrame) counted() bool {
	if dialogCounter.MatchString(f.title) {
		return true
	}
	for _, line := range f.body {
		if dialogCounter.MatchString(line) {
			return true
		}
	}
	return false
}

// queued is whether the frame's one counter is the CLI's own, at the end of
// its title line: more dialogs wait behind this one (measured 2026-12-15, two
// Bash calls of one message: `1 of 2`, then `2 of 2`). A counter anywhere else
// is text that looks like one.
func (f dialogFrame) queued() bool {
	at := queueCounter.FindStringIndex(f.title)
	if at == nil || dialogCounter.MatchString(f.title[:at[0]]) {
		return false
	}
	for _, line := range f.body {
		if dialogCounter.MatchString(line) {
			return false
		}
	}
	return true
}

// queuedDialog is whether the permission dialog on the screen is one of a
// queue (queued): the one key that answers it opens the next at once.
func queuedDialog(lines []string, rows dialogRows) bool {
	frame, ok := frameOf(lines, rows, '─')
	return ok && frame.queued()
}

// drawn says what in the frame the CLI did not draw as a dialog's own: a
// box-drawing character in the title or outside the fences and the gutter, a
// line that reads as a title or an answer row, fences other than one pair.
func (f dialogFrame) drawn() string {
	if strings.IndexFunc(f.title, isBoxDrawing) >= 0 {
		return "a box-drawing character in its title"
	}
	fences := 0
	for _, line := range f.body {
		line = strings.TrimRight(line, " ")
		if isRule(line, '╌') && strings.HasPrefix(line, "╌") {
			fences++
			continue
		}
		if why := drawnLike(ungutter(line)); why != "" {
			return why
		}
	}
	if fences != 0 && fences != 2 {
		return "more fences than one pair"
	}
	return ""
}

// titled is whether the title, before any ` · ` and the right-hand notes, is name.
func (f dialogFrame) titled(names ...string) bool {
	head, _, _ := strings.Cut(f.title, " · ")
	head = strings.TrimSpace(strings.SplitN(head, "   ", 2)[0])
	for _, name := range names {
		if head == name {
			return true
		}
	}
	return false
}

// fenced are the body lines between the first two `╌` lines.
func (f dialogFrame) fenced() ([]string, bool) {
	start := -1
	for i, line := range f.body {
		if !isRule(line, '╌') {
			continue
		}
		if start < 0 {
			start = i
			continue
		}
		return f.body[start+1 : i], i > start+1
	}
	return nil, false
}

// cells is a line's width on the screen: a wide character takes two.
func cells(line string) int {
	width := 0
	for _, r := range line {
		width++
		if r >= 0x1100 && (r <= 0x115f || r >= 0x2e80 && r <= 0xa4cf || r >= 0xac00 && r <= 0xd7a3 || r >= 0xf900 && r <= 0xfaff || r >= 0xfe30 && r <= 0xfe4f || r >= 0xff00 && r <= 0xff60 || r >= 0xffe0 && r <= 0xffe6 || r >= 0x1f300 && r <= 0x1faff || r >= 0x20000 && r <= 0x3fffd) {
			width++
		}
	}
	return width
}

// commandIs is whether the fenced lines show exactly command. The lines,
// without the CLI's gutter, joined, are the command character for character;
// between two lines the command has a line break, or the CLI wrapped it in a
// way it was measured to (FACTS2.md §3): a hard wrap fills the width, a word
// wrap keeps the space at the start of the next line. Any other line end could
// hide a space or a line break: not a match. Never compared without whitespace.
func commandIs(lines []string, width int, command string) bool {
	var bodies []string
	switch {
	case len(lines) > 0 && strings.HasPrefix(lines[0], " │"):
		for _, line := range lines {
			line = strings.TrimRight(line, " ")
			switch {
			case line == " │":
				bodies = append(bodies, "")
			case strings.HasPrefix(line, " │ "):
				bodies = append(bodies, strings.TrimPrefix(line, " │ "))
			default:
				return false
			}
		}
	case len(lines) == 1 && strings.HasPrefix(lines[0], " ") && cells(strings.TrimRight(lines[0], " ")) < width-1:
		bodies = []string{strings.TrimPrefix(strings.TrimRight(lines[0], " "), " ")}
	default:
		return false
	}
	rest := command
	for i, body := range bodies {
		var ok bool
		if rest, ok = strings.CutPrefix(rest, body); !ok {
			return false
		}
		if i == len(bodies)-1 {
			break
		}
		if next, broke := strings.CutPrefix(rest, "\n"); broke {
			rest = next
			continue
		}
		hard := cells(strings.TrimRight(lines[i], " ")) >= width-1
		if !hard && !strings.HasPrefix(bodies[i+1], " ") {
			return false
		}
	}
	return rest == ""
}

// fileTools are the tools whose ask names a file they write.
var fileTools = map[string][]string{"Write": {"Create file"}, "Edit": {"Edit file"}, "MultiEdit": {"Edit file"}}

func sameURL(shown, asked string) bool {
	a, errA := url.Parse(shown)
	b, errB := url.Parse(asked)
	if errA != nil || errB != nil || a.Host == "" || b.Host == "" {
		return false
	}
	for _, u := range []*url.URL{a, b} {
		if u.Path == "" {
			u.Path = "/"
		}
	}
	return a.String() == b.String()
}

// argumentLines are an MCP tool's arguments as its dialog shows them: one
// `key: <JSON>` line each, in the order sent; false for anything but a flat
// object of plain values.
func argumentLines(text string) ([]string, bool) {
	decoder := json.NewDecoder(strings.NewReader(text))
	decoder.UseNumber()
	if token, err := decoder.Token(); err != nil || token != json.Delim('{') {
		return nil, false
	}
	var lines []string
	for decoder.More() {
		key, err := decoder.Token()
		name, ok := key.(string)
		if err != nil || !ok {
			return nil, false
		}
		var value json.RawMessage
		if decoder.Decode(&value) != nil || len(value) == 0 || value[0] == '{' || value[0] == '[' {
			return nil, false
		}
		var plain any
		if json.Unmarshal(value, &plain) != nil {
			return nil, false
		}
		var shown bytes.Buffer
		encoder := json.NewEncoder(&shown)
		encoder.SetEscapeHTML(false)
		if encoder.Encode(plain) != nil {
			return nil, false
		}
		lines = append(lines, name+": "+strings.TrimSuffix(shown.String(), "\n"))
	}
	return lines, true
}

func collapse(text string) string { return strings.Join(strings.Fields(text), " ") }

// dialogIsAsk refuses unless the dialog on the screen shows the ask's whole
// subject. A permission dialog may have others queued behind it (queued); any
// other counter, or one on another kind of dialog, is a person's.
func dialogIsAsk(lines []string, rows dialogRows, ask *protocol.MuxAsk, folder string) error {
	other := refuse("ANSWER_SUBJECT", "The dialog on the screen is not the one the AI judged, or shows it only in part; a person answers")
	if ask == nil || ask.Truncated != nil && *ask.Truncated {
		return other
	}
	mark := '─'
	if ask.Kind == activity.AskPlan {
		mark = '▔' // a plan's box; the `─` rule inside it is its own
	}
	frame, ok := frameOf(lines, rows, mark)
	if !ok && ask.Kind == activity.AskPlan {
		frame, ok = planFrame(lines, rows)
	}
	if !ok {
		return cutDialog(lines, rows, ask, folder, other)
	}
	if frame.counted() && (ask.Kind != activity.AskPermission || !frame.queued()) {
		return refuse("ANSWER_QUEUED", "More than one question of the CLI may be open (the dialog shows a counter); a person answers")
	}
	if ask.Kind == activity.AskPlan {
		// The plan is drawn as markdown and its file path is cut; its rows,
		// all known plan words, are what tells this dialog (answerRow).
		return nil
	}
	for _, text := range askTexts(ask) {
		if why := drawnLike(text); why != "" {
			return refuse("ANSWER_DRAWN", "The question holds %s, which could pass for the dialog's own; a person answers", why)
		}
	}
	if why := frame.drawn(); why != "" {
		return refuse("ANSWER_DRAWN", "The dialog shows %s, which the CLI does not draw there; a person answers", why)
	}
	switch ask.Kind {
	case activity.AskQuestion:
		if len(ask.Questions) != 1 || !frame.titled("Ask") {
			return other
		}
		var shown []string
		for _, line := range frame.body {
			line = strings.TrimSpace(line)
			shown = append(shown, strings.TrimSpace(strings.TrimPrefix(line, "│")))
		}
		if len(shown) == 0 || collapse(strings.Join(shown, " ")) != collapse(ask.Questions[0].Text) {
			return other
		}
		return nil
	case activity.AskPermission:
	default:
		return other
	}
	tool := deref(ask.Tool)
	switch {
	case tool == "Bash":
		fenced, ok := frame.fenced()
		if !ok || !frame.titled("Bash command") {
			return other
		}
		if !commandIs(fenced, frame.width, strings.TrimRight(ask.Text, " \t\r\n")) {
			return other
		}
	case fileTools[tool] != nil:
		if !frame.titled(fileTools[tool]...) || len(frame.body) == 0 || !drawnPathIs(frame.body[0], ask.Text, folder, frame.width) {
			return other
		}
	case tool == "WebFetch":
		var input struct {
			URL string `json:"url"`
		}
		fenced, ok := frame.fenced()
		if !ok || !frame.titled("Fetch") || json.Unmarshal([]byte(ask.Text), &input) != nil || len(fenced) == 0 {
			return other
		}
		// A url line that fills the width may go on in the next: a person's.
		if cells(strings.TrimRight(fenced[0], " ")) >= frame.width-1 {
			return other
		}
		if shown, found := strings.CutPrefix(strings.TrimSpace(fenced[0]), "url: "); !found || !sameURL(shown, input.URL) {
			return other
		}
	case strings.HasPrefix(tool, "mcp__"):
		fenced, ok := frame.fenced()
		want, flat := argumentLines(ask.Text)
		if !ok || !flat || !frame.titled("Tool use") || len(fenced) != len(want) {
			return other
		}
		for i, line := range fenced {
			if cells(strings.TrimRight(line, " ")) >= frame.width-1 || strings.TrimPrefix(strings.TrimRight(line, " "), " ") != want[i] {
				return other
			}
		}
	default:
		return other
	}
	return nil
}

// homeFolder and systemFolders bound where the AI may allow a write at all.
var (
	homeFolder    = os.UserHomeDir
	systemFolders = []string{"/bin", "/boot", "/dev", "/etc", "/lib", "/lib32", "/lib64", "/libx32", "/opt", "/proc", "/root", "/run", "/sbin", "/snap", "/srv", "/sys", "/usr", "/var", "/Applications", "/Library", "/System", "/private", "/Volumes"}
)

// folderForWrites refuses a CLI folder the AI may not allow any write in: the
// home folder, a folder that holds it, the root and the folders right below
// it, and anything under the system's own folders.
func folderForWrites(root string) bool {
	if home, err := homeFolder(); err == nil && home != "" {
		if real, err := filepath.EvalSymlinks(home); err == nil {
			home = real
		}
		if rel, err := filepath.Rel(root, home); err == nil && (rel == "." || !strings.HasPrefix(rel, "..")) {
			return false
		}
	}
	if filepath.Dir(root) == root || filepath.Dir(filepath.Dir(root)) == filepath.Dir(root) {
		return false
	}
	for _, system := range systemFolders {
		if root == system || strings.HasPrefix(root, system+string(filepath.Separator)) {
			return false
		}
	}
	return true
}

// realPath follows the links of path's deepest part that exists and keeps
// the rest; false for a link that leads nowhere (a write would follow it).
func realPath(path string) (string, bool) {
	rest := ""
	for at := path; ; {
		if resolved, err := filepath.EvalSymlinks(at); err == nil {
			return filepath.Join(resolved, rest), true
		}
		if _, err := os.Lstat(at); err == nil {
			return "", false
		}
		parent := filepath.Dir(at)
		if parent == at {
			return "", false
		}
		rest = filepath.Join(filepath.Base(at), rest)
		at = parent
	}
}

// writableForAI refuses a write the AI may not allow: anything but a file
// inside the CLI's folder, after following links. ONE RULE, NO LIST: any part
// of the path below the folder that begins with a dot (.git, .env, .claude,
// .vscode, .config …) is a person's, so is every write when the folder is the
// home or a system folder, and a file with more than one hard link (its other
// name may be anywhere).
//
// ⚠ ITS OWN CODE FOR A FILE OUTSIDE THE FOLDER (ANSWER_OUTSIDE), AND FOR NOTHING
// ELSE. The server answers that one with a refusal that names the folder, and the
// turn goes on; every other reason is ANSWER_PATH, a person's. Neither is pressed.
func writableForAI(folder, path string) error {
	no := func(what string) error {
		return refuse("ANSWER_PATH", "The AI may allow a write only inside the session's working folder, and not %s; a person answers", what)
	}
	if folder == "" || path == "" {
		return no("where the agent cannot tell the folder")
	}
	if !filepath.IsAbs(path) {
		path = filepath.Join(folder, path)
	}
	root, err := filepath.EvalSymlinks(folder)
	if err != nil {
		return no("where the agent cannot read the folder")
	}
	if !folderForWrites(root) {
		return no("when that folder is the home folder or a system folder")
	}
	target, ok := realPath(filepath.Clean(path))
	if !ok {
		return no("through a link that leads nowhere")
	}
	rel, err := filepath.Rel(root, target)
	if err != nil || rel == "." {
		return no("where the path names no file in it")
	}
	if rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
		return refuse("ANSWER_OUTSIDE", "The AI may allow a write only inside the session's working folder, and not to a file outside it; nothing is pressed")
	}
	for _, part := range strings.Split(rel, string(filepath.Separator)) {
		if strings.IndexFunc(part, unicode.IsControl) >= 0 {
			return no("to a name with control characters")
		}
		if strings.HasPrefix(part, ".") {
			return no("to " + part + ", a name that begins with a dot")
		}
	}
	if info, err := os.Lstat(target); err == nil {
		if links, known := hardLinks(info); !known || links > 1 {
			return no("to a file with more than one hard link")
		}
	}
	return nil
}

// personSees refuses a person's answer sent through pdmux (keys naming an ask)
// when the dialog on the screen may be another: the same frame and counter
// check as the AI's, where the CLI's profile knows the rows. With two dialogs
// queued the page shows the record's ask while the keys would land on the
// other dialog (measured: the record holds the later, the screen the earlier).
func (d dispatcher) personSees(seen dispatchLook) error {
	answers := d.answersOf(seen.profile())
	if answers == nil || seen.activity.Ask == nil {
		return nil
	}
	rows, ok := readRows(seen.screen.Lines, answers.Cursor)
	if !ok {
		return nil
	}
	mark := '─'
	if seen.activity.Ask.Kind == activity.AskPlan {
		mark = '▔'
	}
	frame, found := frameOf(seen.screen.Lines, rows, mark)
	if !found || frame.counted() {
		return refuse("ASK_IN_TERMINAL", "The dialog on the screen may not be the question you were shown (more than one may be open); answer it in the terminal")
	}
	return nil
}

// What a Bash dialog taller than the terminal shows (Claude Code 2.1.347,
// 2026-12-15, a 20-line heredoc at 30 rows): the screen begins inside the
// command, behind the ` │ ` gutter; the dialog's rule, its title (and any
// `1 of 2`) and the top fence are above the screen; the bottom fence, the
// question and the rows follow, and below the rows the CLI says ` ↑ 4 more lines`.
var moreLines = regexp.MustCompile(`^\s*↑ \d+ more lines?$`)

// What a Write or Edit dialog taller than the terminal shows (Claude Code 2.1.353,
// 2026-12-19, at 110 and 80 columns by 24 rows): the end of the file's content or of
// the change, each line behind its number (`  45 word 45`, ` 45 +word`), the bottom
// fence, `Do you want to create <name>?` (`overwrite` for a file that is there, `make
// this edit to` for an Edit; the file's own name, never its folder), the rows and
// ` ↑ N more lines`. With one to three lines cut the title, the path and the top fence
// are still there, under no rule.
var (
	contentLine   = regexp.MustCompile(`^ +\d+(?: |$)`)
	fileQuestions = map[string][]string{"Write": {"create", "overwrite"}, "Edit": {"make this edit to"}}
)

// cutDialog is the refusal for a dialog with no frame above its rows. Two forms
// are told apart (ANSWER_PARTIAL): a Bash dialog whose visible part is exactly the
// END of the judged command, from the start of one of its lines, and a Write or
// Edit dialog whose question names the judged file (cutFileDialog). On them the
// agent presses a refusal and never an allow (ask_press.go).
//
// ⚠ ONLY ON THE RIGHT DIALOG. Every screen line above the bottom fence is a
// line of the command (no rule, no title, no other fence); between that fence
// and the rows only the CLI's question; one `↑ N more lines` below the rows;
// no counter on the screen. Anything else is `other`, a person's. A visible
// part that starts inside a line of the command, or the whole command, is no
// end of it. Never seen: a dialog that shows the BEGINNING of a command; it
// is a person's.
func cutDialog(lines []string, rows dialogRows, ask *protocol.MuxAsk, folder string, other error) error {
	tool := deref(ask.Tool)
	if ask.Kind != activity.AskPermission || tool != "Bash" && fileQuestions[tool] == nil || rows.top <= 0 || rows.top > len(lines) {
		return other
	}
	for _, text := range askTexts(ask) {
		if why := drawnLike(text); why != "" {
			return refuse("ANSWER_DRAWN", "The question holds %s, which could pass for the dialog's own; a person answers", why)
		}
	}
	questions := []string{"Do you want to proceed?"}
	if tool != "Bash" {
		questions = nil
		for _, what := range fileQuestions[tool] {
			questions = append(questions, "Do you want to "+what+" "+filepath.Base(ask.Text)+"?")
		}
	}
	fence, asked := -1, false
	for i := rows.top - 1; i >= 0; i-- {
		line := strings.TrimRight(lines[i], " ")
		if line == "" || slices.Contains(questions, strings.TrimSpace(line)) {
			asked = asked || line != ""
			continue
		}
		if isRule(line, '╌') && strings.HasPrefix(line, "╌") {
			fence = i
		}
		break
	}
	if fence < 0 {
		return other
	}
	marks := 0
	for i, line := range lines {
		if dialogCounter.MatchString(line) {
			return other
		}
		if moreLines.MatchString(strings.TrimRight(line, " ")) {
			if i <= rows.top {
				return other
			}
			marks++
		}
	}
	if marks != 1 {
		return other
	}
	shown := lines[:fence]
	if tool != "Bash" {
		if !asked || !cutFileDialog(shown, tool, ask.Text, folder) {
			return other
		}
		return refuse("ANSWER_PARTIAL", "The dialog shows only the end of what is written to the file; nothing but a refusal is pressed on it")
	}
	for _, line := range shown {
		if line = strings.TrimRight(line, " "); line != " │" && !strings.HasPrefix(line, " │ ") {
			return other
		}
	}
	command := strings.TrimRight(ask.Text, " \t\r\n")
	width := utf8.RuneCountInString(strings.TrimRight(lines[fence], " "))
	for at := strings.IndexByte(command, '\n'); at >= 0; {
		if commandIs(shown, width, command[at+1:]) {
			return refuse("ANSWER_PARTIAL", "The dialog shows only the end of the command; nothing but a refusal is pressed on it")
		}
		next := strings.IndexByte(command[at+1:], '\n')
		if next < 0 {
			break
		}
		at += next + 1
	}
	return other
}

// cutFileDialog is whether shown, the screen above the bottom fence, is the end of a
// Write or Edit dialog for path: lines of content, each with its number or going on
// from the one above, after what the cut left of the dialog's head. The content is
// not compared: the ask holds the path alone. The question below names the file, and
// a refusal is all that is ever pressed here.
func cutFileDialog(shown []string, tool, path, folder string) bool {
	for i, line := range shown[:min(3, len(shown))] {
		if !isRule(line, '╌') || !strings.HasPrefix(line, "╌") {
			continue
		}
		if i > 0 && !drawnPathIs(shown[i-1], path, folder, cells(strings.TrimRight(line, " "))) {
			return false
		}
		if i > 1 && !(dialogFrame{title: shown[0]}).titled(fileTools[tool]...) {
			return false
		}
		shown = shown[i+1:]
		break
	}
	numbered := false
	for _, line := range shown {
		line = strings.TrimRight(line, " ")
		if line != "" && !strings.HasPrefix(line, " ") || strings.HasPrefix(line, " │") {
			return false
		}
		numbered = numbered || contentLine.MatchString(line)
	}
	return numbered
}

// drawnPathIs is whether line, the one below a Write or Edit dialog's title, shows
// path: whole, so not up to the dialog's edge, and relative to the CLI's folder
// unless it is absolute.
func drawnPathIs(line, path, folder string, width int) bool {
	if cells(strings.TrimRight(line, " ")) >= width-1 {
		return false
	}
	shown := strings.TrimSpace(line)
	if shown == "" {
		return false
	}
	if !filepath.IsAbs(shown) {
		if folder == "" {
			return false
		}
		shown = filepath.Join(folder, shown)
	}
	return filepath.Clean(shown) == filepath.Clean(path)
}
