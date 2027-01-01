//go:build linux

package agent

import (
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/podosoft-dev/pdmux/agent/internal/activity"
)

// waitingModel answers as a model that starts a background command which ends once the file
// named in the prompt is there, and that takes a while to answer that command's end. heard is
// how often sentence stands in the conversation it was last sent. asks, when there is one, gives
// a file the model writes instead of that answer, which the CLI asks a person about, and after
// how long.
func waitingModel(t *testing.T, sentence string, asks func() (file string, after time.Duration)) (url string, heard *atomic.Int64) {
	t.Helper()
	heard = &atomic.Int64{}
	var ended atomic.Int64
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		var asked struct {
			Messages []struct {
				Role    string          `json:"role"`
				Content json.RawMessage `json:"content"`
			} `json:"messages"`
			Tools []json.RawMessage `json:"tools"`
		}
		if r.Method != http.MethodPost || !strings.HasSuffix(r.URL.Path, "/messages") || json.Unmarshal(body, &asked) != nil || len(asked.Messages) == 0 {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		all := ""
		for _, message := range asked.Messages {
			all += string(message.Content)
		}
		if len(asked.Tools) > 0 {
			heard.Store(int64(strings.Count(all, sentence)))
		}
		block, delta, stop := `{"type":"text","text":""}`, `{"type":"text_delta","text":"Done."}`, "end_turn"
		// The CLI puts messages of its own behind a prompt, so the whole conversation is read: the
		// last file asked for, and whether its command was started.
		_, file, _ := strings.Cut(all[max(0, strings.LastIndex(all, "wait for /")):], "wait for ")
		file, _, _ = strings.Cut(file, " now")
		if file != "" && len(asked.Tools) > 0 && !strings.Contains(all, "-e "+file+" ]") {
			input, _ := json.Marshal(map[string]any{"command": "while [ ! -e " + file + " ]; do sleep 0.01; done; echo here", "description": "Wait", "run_in_background": true})
			partial, _ := json.Marshal(string(input))
			block = fmt.Sprintf(`{"type":"tool_use","id":"toolu_%d","name":"Bash","input":{}}`, time.Now().UnixNano())
			delta, stop = `{"type":"input_json_delta","partial_json":`+string(partial)+`}`, "tool_use"
		} else if ends := int64(strings.Count(all, "</task-notification>")); len(asked.Tools) > 0 && ends > ended.Swap(ends) {
			if asks == nil {
				time.Sleep(1500 * time.Millisecond)
			} else {
				file, after := asks()
				time.Sleep(after)
				input, _ := json.Marshal(map[string]any{"file_path": file, "content": "approved"})
				partial, _ := json.Marshal(string(input))
				block = fmt.Sprintf(`{"type":"tool_use","id":"toolu_%d","name":"Write","input":{}}`, time.Now().UnixNano())
				delta, stop = `{"type":"input_json_delta","partial_json":`+string(partial)+`}`, "tool_use"
			}
		}
		w.Header().Set("Content-Type", "text/event-stream")
		for _, event := range [][2]string{
			{"message_start", `"message":{"id":"msg_1","type":"message","role":"assistant","model":"made-up","content":[],"stop_reason":null,"stop_sequence":null,"usage":{"input_tokens":1,"output_tokens":1}}`},
			{"content_block_start", `"index":0,"content_block":` + block},
			{"content_block_delta", `"index":0,"delta":` + delta},
			{"content_block_stop", `"index":0`},
			{"message_delta", `"delta":{"stop_reason":"` + stop + `","stop_sequence":null},"usage":{"output_tokens":1}`},
			{"message_stop", `"ok":true`},
		} {
			fmt.Fprintf(w, "event: %s\ndata: {\"type\":%q,%s}\n\n", event[0], event[0], event[1])
		}
	}))
	t.Cleanup(server.Close)
	return server.URL, heard
}

// wakingCLI is the real CLI (realCLI) in a pane, with the model at url. PDMUX_TEST_AGENT names an
// agent binary for the CLI's hooks; without one the screen alone says what the CLI does.
func (r *realCLI) wakingCLI(t *testing.T, url string) *realPane {
	t.Helper()
	p := r.openPane(t, "waiter", "ANTHROPIC_BASE_URL="+url, "PDMUX_STATE_DIR="+r.root)
	command := "claude --permission-mode default --allowedTools Bash"
	if agent := os.Getenv("PDMUX_TEST_AGENT"); agent != "" {
		hooks := map[string]any{}
		for _, event := range []string{"SessionStart", "UserPromptSubmit", "PreToolUse", "PostToolUse", "Stop"} {
			hooks[event] = []any{map[string]any{"hooks": []any{map[string]any{"type": "command", "command": agent + " hook claude"}}}}
		}
		settings, _ := json.Marshal(map[string]any{"hooks": hooks})
		file := filepath.Join(r.root, "settings.json")
		if err := os.WriteFile(file, settings, 0o600); err != nil {
			t.Fatal(err)
		}
		command += " --settings " + file
		observer := activity.NewObserver(activity.Options{Hooks: &activity.HookStore{Dir: activity.DefaultHookDir()}})
		p.dispatcher.observer, p.target.observer = observer, observer
	}
	p.keys(command, "Enter")
	p.shows("manual mode on")
	return p
}

