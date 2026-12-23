package agent

import (
	"fmt"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
)

func credentialID(n int) string { return fmt.Sprintf("00000000-0000-4000-9000-%012d", n) }

func envCredential(n int, name, value string) protocol.AgentCredential {
	return protocol.AgentCredential{ID: credentialID(n), Revision: credentialID(1000 + n), Kind: protocol.CredentialEnv, Name: &name, Value: &value}
}

// give sends a list; its answer is told by its number.
func (h *harness) give(n int, items ...protocol.AgentCredential) {
	h.t.Helper()
	h.session.send(&protocol.CredentialsFrame{Credentials: protocol.AgentCredentials{SyncID: credentialID(n), Items: append([]protocol.AgentCredential{}, items...)}})
}

// answered waits for the answer to list n and says it as "state code" for each item.
func (h *harness) answered(n int) []string {
	h.t.Helper()
	var said []string
	waitUntil(h.t, "the answer to the list", func() bool {
		for _, frame := range framesOf[*protocol.CredentialStateFrame](h) {
			if frame.State.SyncID != credentialID(n) {
				continue
			}
			for _, item := range frame.State.Items {
				text := item.State
				if item.Code != nil {
					text += " " + *item.Code
				}
				said = append(said, text)
			}
			return true
		}
		return false
	})
	return said
}

func (h *harness) wantAnswer(n int, want ...string) {
	h.t.Helper()
	if got := h.answered(n); !slices.Equal(got, want) {
		h.t.Errorf("list %d was answered %q, want %q", n, got, want)
	}
}

func TestCredentialNames(t *testing.T) {
	t.Run("[TC-PDAGENT-552] a name that changes how programs run is refused whatever the server sends", func(t *testing.T) {
		var h *harness
		run := envRunnerOf(t, &h, nil)
		names := []string{"PATH", "HOME", "SHELL", "BASH_ENV", "NODE_OPTIONS", "LD_PRELOAD", "DYLD_INSERT_LIBRARIES", "GIT_SSH_COMMAND", "PDMUX_TOKEN", "lower_case", "A=B", "A B", ""}
		items, want := []protocol.AgentCredential{}, []string{}
		for i, name := range names[:12] {
			items, want = append(items, envCredential(i, name, "refused-value")), append(want, "failed CREDENTIAL_NAME_REFUSED")
		}
		h.give(1, append(items, envCredential(90, "SPEC_KEY", "allowed-value"))...)
		h.wantAnswer(1, append(want, "applied")...)
		seen := run(nil)
		wantOne(t, seen, "SPEC_KEY", "allowed-value")
		for name, values := range seen {
			if slices.Contains(values, "refused-value") {
				t.Errorf("%s was set", name)
			}
		}
	})

	t.Run("[TC-PDAGENT-552] two of one name are both refused, and one that is in force stays", func(t *testing.T) {
		var h *harness
		run := envRunnerOf(t, &h, nil)
		one, two := envCredential(1, "SPEC_KEY", "first-value"), envCredential(2, "SPEC_KEY", "second-value")
		h.give(1, one, two)
		h.wantAnswer(1, "failed CREDENTIAL_CONFLICT", "failed CREDENTIAL_CONFLICT")
		wantNone(t, run(nil), "SPEC_KEY")
		h.give(2, two)
		h.wantAnswer(2, "applied")
		h.give(3, one, two)
		h.wantAnswer(3, "failed CREDENTIAL_CONFLICT", "applied")
		wantOne(t, run(nil), "SPEC_KEY", "second-value")
	})
}

