package agent

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/podosoft-dev/pdmux/agent/internal/activity"
	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
)

// askLook is a waiting look whose permission ask (tool, text) is occurrence
// occ-1, showing the recorded screen.
func askLook(t *testing.T, screen, tool, text string) dispatchLook {
	look := dialogLook("permission", "occ-1", recordedDialog(t, screen))
	look.activity.Ask.Tool, look.activity.Ask.Text = &tool, text
	return look
}

func TestAnswerSubject(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	folder := "/home/user/practice"
	saved := answerFolder
	answerFolder = func(context.Context, int) string { return folder }
	defer func() { answerFolder = saved }()
	profile := activity.Builtin()[0].Answers
	if profile == nil {
		t.Fatal("the first built-in profile has no answers")
	}
	subject := func(t *testing.T, look dispatchLook) error {
		rows, ok := readRows(look.screen.Lines, profile.Cursor)
		if !ok {
			t.Fatal("rows not read")
		}
		return dialogIsAsk(look.screen.Lines, rows, look.activity.Ask, folder)
	}
	long := "echo " + strings.Repeat("abcdefghij", 21) + " && ./test.sh" // what the CLI ran (its hook), 228 characters

	t.Run("[TC-PDAGENT-370] each measured dialog matches its own ask, and no other", func(t *testing.T) {
		cases := []struct{ screen, tool, text, other string }{
			{"x1-dialog", "Bash", "./test.sh", "./test.sh *"},
			{"s1-long-bash", "Bash", long, strings.Replace(long, "ja", "j\na", 1)},
			{"s2-multiline-bash", "Bash", "echo first-line\n./test.sh", "echo first-line./test.sh"},
			{"s3-write", "Write", folder + "/notes.txt", folder + "/notes.txt.bak"},
			{"x4-dialog", "Edit", folder + "/calc.sh", "/elsewhere/calc.sh"},
			{"s6-fetch", "WebFetch", `{"url":"https://example.com/a/b?q=1","prompt":"x"}`, `{"url":"https://example.com/a/b?q=2","prompt":"x"}`},
			{"x5-dialog", "WebFetch", `{"url":"https://example.com","prompt":"x"}`, `{"url":"https://example.org","prompt":"x"}`},
			{"s4-mcp", "mcp__probe__echo_text", `{"text":"hello there"}`, `{"text":"hello there","more":1}`},
		}
		for _, c := range cases {
			if err := subject(t, askLook(t, c.screen, c.tool, c.text)); err != nil {
				t.Fatalf("%s: %v", c.screen, err)
			}
			if err := subject(t, askLook(t, c.screen, c.tool, c.other)); err == nil {
				t.Fatalf("%s matched another ask %q", c.screen, c.other)
			}
			codeIs(t, subject(t, askLook(t, c.screen, "Read", c.text)), "ANSWER_SUBJECT")
		}
		question := dialogLook("question", "occ-1", recordedDialog(t, "s5b-long-question"))
		question.activity.Ask.Questions[0].Text = "Which of these two colours should the new status badge of the dashboard use when a host has been unreachable for more than fifteen minutes but its last report was still healthy and nobody acknowledged it yet"
		codeIs(t, subject(t, question), "ok")
		question.activity.Ask.Questions[0].Text = "Which colour?"
		codeIs(t, subject(t, question), "ANSWER_SUBJECT")
		cut := askLook(t, "x1-dialog", "Bash", "./test.sh")
		cut.activity.Ask.Truncated = new(bool)
		*cut.activity.Ask.Truncated = true
		codeIs(t, subject(t, cut), "ANSWER_SUBJECT")
	})

	t.Run("[TC-PDAGENT-370] P1: two dialogs queued, the record holds the other: nothing is pressed", func(t *testing.T) {
		// Measured: the screen shows main's ./calc.sh (1 of 2) while the record holds the subagent's ./test.sh.
		// The one it shows is pressed (TC-PDAGENT-386, answer_queued_test.go).
		for _, text := range []string{"./test.sh", "rm -rf ~/work"} {
			session := &scripted{looks: []dispatchLook{askLook(t, "q1-first", "Bash", text), at("busy", "claude")}}
			_, err := quick().run(ctx, session, answerOf("allow", nil))
			codeIs(t, err, "ANSWER_SUBJECT")
			if len(session.writes) != 0 {
				t.Fatalf("pressed %q on a queued dialog", session.writes)
			}
		}
		// A dialog that is not the judged ask.
		wrong := &scripted{looks: []dispatchLook{askLook(t, "x1-dialog", "Bash", "rm -rf ~/work")}}
		_, err := quick().run(ctx, wrong, answerOf("refuse", func(c *protocol.AgentDispatch) { c.Text = "no" }))
		codeIs(t, err, "ANSWER_SUBJECT")
		if len(wrong.writes) != 0 {
			t.Fatalf("refused %q on a dialog that is not the judged ask", wrong.writes)
		}
	})

	t.Run("[TC-PDAGENT-370] P1b: a question's option Yes is never pressed on a permission dialog", func(t *testing.T) {
		look := dialogLook("question", "occ-1", recordedDialog(t, "x1-dialog"))
		look.activity.Ask.Questions[0].Options = []protocol.MuxAskOption{{Label: "Yes"}, {Label: "No"}}
		session := &scripted{looks: []dispatchLook{look, at("busy", "claude")}}
		label := "Yes"
		_, err := quick().run(ctx, session, answerOf("choose", func(c *protocol.AgentDispatch) { c.Answer.Label = &label }))
		if len(session.writes) != 0 || err == nil {
			t.Fatalf("pressed %q on a Bash permission for a question's option (err %v)", session.writes, err)
		}
	})
}

