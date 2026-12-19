package agent

import (
	"context"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/podosoft-dev/pdmux/agent/internal/activity"
	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
)

// cutFile is a Write or Edit dialog taller than its terminal, as Claude Code
// 2.1.353 drew it (2026-12-19), and the tool and file of its ask.
type cutFile struct{ screen, tool, path string }

const cutFolder = "/home/user/practice"

var cutFiles = []cutFile{
	{"write-cut", "Write", cutFolder + "/words.txt"},
	{"write-cut-overwrite", "Write", cutFolder + "/table.py"},
	{"write-cut-long-line", "Write", cutFolder + "/docs/word list.md"},
	{"edit-cut", "Edit", cutFolder + "/table.py"},
	{"edit-cut-header", "Edit", cutFolder + "/table.py"},
}

func (c cutFile) lines(t *testing.T) []string {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join("..", "activity", "testdata", "screens", "cl353-answer-"+c.screen+".txt"))
	if err != nil {
		t.Fatal(err)
	}
	return strings.Split(strings.TrimRight(string(raw), "\n"), "\n")
}

func (c cutFile) look(lines []string) dispatchLook {
	look := dialogLook("permission", "occ-1", lines)
	look.activity.Ask.Tool, look.activity.Ask.Text = &c.tool, c.path
	return look
}

func TestAnswerCutFileDialog(t *testing.T) {
	profile := activity.Builtin()[0].Answers
	code := func(t *testing.T, c cutFile, lines []string) string {
		t.Helper()
		rows, ok := readRows(lines, profile.Cursor)
		if !ok {
			t.Fatalf("%s: rows not read", c.screen)
		}
		got, _ := codeOf(dialogIsAsk(lines, rows, c.look(lines).activity.Ask, cutFolder))
		return got
	}
	with := func(lines []string, at int, add ...string) []string {
		return slices.Insert(slices.Clone(lines), at, add...)
	}

	t.Run("[TC-PDAUTO-454] a Write or an Edit of the judged file that shows only its end is ANSWER_PARTIAL", func(t *testing.T) {
		for _, c := range cutFiles {
			if got := code(t, c, c.lines(t)); got != "ANSWER_PARTIAL" {
				t.Errorf("%s: %q", c.screen, got)
			}
		}
		// What the cut leaves of the dialog's head goes line by line.
		header := cutFiles[4]
		for lines := header.lines(t)[1:]; !strings.HasPrefix(lines[0], " 59"); lines = lines[1:] {
			if got := code(t, header, lines); got != "ANSWER_PARTIAL" {
				t.Errorf("from %q on: %q", lines[0], got)
			}
		}
	})

	t.Run("[TC-PDAUTO-454] any other cut dialog stays a person's", func(t *testing.T) {
		write, edit, header := cutFiles[0], cutFiles[3], cutFiles[4]
		lines := write.lines(t)
		fence := slices.IndexFunc(lines, func(line string) bool { return isRule(line, '\u254c') })
		mark := slices.IndexFunc(lines, func(line string) bool { return moreLines.MatchString(line) })
		if fence < 0 || lines[fence+1] != " Do you want to create words.txt?" || mark < 0 {
			t.Fatalf("the recorded dialog: %q", lines)
		}
		asked := func(question string) []string {
			changed := slices.Clone(lines)
			changed[fence+1] = " " + question
			return changed
		}
		without := func(i int) []string { return slices.Delete(slices.Clone(lines), i, i+1) }
		other := func(c cutFile, tool, path string) cutFile { c.tool, c.path = tool, path; return c }
		head := header.lines(t)
		headed := func(i int, line string) []string {
			changed := slices.Clone(head)
			changed[i] = line
			return changed
		}
		for name, c := range map[string]struct {
			ask   cutFile
			lines []string
		}{
			"another file":                   {other(write, "Write", cutFolder+"/word.txt"), lines},
			"a file whose name goes on":      {other(write, "Write", cutFolder+"/words.txt?"), lines},
			"an Edit's ask, a Write shown":   {other(write, "Edit", write.path), lines},
			"a Write's ask, an Edit shown":   {other(edit, "Write", edit.path), edit.lines(t)},
			"a command's ask":                {other(write, "Bash", "cat words.txt"), lines},
			"a tool never measured":          {other(write, "NotebookEdit", write.path), lines},
			"a command's question":           {write, asked("Do you want to proceed?")},
			"a question never measured":      {write, asked("Do you want to replace words.txt?")},
			"no question":                    {write, without(fence + 1)},
			"no bottom fence":                {write, without(fence)},
			"no more-lines mark":             {write, without(mark)},
			"two more-lines marks":           {write, with(lines, mark, " ↑ 2 more lines")},
			"a counter on the screen":        {write, with(lines, mark+1, " 1 of 2")},
			"a command's gutter above":       {write, with(lines, 0, " │ rm -rf ~")},
			"a line that starts at the edge": {write, with(lines, 3, "$ ./other.sh")},
			"no numbered line":               {write, lines[fence:]},
			"the head of another file":       {header, headed(1, " other.py")},
			"the head of another tool":       {header, headed(0, " Create file")},
			"another frame's end above":      {write, with(lines, 5, strings.Repeat("╌", 110))},
		} {
			if got := code(t, c.ask, c.lines); got == "ANSWER_PARTIAL" || got == "" {
				t.Errorf("%s: %q, want a person", name, got)
			}
		}
	})
}

func TestAnswerCutFileDialogPress(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	before := answerFolder
	answerFolder = func(context.Context, int) string { return cutFolder }
	t.Cleanup(func() { answerFolder = before })
	t.Run("[TC-PDAUTO-454] on a file shown only in part an allow presses nothing and a refusal goes in", func(t *testing.T) {
		for _, c := range cutFiles {
			lines := c.lines(t)
			allow := &scripted{looks: []dispatchLook{c.look(lines)}}
			_, err := quick().run(ctx, allow, answerOf("allow", nil))
			codeIs(t, err, "ANSWER_PARTIAL")
			if len(allow.writes) != 0 {
				t.Fatalf("%s: an allow pressed %q", c.screen, allow.writes)
			}
			refused := &scripted{looks: []dispatchLook{c.look(lines), at("idle", "claude")}}
			short, stop := context.WithTimeout(ctx, 200*time.Millisecond)
			_, err = quick().run(short, refused, answerOf("refuse", func(d *protocol.AgentDispatch) { d.Text = "Write it in smaller pieces." }))
			stop()
			if code, _ := codeOf(err); code == "ANSWER_PARTIAL" || len(refused.writes) == 0 || !strings.Contains(refused.writes[0], "escape") {
				t.Fatalf("%s: the refusal: %v, writes %q", c.screen, err, refused.writes)
			}
		}
	})
}
