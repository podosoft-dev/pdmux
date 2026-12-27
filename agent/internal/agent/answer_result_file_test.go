package agent

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
)

// resultHome is a home folder of its own (homeFolder answers it) with a CLI
// folder `work` in it; the result file pdmux names is resultRel below it.
const resultRel = ".cache/pdmux-tasks/r1/task-p1-a0.txt"

func resultHome(t *testing.T) string {
	t.Helper()
	base := physicalDir(t)
	systemFoldersApart(t, base)
	home := filepath.Join(base, "home")
	if err := os.MkdirAll(filepath.Join(home, "work"), 0o755); err != nil {
		t.Fatal(err)
	}
	saved := homeFolder
	homeFolder = func() (string, error) { return home, nil }
	t.Cleanup(func() { homeFolder = saved })
	return home
}

func mustDo(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}

func TestOwnResultFile(t *testing.T) {
	own := "~/" + resultRel

	t.Run("[TC-PDAGENT-382] a link on the way, below the home folder, is refused", func(t *testing.T) {
		home := resultHome(t)
		mustDo(t, os.MkdirAll(filepath.Join(home, "elsewhere", "pdmux-tasks", "r1"), 0o755))
		mustDo(t, os.Symlink(filepath.Join(home, "elsewhere"), filepath.Join(home, ".cache")))
		codeIs(t, ownResultFile(own, filepath.Join(home, resultRel)), "ANSWER_PATH")

		home = resultHome(t)
		mustDo(t, os.MkdirAll(filepath.Join(home, filepath.Dir(resultRel)), 0o755))
		mustDo(t, os.WriteFile(filepath.Join(home, "work", "target"), []byte("x"), 0o600))
		mustDo(t, os.Symlink(filepath.Join(home, "work", "target"), filepath.Join(home, resultRel)))
		codeIs(t, ownResultFile(own, filepath.Join(home, resultRel)), "ANSWER_PATH")
	})

	t.Run("[TC-PDAGENT-382] `..` in the path or in the name pdmux sent is refused", func(t *testing.T) {
		home := resultHome(t)
		mustDo(t, os.MkdirAll(filepath.Join(home, ".cache", "pdmux-tasks", "r1", "x"), 0o755))
		codeIs(t, ownResultFile(own, filepath.Join(home, ".cache/pdmux-tasks/r1")+"/x/../task-p1-a0.txt"), "ANSWER_PATH")
		codeIs(t, ownResultFile("~/../outside.txt", filepath.Join(filepath.Dir(home), "outside.txt")), "ANSWER_PATH")
	})

	t.Run("[TC-PDAGENT-382] another step's file, or the same name in another folder, is refused", func(t *testing.T) {
		home := resultHome(t)
		codeIs(t, ownResultFile(own, filepath.Join(home, ".cache/pdmux-tasks/r1/task-p0-a0.txt")), "ANSWER_PATH")
		codeIs(t, ownResultFile(own, filepath.Join(home, "work", resultRel)), "ANSWER_PATH")
		codeIs(t, ownResultFile(own, filepath.Join(filepath.Dir(home), resultRel)), "ANSWER_PATH")
	})

	t.Run("[TC-PDAGENT-382] a file there with a second hard link is refused", func(t *testing.T) {
		home := resultHome(t)
		path := filepath.Join(home, resultRel)
		mustDo(t, os.MkdirAll(filepath.Dir(path), 0o755))
		mustDo(t, os.WriteFile(path, []byte("x"), 0o600))
		mustDo(t, os.Link(path, filepath.Join(home, "work", "other-name")))
		codeIs(t, ownResultFile(own, path), "ANSWER_PATH")
	})

	t.Run("[TC-PDAGENT-382] exactly the file, written from the home folder or its resolved form, new or with one link", func(t *testing.T) {
		home := resultHome(t)
		path := filepath.Join(home, resultRel)
		if err := ownResultFile(own, path); err != nil {
			t.Fatalf("no folder yet: %v", err)
		}
		mustDo(t, os.MkdirAll(filepath.Dir(path), 0o755))
		mustDo(t, os.WriteFile(path, []byte("x"), 0o600))
		if err := ownResultFile(own, path); err != nil {
			t.Fatalf("one hard link: %v", err)
		}
		alias := filepath.Join(filepath.Dir(home), "alias")
		mustDo(t, os.Symlink(home, alias))
		homeFolder = func() (string, error) { return alias, nil }
		for _, written := range []string{filepath.Join(alias, resultRel), path} {
			if err := ownResultFile(own, written); err != nil {
				t.Fatalf("%s with the home a link: %v", written, err)
			}
		}
	})
}