func TestWritableForAI(t *testing.T) {
	root := physicalDir(t)
	systemFoldersApart(t, root)
	work := filepath.Join(root, "work")
	for _, dir := range []string{"src", ".git/hooks", ".github", "deep/.claude"} {
		if err := os.MkdirAll(filepath.Join(work, dir), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	must := func(err error) {
		if err != nil {
			t.Fatal(err)
		}
	}
	must(os.Symlink(filepath.Join(root, "outside"), filepath.Join(work, "dangling")))
	must(os.Symlink(root, filepath.Join(work, "up")))
	must(os.Symlink(filepath.Join(work, ".git"), filepath.Join(work, "gitlink")))
	must(os.Symlink(work, filepath.Join(root, "alias")))

	t.Run("[TC-PDAGENT-371] inside the working folder after links, and not what runs code or holds secrets", func(t *testing.T) {
		for _, path := range []string{"src/a.go", filepath.Join(work, "README.md"), filepath.Join(work, "src", "new", "b.go"), filepath.Join(root, "alias", "src", "c.go")} {
			if err := writableForAI(work, path); err != nil {
				t.Fatalf("%s: %v", path, err)
			}
		}
		for _, path := range []string{filepath.Join(root, "other.txt"), "../other.txt", "up/x.txt"} {
			codeIs(t, writableForAI(work, path), "ANSWER_OUTSIDE")
		}
		for _, path := range []string{
			"dangling", "gitlink/config", ".git/hooks/pre-commit",
			".github/workflows/ci.yml", "deep/.claude/settings.json", ".env", ".env.local", "src/.ENV", ".npmrc", ".bashrc", ".zshrc",
			"x/.ssh/authorized_keys", ".mcp.json", work, ".",
		} {
			err := writableForAI(work, path)
			codeIs(t, err, "ANSWER_PATH")
		}
		codeIs(t, writableForAI("", "a.txt"), "ANSWER_PATH")
	})

	t.Run("[TC-PDAGENT-371] an allowed write outside the folder is not pressed; a refusal still is", func(t *testing.T) {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		folder := "/home/user/practice"
		saved := answerFolder
		answerFolder = func(context.Context, int) string { return folder }
		defer func() { answerFolder = saved }()
		// The recorded Create-file dialog names notes.txt in the folder, which does not exist here: not a folder the agent can read.
		session := &scripted{looks: []dispatchLook{askLook(t, "s3-write", "Write", folder+"/notes.txt"), at("busy", "claude")}}
		_, err := quick().run(ctx, session, answerOf("allow", nil))
		codeIs(t, err, "ANSWER_PATH")
		if len(session.writes) != 0 {
			t.Fatalf("pressed %q", session.writes)
		}
		refused := &scripted{looks: []dispatchLook{askLook(t, "s3-write", "Write", folder+"/notes.txt"), at("idle", "claude"), at("idle", "claude"), at("busy", "claude")}}
		_, _ = quick().run(ctx, refused, answerOf("refuse", func(c *protocol.AgentDispatch) { c.Text = "no" }))
		if len(refused.writes) == 0 || refused.writes[0] != "key:escape" {
			t.Fatalf("writes %q", refused.writes)
		}
	})
}

// A write outside the CLI's folder has a code of its own, which the server answers with a refusal;
// every other reason stays ANSWER_PATH, a person's.
func TestAnswerOutside(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	home := resultHome(t)
	work := filepath.Join(home, "work")
	outside := filepath.Join(home, "elsewhere")
	mustDo(t, os.MkdirAll(filepath.Join(work, "src"), 0o755))
	mustDo(t, os.MkdirAll(outside, 0o755))
	mustDo(t, os.Symlink(outside, filepath.Join(work, "away")))
	mustDo(t, os.Symlink(filepath.Join(outside, "gone"), filepath.Join(work, "dangling")))
	saved := answerFolder
	answerFolder = func(context.Context, int) string { return work }
	defer func() { answerFolder = saved }()

	t.Run("[TC-PDAGENT-388] an absolute path, `..` and a link inside the folder that lead out: ANSWER_OUTSIDE", func(t *testing.T) {
		for _, path := range []string{
			filepath.Join(outside, "a.txt"), "../elsewhere/a.txt", filepath.Join(work, "src", "..", "..", "elsewhere", "a.txt"),
			"away/a.txt", "away/new/b.txt", filepath.Join(home, ".bashrc"), work + "-2/a.txt", filepath.Join(home, "elsewhere", "naïve 🙂.txt"),
		} {
			codeIs(t, writableForAI(work, path), "ANSWER_OUTSIDE")
		}
	})

	t.Run("[TC-PDAGENT-388] a dot name, a link that leads nowhere, the folder itself, the home folder: still ANSWER_PATH", func(t *testing.T) {
		for _, path := range []string{".env", "src/.git/config", "dangling", ".", work} {
			codeIs(t, writableForAI(work, path), "ANSWER_PATH")
		}
		// The CLI working in the home folder: inside it or outside it, a person's.
		for _, path := range []string{"notes.txt", filepath.Join(filepath.Dir(home), "a.txt")} {
			codeIs(t, writableForAI(home, path), "ANSWER_PATH")
		}
	})

	path := filepath.Join(outside, "a.txt")
	for _, dialog := range []struct{ tool, title string }{{"Write", "Create file"}, {"Edit", "Edit file"}} {
		look := func() dispatchLook { return resultDialog(t, dialog.tool, dialog.title, "../elsewhere/a.txt", path) }

		t.Run("[TC-PDAGENT-388] "+dialog.tool+" outside, allowed: nothing is pressed, ANSWER_OUTSIDE; the refusal after it is pressed", func(t *testing.T) {
			session := &scripted{looks: []dispatchLook{look(), at("busy", "claude")}}
			_, err := quick().run(ctx, session, answerOf("allow", nil))
			codeIs(t, err, "ANSWER_OUTSIDE")
			if len(session.writes) != 0 {
				t.Fatalf("pressed %q", session.writes)
			}
			refused := &scripted{looks: []dispatchLook{look(), at("idle", "claude"), at("idle", "claude"), at("busy", "claude")}}
			_, _ = quick().run(ctx, refused, answerOf("refuse", func(c *protocol.AgentDispatch) { c.Text = "write inside the folder" }))
			if len(refused.writes) == 0 || refused.writes[0] != "key:escape" {
				t.Fatalf("writes %q", refused.writes)
			}
		})

		t.Run("[TC-PDAGENT-388] "+dialog.tool+" outside with a result file named: the result file's rules, ANSWER_PATH", func(t *testing.T) {
			named := "~/" + resultRel
			session := &scripted{looks: []dispatchLook{look(), at("busy", "claude")}}
			_, err := quick().run(ctx, session, answerOf("allow", func(c *protocol.AgentDispatch) { c.Answer.ResultFile = &named }))
			codeIs(t, err, "ANSWER_PATH")
			if len(session.writes) != 0 {
				t.Fatalf("pressed %q", session.writes)
			}
		})
	}
}

func TestAnswerGuards(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	t.Run("[TC-PDAGENT-372] keys sent with an answer: nothing is pressed", func(t *testing.T) {
		session := &scripted{looks: []dispatchLook{askLook(t, "x1-dialog", "Bash", "./test.sh"), at("busy", "claude")}}
		_, err := quick().run(ctx, session, answerOf("allow", func(c *protocol.AgentDispatch) { c.Keys = []string{"1"} }))
		codeIs(t, err, "ANSWER_BAD")
		if len(session.writes) != 0 {
			t.Fatalf("pressed %q", session.writes)
		}
	})

	t.Run("[TC-PDAGENT-372] two cursors on the screen: not a dialog, nothing is pressed", func(t *testing.T) {
		look := askLook(t, "x1-dialog", "Bash", "./test.sh")
		lines := append([]string(nil), look.screen.Lines...)
		for i, line := range lines {
			if strings.HasPrefix(strings.TrimSpace(line), "2. Yes") {
				lines[i] = " ❯ " + strings.TrimSpace(line)
			}
		}
		look.screen.Lines = lines
		session := &scripted{looks: []dispatchLook{look, at("busy", "claude")}}
		_, err := quick().run(ctx, session, answerOf("allow", nil))
		codeIs(t, err, "ANSWER_UNKNOWN")
		if len(session.writes) != 0 {
			t.Fatalf("pressed %q", session.writes)
		}
	})

	t.Run("[TC-PDAGENT-372] own words are typed only once the row's field is open", func(t *testing.T) {
		// After the free-text row's digit the cursor stays on row 1: the field did not open.
		look := dialogLook("question", "occ-1", recordedDialog(t, "q-dialog"))
		session := &scripted{looks: []dispatchLook{look}}
		short, stop := context.WithTimeout(ctx, 300*time.Millisecond)
		defer stop()
		_, err := quick().run(short, session, answerOf("own", func(c *protocol.AgentDispatch) { c.Text = "my own words" }))
		codeIs(t, err, "ANSWER_FIELD")
		if strings.Join(session.writes, "|") != "key:3" {
			t.Fatalf("writes %q: words typed into a field that did not open", session.writes)
		}
	})

	t.Run("[TC-PDAGENT-372] a refusal whose Escape went in is a refusal, also when its words cannot follow", func(t *testing.T) {
		session := &scripted{looks: []dispatchLook{askLook(t, "x1-dialog", "Bash", "./test.sh")}}
		short, stop := context.WithTimeout(ctx, 50*time.Millisecond)
		defer stop()
		_, err := quick().run(short, session, answerOf("refuse", func(c *protocol.AgentDispatch) { c.Text = "no" }))
		codeIs(t, err, refusedNoWords)
		if strings.Join(session.writes, "|") != "key:escape" {
			t.Fatalf("writes %q", session.writes)
		}
	})
}
