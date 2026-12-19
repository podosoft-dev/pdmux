//go:build !windows

package session_test

import (
	"strings"
	"testing"

	"github.com/podosoft-dev/pdmux/agent/internal/session"
)

func activityOf(t *testing.T, engine *session.Engine, id string) *session.Activity {
	t.Helper()
	for _, info := range engine.ListWithActivity() {
		if info.ID == id {
			if info.Activity == nil {
				t.Fatal("ListWithActivity left Activity out")
			}
			return info.Activity
		}
	}
	t.Fatalf("session %s is not listed", id)
	return nil
}

func TestSessionActivity(t *testing.T) {
	t.Run("[TC-PDAUTO-001] the helper reports output and typed input, and the foreground process group", func(t *testing.T) {
		engine := session.NewEngine(factory)
		defer engine.Close()
		view, info, err := engine.Open(session.Request{Action: "create", Name: "activity", Cols: 100, Rows: 30})
		if err != nil {
			t.Fatal(err)
		}
		defer view.Close()
		for _, listed := range engine.List() {
			if listed.Activity != nil {
				t.Fatal("a plain list carried Activity")
			}
		}
		shell := *info.PID
		// At a prompt the shell owns the terminal.
		eventually(t, func() bool { return activityOf(t, engine, info.ID).ForegroundPgid == shell })

		before := activityOf(t, engine, info.ID)
		// Focus and wheel reports are not typing.
		_ = view.Apply(session.Request{Action: "input", Data: "\x1b[I"})
		_ = view.Apply(session.Request{Action: "input", Data: "\x1b[A", Source: "wheel"})
		if got := activityOf(t, engine, info.ID); got.InputSeq != before.InputSeq || got.LastInputAt != before.LastInputAt {
			t.Fatalf("focus and wheel moved the input counter: %+v -> %+v", before, got)
		}
		if err := view.Apply(session.Request{Action: "input", Data: "sleep 2\r"}); err != nil {
			t.Fatal(err)
		}
		typed := activityOf(t, engine, info.ID)
		if typed.InputSeq <= before.InputSeq || typed.LastInputAt == 0 {
			t.Fatalf("typing did not move the input counter: %+v -> %+v", before, typed)
		}
		// A running program owns the terminal: text meant for the shell's prompt
		// would reach it instead.
		eventually(t, func() bool {
			pgid := activityOf(t, engine, info.ID).ForegroundPgid
			return pgid != 0 && pgid != shell
		})
		eventually(t, func() bool { return activityOf(t, engine, info.ID).ForegroundPgid == shell })

		// Nobody watching: the output counter still moves. Screen.Sequence counts
		// renders per viewer and would stand still here.
		if err := view.Apply(session.Request{Action: "input", Data: "sleep 0.3; echo UNWATCHED_MARK\r"}); err != nil {
			t.Fatal(err)
		}
		view.Close()
		quiet := activityOf(t, engine, info.ID)
		eventually(t, func() bool {
			_, lines, _, err := engine.Tail(info.ID)
			return err == nil && strings.Contains(strings.Join(lines, "\n"), "UNWATCHED_MARK")
		})
		if after := activityOf(t, engine, info.ID); after.OutputSeq <= quiet.OutputSeq || after.LastOutputAt < quiet.LastOutputAt {
			t.Fatalf("output without a viewer did not move the counter: %+v -> %+v", quiet, after)
		}
	})

	t.Run("[TC-PDAUTO-001] tail is the screen as plain text with the cursor", func(t *testing.T) {
		engine := session.NewEngine(factory)
		defer engine.Close()
		view, info, err := engine.Open(session.Request{Action: "create", Name: "tail", Cols: 80, Rows: 24})
		if err != nil {
			t.Fatal(err)
		}
		defer view.Close()
		if err := view.Apply(session.Request{Action: "input", Data: "printf '\\033[1;31mRED_MARK\\033[0m\\n'\r"}); err != nil {
			t.Fatal(err)
		}
		var lines []string
		var tailed session.Info
		eventually(t, func() bool {
			tailed, lines, _, err = engine.Tail(info.ID)
			return err == nil && strings.Contains(strings.Join(lines, "\n"), "\nRED_MARK")
		})
		if len(lines) != 24 || tailed.Activity == nil {
			t.Fatalf("tail returned %d rows, activity %+v", len(lines), tailed.Activity)
		}
		for _, line := range lines {
			if strings.ContainsRune(line, '\x1b') || strings.HasSuffix(line, " ") {
				t.Fatalf("tail row is not trimmed plain text: %q", line)
			}
		}
		cursor := tailed.Activity.CursorY
		if cursor < 0 || cursor >= len(lines) || !strings.Contains(strings.Join(lines[:cursor+1], "\n"), "RED_MARK") {
			t.Fatalf("cursor row %d is not after the output", cursor)
		}
		if _, _, _, err := engine.Tail("missing"); err == nil || err.Error() != "SESSION_NOT_FOUND" {
			t.Fatalf("tail of a missing session: %v", err)
		}
	})
}