func TestCredentialEnvironment(t *testing.T) {
	t.Run("[TC-PDAGENT-550] it takes the place of a variable the agent has, and the run's own stay", func(t *testing.T) {
		t.Setenv("SPEC_KEY", "of-the-service")
		var h *harness
		run := envRunnerOf(t, &h, nil)
		h.give(1, envCredential(1, "SPEC_KEY", "of-the-server"))
		seen := run(&protocol.ExecContext{RunID: credentialID(7), WorkflowID: credentialID(8), NodeID: "step"})
		wantOne(t, seen, "SPEC_KEY", "of-the-server")
		wantOne(t, seen, "PDMUX_NODE_ID", "step")
	})

	t.Run("[TC-PDAGENT-553] without credentials the environment is what it was", func(t *testing.T) {
		var h *harness
		run := envRunnerOf(t, &h, nil)
		before := run(nil)
		h.give(1, envCredential(1, "SPEC_KEY", "a-long-value"))
		if same(before, run(nil)) {
			t.Fatal("the variable made no difference, so nothing is tested")
		}
		h.give(2)
		if after := run(nil); !same(before, after) {
			t.Errorf("before %q, after %q", before, after)
		}
	})

	t.Run("[TC-PDAGENT-555] one that cannot be read or was left without a value is kept", func(t *testing.T) {
		var h *harness
		run := envRunnerOf(t, &h, nil)
		h.give(1, envCredential(1, "SPEC_KEY", "a-long-value"))
		yes, unreadable := true, envCredential(1, "SPEC_KEY", "")
		unreadable.Value, unreadable.Unreadable = nil, &yes
		h.give(2, unreadable)
		h.wantAnswer(2, "failed CREDENTIAL_UNREADABLE")
		wantOne(t, run(nil), "SPEC_KEY", "a-long-value")
		h.give(3)
		h.wantAnswer(3, "removed")
		wantNone(t, run(nil), "SPEC_KEY")
	})
}

func TestCredentialWait(t *testing.T) {
	const wait = 600 * time.Millisecond
	slow := func(o *Options) { o.CredentialsWait = wait }

	t.Run("[TC-PDAGENT-554] a command right after the start waits for the list, and only so long", func(t *testing.T) {
		h := start(t, slow)
		h.welcome(nil)
		h.session.send(&protocol.ExecFrame{Exec: streamed(credentialID(50), `echo "$SPEC_KEY-"`, false)})
		time.Sleep(wait / 4)
		if n := len(framesOf[*protocol.ExecResultFrame](h)); n != 0 {
			t.Fatal("it did not wait")
		}
		h.give(1, envCredential(1, "SPEC_KEY", "a-long-value"))
		waitUntil(t, "the result", func() bool { return len(framesOf[*protocol.ExecResultFrame](h)) == 1 })
		if got := framesOf[*protocol.ExecResultFrame](h)[0].Result.Stdout; got == "-\n" {
			t.Errorf("it ran without the variable: %q", got)
		}
	})

	t.Run("[TC-PDAGENT-554] a server that sends none costs one wait and not one for each command", func(t *testing.T) {
		h := start(t, slow)
		began := time.Now()
		h.welcome(nil)
		for i := range 3 {
			h.session.send(&protocol.ExecFrame{Exec: streamed(credentialID(60+i), "echo ran", false)})
			waitUntil(t, "the result", func() bool { return len(framesOf[*protocol.ExecResultFrame](h)) == i+1 })
			if i == 0 && time.Since(began) < wait {
				t.Error("the first did not wait")
			}
		}
		h.reconnect()
		h.session.send(&protocol.ExecFrame{Exec: streamed(credentialID(70), "echo ran", false)})
		waitUntil(t, "the result", func() bool { return len(framesOf[*protocol.ExecResultFrame](h)) == 1 })
		if took := time.Since(began); took > 2*wait+waitFor/2 {
			t.Errorf("four commands took %v", took)
		}
	})
}

// envRunnerOf is envRunner that also hands over its agent.
func envRunnerOf(t *testing.T, h **harness, mutate func(*Options)) func(*protocol.ExecContext) map[string][]string {
	t.Helper()
	*h = start(t, mutate)
	(*h).welcome(nil)
	waitUntil(t, "the welcome to be adopted", func() bool { return (*h).agent.HostID() == testHostID })
	return runsEnv(t, *h)
}

func same(a, b map[string][]string) bool {
	text := func(seen map[string][]string) string {
		lines := []string{}
		for name, values := range seen {
			lines = append(lines, name+"="+strings.Join(values, "|"))
		}
		slices.Sort(lines)
		return strings.Join(lines, "\n")
	}
	return text(a) == text(b)
}