// resultDialog is the measured Create-file dialog showing shown as its path,
// with title in place of its own.
func resultDialog(t *testing.T, tool, title, shown, text string) dispatchLook {
	look := askLook(t, "s3-write", tool, text)
	lines := append([]string(nil), look.screen.Lines...)
	for i, line := range lines {
		switch line {
		case " Create file":
			lines[i] = " " + title
		case " notes.txt":
			lines[i] = " " + shown
		}
	}
	look.screen.Lines = lines
	return look
}

func TestOwnResultFilePress(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	home := resultHome(t)
	folder := filepath.Join(home, "work")
	saved := answerFolder
	answerFolder = func(context.Context, int) string { return folder }
	defer func() { answerFolder = saved }()
	path := filepath.Join(home, resultRel)
	shown := "../" + resultRel
	withFile := func(file string) func(*protocol.AgentDispatch) {
		return func(c *protocol.AgentDispatch) { c.Answer.ResultFile = &file }
	}
	press := func(look dispatchLook, set func(*protocol.AgentDispatch)) ([]string, error) {
		session := &scripted{looks: []dispatchLook{look, at("busy", "claude")}}
		_, err := quick().run(ctx, session, answerOf("allow", set))
		return session.writes, err
	}

	t.Run("[TC-PDAGENT-382] an Edit of that file is refused", func(t *testing.T) {
		writes, err := press(resultDialog(t, "Edit", "Edit file", shown, path), withFile("~/"+resultRel))
		codeIs(t, err, "ANSWER_PATH")
		if len(writes) != 0 {
			t.Fatalf("pressed %q", writes)
		}
	})

	t.Run("[TC-PDAGENT-382] a second dialog waiting: the one key that allows this one, and nothing after it", func(t *testing.T) {
		writes, err := press(resultDialog(t, "Write", "Create file · 1 of 2", shown, path), withFile("~/"+resultRel))
		codeIs(t, err, "ok")
		if fmt.Sprint(writes) != "[key:1]" {
			t.Fatalf("pressed %q", writes)
		}
	})

	t.Run("[TC-PDAGENT-382] the path shown in part, or another path: nothing is pressed", func(t *testing.T) {
		writes, err := press(resultDialog(t, "Write", "Create file", strings.TrimSuffix(shown, ".txt"), path), withFile("~/"+resultRel))
		codeIs(t, err, "ANSWER_SUBJECT")
		if len(writes) != 0 {
			t.Fatalf("pressed %q", writes)
		}
	})

	t.Run("[TC-PDAGENT-382] without the server naming it, the rules of every path: outside the folder, not pressed", func(t *testing.T) {
		writes, err := press(resultDialog(t, "Write", "Create file", shown, path), nil)
		codeIs(t, err, "ANSWER_OUTSIDE")
		if len(writes) != 0 {
			t.Fatalf("pressed %q", writes)
		}
	})

	t.Run("[TC-PDAGENT-382] a Write of the file pdmux named is allowed although .cache begins with a dot", func(t *testing.T) {
		writes, err := press(resultDialog(t, "Write", "Create file", shown, path), withFile("~/"+resultRel))
		if err != nil || strings.Join(writes, "|") != "key:1" {
			t.Fatalf("writes %q, err %v", writes, err)
		}
	})
}
