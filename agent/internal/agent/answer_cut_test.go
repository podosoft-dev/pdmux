package agent

import (
	"context"
	"strings"
	"testing"
	"time"

	"github.com/podosoft-dev/pdmux/agent/internal/protocol"

	"github.com/podosoft-dev/pdmux/agent/internal/activity"
)

// cutCommand is the command of the recorded cut dialog (cl347-answer-c-cut-bash):
// its first lines are above the screen.
const cutCommand = "set -e\ngit switch --no-track -c pdmux/2 main\ncat >> calc.py <<'E'\n\ndef multiply(a, b):\n    \"\"\"Return a * b.\"\"\"\n    return a * b\n" +
	"E\npython3 - <<'E'\np='test_calc.py'\ns=open(p).read()\ns=s.replace(\"import add\\n\",\"import add, multiply\\n\")\n" +
	"s=s.replace(\"(add(2, 3), 5)\\n\",\"\"\"(add(2, 3), 5)\n\n    def test_multiply(self):\n        self.assertEqual(multiply(4, 3), 12)\n" +
	"        self.assertEqual(multiply(-2, 5), -10)\n\"\"\")\nopen(p,'w').write(s)\nE\ngit diff\n./test.sh\ngit add calc.py test_calc.py\n" +
	"git commit -q -m \"Add a multiply function\n\nRefs: the issue\"\ngit status -sb; git log --oneline -3"

func TestAnswerCutDialog(t *testing.T) {
	profile := activity.Builtin()[0].Answers
	code := func(t *testing.T, lines []string, text string) string {
		t.Helper()
		look := dialogLook("permission", "occ-1", lines)
		tool := "Bash"
		look.activity.Ask.Tool, look.activity.Ask.Text = &tool, text
		rows, ok := readRows(lines, profile.Cursor)
		if !ok {
			t.Fatal("rows not read")
		}
		got, _ := codeOf(dialogIsAsk(lines, rows, look.activity.Ask, ""))
		return got
	}
	screen := func(t *testing.T) []string { return recordedDialog(t, "c-cut-bash") }
	with := func(lines []string, at int, add ...string) []string {
		out := append([]string{}, lines[:at]...)
		return append(append(out, add...), lines[at:]...)
	}

	t.Run("[TC-PDAGENT-384] the recorded cut dialog is the end of the judged command, and only that is ANSWER_PARTIAL", func(t *testing.T) {
		if got := code(t, screen(t), cutCommand); got != "ANSWER_PARTIAL" {
			t.Fatalf("the recorded cut dialog: %q", got)
		}
		lines := screen(t)
		cases := map[string]struct {
			lines []string
			text  string
		}{
			// The visible part also fits a command that goes on before it on the same line.
			"joined to the line above": {lines, strings.Replace(cutCommand, "a * b\nE\npython3", "a * b E\npython3", 1)},
			"inside a line, no break":  {lines, "rm -rf ~; E\n" + cutCommand[strings.Index(cutCommand, "python3"):]},
			"the whole command":        {lines, cutCommand[strings.Index(cutCommand, "E\npython3"):]},
			"another end":              {lines, cutCommand + "\nrm -rf ~"},
			"a counter on the screen":  {append(append([]string{}, lines[:29]...), lines[29]+" · 1 of 2"), cutCommand},
			// The fence of a short command holds one plain line: with no title above, it could be any command's.
			"a single plain line":     {append([]string{" ./test.sh"}, lines[20:]...), "rm -rf ~\n./test.sh"},
			"a second frame above":    {with(lines, 0, strings.Repeat("─", 100), " Bash command", strings.Repeat("╌", 100)), cutCommand},
			"a line of no gutter":     {with(lines, 0, "  ./other.sh"), cutCommand},
			"no more-lines mark":      {append(append([]string{}, lines[:28]...), lines[29]), cutCommand},
			"two more-lines marks":    {with(lines, 29, " ↑ 2 more lines"), cutCommand},
			"the mark above the rows": {with(append(append([]string{}, lines[:28]...), lines[29]), 21, " ↑ 4 more lines"), cutCommand},
			"no fence above the rows": {append(append([]string{}, lines[:20]...), lines[21:]...), cutCommand},
		}
		for name, c := range cases {
			if got := code(t, c.lines, c.text); got == "ANSWER_PARTIAL" {
				t.Fatalf("%s: a person's dialog was taken as the judged command's end", name)
			}
		}
	})
}

func TestAnswerCutDialogPress(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	cut := func(t *testing.T) dispatchLook {
		look := dialogLook("permission", "occ-1", recordedDialog(t, "c-cut-bash"))
		tool := "Bash"
		look.activity.Ask.Tool, look.activity.Ask.Text = &tool, cutCommand
		return look
	}
	t.Run("[TC-PDAGENT-385] on a dialog that shows only the end: an allow presses nothing, a refusal goes in", func(t *testing.T) {
		allow := &scripted{looks: []dispatchLook{cut(t)}}
		_, err := quick().run(ctx, allow, answerOf("allow", nil))
		codeIs(t, err, "ANSWER_PARTIAL")
		if len(allow.writes) != 0 {
			t.Fatalf("an allow pressed %q", allow.writes)
		}
		refused := &scripted{looks: []dispatchLook{cut(t), at("idle", "claude")}}
		short, stop := context.WithTimeout(ctx, 200*time.Millisecond)
		defer stop()
		_, err = quick().run(short, refused, answerOf("refuse", func(c *protocol.AgentDispatch) { c.Text = "Keep each command short." }))
		if code, _ := codeOf(err); code == "ANSWER_PARTIAL" || len(refused.writes) == 0 || !strings.Contains(refused.writes[0], "escape") {
			t.Fatalf("the refusal: %v, writes %q", err, refused.writes)
		}
	})
}