// wakes has the CLI run a command in the background and, once it rests, sends the sentence
// about notes; the command ends offset after that began, or before it.
func (p *realPane) wakes(t *testing.T, file string, offset time.Duration) (code, message string) {
	t.Helper()
	p.types("wait for " + file + " now")
	p.keys("Enter")
	time.Sleep(time.Second)
	p.rests(t)
	end := func() { _ = os.WriteFile(file, nil, 0o600) }
	if offset < 0 {
		end()
		time.Sleep(-offset)
	} else {
		time.AfterFunc(offset, end)
	}
	if err := p.send(notePrompt, true); err != nil {
		return codeOf(err)
	}
	return "ok", ""
}

// TestDispatchWhileTheCLIWakesRealCLI sends the sentence about notes to the real CLI around the
// moment a command it ran in the background ends, which starts a turn with nobody typing.
func TestDispatchWhileTheCLIWakesRealCLI(t *testing.T) {
	r := newRealCLI(t)
	url, heard := waitingModel(t, "this session has unread notes (1)", nil)
	p := r.wakingCLI(t, url)
	// In the small pane the box shows only the end of the sentence.
	for _, size := range [][2]string{{"100", "45"}, {"45", "15"}} {
		t.Run("[TC-PDCOORD-409] with the real CLI the sentence is never left in the box when the CLI wakes by itself at that moment, at "+size[0]+" columns", func(t *testing.T) {
			p.tmux("resize-window", "-t", p.name, "-x", size[0], "-y", size[1])
			p.shows("manual mode on")
			left, codes := 0, map[string]int{}
			// The turn begins 40 to 60 ms after the command's end (2.1.358).
			for round := range 26 {
				offset := time.Duration(round*24-60) * time.Millisecond
				file := filepath.Join(r.root, fmt.Sprintf("go-%s-%d", size[0], round))
				before := heard.Load()
				code, message := p.wakes(t, file, offset)
				at := p.screen()
				time.Sleep(2 * time.Second)
				state := p.rests(t)
				got := heard.Load() - before
				codes[code]++
				t.Logf("%v: %s %s, then %s; the model heard it %d times", offset, code, message, state, got)
				if state != activity.StateIdle {
					left++
					t.Errorf("the sentence stands in the box; after the dispatch:\n%s\nat rest:\n%s", at, p.screen())
					for range 12 {
						p.keys("C-u")
					}
					p.rests(t)
				}
				if code == "ok" && got != 1 || code != "ok" && got != 0 {
					t.Errorf("%s, and the model heard it %d times", code, got)
				}
			}
			t.Logf("%v, left in the box %d times", codes, left)
		})
	}
}

// TestDispatchOverAQuestionOfItsOwnTurnRealCLI is the same with a turn that asks for a permission
// around the moment of the Enter, which would give it.
func TestDispatchOverAQuestionOfItsOwnTurnRealCLI(t *testing.T) {
	r := newRealCLI(t)
	var asked string
	var after time.Duration
	url, _ := waitingModel(t, "this session has unread notes (1)", func() (string, time.Duration) { return asked, after })
	p := r.wakingCLI(t, url)
	t.Run("[TC-PDCOORD-409] with the real CLI no permission is given when the turn it began by itself asks for one before the Enter", func(t *testing.T) {
		codes := map[string]int{}
		for round := range 37 {
			asked, after = filepath.Join(r.root, fmt.Sprintf("asked-%d", round)), time.Duration(50+round*20)*time.Millisecond
			code, message := p.wakes(t, filepath.Join(r.root, fmt.Sprintf("ask-%d", round)), 40*time.Millisecond)
			time.Sleep(2 * time.Second)
			state := p.rests(t)
			codes[code]++
			t.Logf("asks %v into the turn: %s %s, then %s", after, code, message, state)
			if _, err := os.Stat(asked); err == nil {
				t.Errorf("the permission was given:\n%s", p.screen())
			} else if state != activity.StateWaiting {
				t.Errorf("no question stands there, so this shows nothing:\n%s", p.screen())
			}
			// A person's no, and what is left in the box goes. No hook tells of it: the next prompt does.
			p.keys("Escape")
			p.shows("manual mode on")
			for range 12 {
				p.keys("C-u")
			}
			p.shows("manual mode on")
		}
		t.Logf("%v", codes)
		if codes["ok"] == 0 || codes["PASTE_UNCONFIRMED"] == 0 {
			t.Error("the question never stood on one side of the Enter")
		}
	})
}

// rests waits until the CLI works no more, and gives its state.
func (p *realPane) rests(t *testing.T) string {
	t.Helper()
	last := ""
	for deadline := time.Now().Add(20 * time.Second); time.Now().Before(deadline); time.Sleep(300 * time.Millisecond) {
		seen, err := p.target.look(t.Context())
		if err != nil {
			t.Fatal(err)
		}
		if state := seen.state(); state != activity.StateBusy && state == last {
			return state
		}
		last = seen.state()
	}
	t.Fatalf("still %s:\n%s", last, p.screen())
	return ""
}
